import type { ToolOutputStore } from './tool-output-store';
import { credentialSpansOut } from '../scribe/sanitiser';

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
// Outside data joins the owner turn item by item, every item, with only credentials and canaries removed in place. The newest
// items ride whole within inlineBytes; an older or longer one is stored for the turn and shown by its id, never left out. With
// no store, every item rides whole.
export const carryEach = (items: readonly string[], canaries: readonly string[], inlineBytes: number, store?: ToolOutputStore): string[] => {
  const shown: string[] = [];
  let room = inlineBytes;
  for (const item of [...items].reverse()) {
    if (!item) continue;
    const cleared = credentialSpansOut(item, canaries), bytes = utf8Bytes(cleared) + 1;
    if (store === undefined || bytes <= room) { shown.unshift(cleared); room -= bytes; continue; }
    const stored = store.put(cleared);
    shown.unshift(`[${stored.original_chars} characters stored as ${stored.id}; read_tool_output reads it]`);
  }
  return shown;
};
