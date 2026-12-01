import type { ForgetStore } from '../memory/forget-purge';
import { numericHealthInJsonText } from '../scribe/sanitiser';
import { toolActivity } from '../tools/records';
import { inMemoryToolOutputStore, MAX_STORED_OUTPUT_CHARS, type StoredPut, type ToolOutputStore } from './tool-output-store';

// A large tool output kept whole in the owner's R2 scope, so read_tool_output reaches its last character in this turn or a
// later one, as Claude Code keeps an oversized result in a file and hands the model its path. The id is random, so no text
// can name another output, and the key sits under the prefix account deletion purges. A result from a health tool, or one
// that carries a reading, never reaches R2: it stays in memory for the turn and its pointer says to read it again live.

type Bucket = Pick<R2Bucket, 'put' | 'get' | 'list' | 'delete'>;
type Held = { text: string; durable: boolean };

export const toolOutputSpillPrefix = (doId: string): string => `artifacts/by-owner/${doId}/tool-outputs/`;
const SPILL_ID = /^to-[0-9a-f-]{36}$/;

export const spilledToolOutputStore = (bucket: Bucket, doId: string, newId: () => string = () => crypto.randomUUID()) => {
  const prefix = toolOutputSpillPrefix(doId);
  const turnOnly = inMemoryToolOutputStore({ idPrefix: 'turn-' });
  const puts = new Map<string, StoredPut>();
  // Copies this store holds in memory, bounded by MAX_STORED_OUTPUT_CHARS; one is let go only once R2 has it.
  const held = new Map<string, Held>();
  const writes = new Set<Promise<void>>();
  let cleared = false;
  const hold = (id: string, entry: Held) => {
    held.set(id, entry);
    let total = [...held.values()].reduce((sum, item) => sum + item.text.length, 0);
    for (const [oldest, item] of held) {
      if (total <= MAX_STORED_OUTPUT_CHARS || oldest === id) break;
      if (!item.durable) continue;
      held.delete(oldest);
      total -= item.text.length;
    }
  };
  const fetch = async (id: string): Promise<string | null> => {
    const local = held.get(id);
    if (local) return local.text;
    if (!SPILL_ID.test(id) || (cleared && !puts.has(id))) return null;
    const object = await bucket.get(`${prefix}${id}`);
    if (!object) return null;
    const text = await object.text();
    hold(id, { text, durable: true });
    return text;
  };
  const store: ToolOutputStore = {
    put(output, provenance) {
      if ((provenance?.tool !== undefined && toolActivity(provenance.tool) === 'health') || numericHealthInJsonText(output)) return turnOnly.put(output, provenance);
      const id = `to-${newId()}`;
      const put: StoredPut = { id, stored_chars: output.length, original_chars: output.length, truncated: false, ...(provenance?.call_id === undefined ? {} : { call_id: provenance.call_id }) };
      puts.set(id, put);
      const entry: Held = { text: output, durable: false };
      hold(id, entry);
      const write = bucket.put(`${prefix}${id}`, output).then(
        () => { entry.durable = true; },
        () => { console.log(JSON.stringify({ hop: 'tool_output_spill', ms: 0, ok: false, code: 'r2_write_failed', chars: output.length })); },
      ).finally(() => writes.delete(write));
      writes.add(write);
      return put;
    },
    stat: (id) => puts.get(id) ?? turnOnly.stat(id),
    async read(id, offset, length) {
      if (id.startsWith('turn-')) return turnOnly.read(id, offset, length);
      const text = await fetch(id);
      if (text === null) return null;
      const slice = text.slice(offset, offset + length), end = offset + slice.length;
      return { text: slice, total: text.length, original_chars: text.length, truncated: false, next_offset: end < text.length ? end : null };
    },
    // A forget: for the rest of this store's life only what it stores after the forget is read; R2 copies holding the
    // words go with the forget's own pass.
    clear() { turnOnly.clear(); held.clear(); puts.clear(); cleared = true; },
  };
  // The forget pass: every copy whose text holds a forgotten word, as written or as JSON escapes it, is deleted whole.
  const forgetStore: ForgetStore = {
    name: 'tool_output_spills',
    run: async (texts) => {
      const needles = texts.map((text) => text.trim().toLowerCase()).filter(Boolean).flatMap((text) => [text, JSON.stringify(text).slice(1, -1)]);
      let deleted = 0, cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
        for (const { key } of page.objects) {
          const text = (await (await bucket.get(key))?.text())?.toLowerCase();
          if (text === undefined || !needles.some((needle) => text.includes(needle))) continue;
          await bucket.delete(key);
          deleted += 1;
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
      return deleted;
    },
  };
  return { ...store, forgetStore, settled: async () => { await Promise.all([...writes]); } };
};
