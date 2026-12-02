// A large tool output is kept whole in the owner's R2 scope behind its stored_output id, so the model reads it back to the
// last character, in this turn or a later one, instead of losing the tail. A result from a health tool, or one that carries a
// reading, never reaches R2 (the health fence): it lives for the turn only. Account deletion's prefix covers every copy,
// and a forget deletes every copy that holds the forgotten words.
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { ownerFilePrefixes } from '../src/channels/owner-files-purge';
import { spilledToolOutputStore, toolOutputSpillPrefix } from '../src/conversation/tool-output-spill';
import { readToolOutputHandler } from '../src/tools/read-tool-output';

const bucket = (env as typeof env & { ARTIFACTS: R2Bucket }).ARTIFACTS;
const owner = (n: number) => String(n).repeat(64).slice(0, 64);
const keys = async (doId: string) => (await bucket.list({ prefix: toolOutputSpillPrefix(doId) })).objects.map((object) => object.key);
const noSql = { exec: () => ({ toArray: () => [] }) } as unknown as SqlStorage;
const long = (word: string) => JSON.stringify({ ok: true, data: { pages: Array.from({ length: 6_000 }, (_, index) => `${word} page ${index} ${'text '.repeat(10)}`) } });

describe('tool output spill', () => {
  it('keeps a large output whole and reads it back to the end in a later turn', async () => {
    const doId = owner(1), output = long('Venue');
    expect(output.length).toBeGreaterThan(260_000);
    const turn = spilledToolOutputStore(bucket, doId);
    const put = turn.put(output, { call_id: 'call-1', tool: 'search_communication' });
    expect(put).toMatchObject({ truncated: false, stored_chars: output.length, original_chars: output.length, call_id: 'call-1' });
    expect(turn.stat(put.id)).toEqual(put);
    await turn.settled();
    expect(await keys(doId)).toEqual([`${toolOutputSpillPrefix(doId)}${put.id}`]);
    const later = spilledToolOutputStore(bucket, doId);
    const tail = await readToolOutputHandler(later).handle({ id: put.id, offset: output.length - 100, length: 4_000 });
    expect(tail).toMatchObject({ ok: true, data: { text: output.slice(-100), total: output.length, truncated: false, next_offset: null } });
    // Another owner's scope cannot name it.
    expect(await spilledToolOutputStore(bucket, owner(2)).read(put.id, 0, 10)).toBeNull();
  });

  it('never writes a health result to R2, and keeps it for the turn only', async () => {
    const doId = owner(3);
    const turn = spilledToolOutputStore(bucket, doId);
    const fromHealthTool = turn.put(JSON.stringify({ ok: true, data: { days: `${'x'.repeat(131_062)} last line` } }), { call_id: 'h1', tool: 'get_health' });
    const withReading = turn.put(JSON.stringify({ ok: true, data: { note: `Resting heart rate was 52 bpm. ${'x'.repeat(40_000)}` } }), { call_id: 'm1', tool: 'search_communication' });
    await turn.settled();
    expect(await keys(doId)).toEqual([]);
    expect(fromHealthTool).toMatchObject({ truncated: false, stored_chars: fromHealthTool.original_chars });
    expect((await turn.read(fromHealthTool.id, fromHealthTool.stored_chars - 20, 100))!.text).toContain('last line');
    expect((await turn.read(withReading.id, 0, 60))!.text).toContain('Resting heart rate');
    expect(await spilledToolOutputStore(bucket, doId).read(withReading.id, 0, 30)).toBeNull();
  });

  it('sits under the prefix account deletion purges', () => {
    expect(ownerFilePrefixes(owner(4), noSql)!.some((prefix) => toolOutputSpillPrefix(owner(4)).startsWith(prefix))).toBe(true);
  });

  it('forget deletes every copy holding the words, keeps the rest, and stops this turn reading what it held', async () => {
    const doId = owner(5);
    const turn = spilledToolOutputStore(bucket, doId);
    const lotus = turn.put(long('Lotus Hall'), { call_id: 'c1', tool: 'search_communication' });
    const other = turn.put(long('Garden'), { call_id: 'c2', tool: 'search_communication' });
    await turn.settled();
    turn.clear();
    expect(await turn.read(lotus.id, 0, 10)).toBeNull();
    expect(await spilledToolOutputStore(bucket, doId).forgetStore.run(['lotus hall'])).toBe(1);
    expect(await keys(doId)).toEqual([`${toolOutputSpillPrefix(doId)}${other.id}`]);
  });

  it('a failed write is logged without its text and the output still reads within the turn', async () => {
    const logs = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const failing = { ...bucket, put: async () => { throw new Error('r2 down'); }, get: bucket.get.bind(bucket), list: bucket.list.bind(bucket), delete: bucket.delete.bind(bucket) } as unknown as R2Bucket;
    const turn = spilledToolOutputStore(failing, owner(6));
    const put = turn.put(long('Secret plan'), { call_id: 'c1', tool: 'search_communication' });
    await turn.settled();
    const line = logs.mock.calls.map(([raw]) => String(raw)).find((raw) => raw.includes('tool_output_spill'))!;
    logs.mockRestore();
    expect(JSON.parse(line)).toMatchObject({ hop: 'tool_output_spill', ok: false });
    expect(line).not.toContain('Secret plan');
    expect((await turn.read(put.id, 0, 20))!.text).toBe(long('Secret plan').slice(0, 20));
  });
});
