import { describe, expect, it } from 'vitest';
import { ConversationTree, type ConversationEntry } from '@waldo/contracts';
import { COMPACTION, compactedHistory } from '../src/conversation/compaction';
import { stampAt, zoneLog } from '../src/conversation/stamps';

const kv = () => { const map = new Map<string, unknown>(); return { get: <T>(key: string) => map.get(key) as T | undefined, put: (key: string, value: unknown) => { map.set(key, value); } }; };
const row = (id: string, parentId: string | null, role: 'user' | 'assistant', surface: string, text: string, createdAt: number): ConversationEntry => ({
  id, ownerId: 'owner', chatId: 'owner', parentId, threadAnchorId: null, surface, modelPayload: text, appPayload: text, modelProjection: { mode: 'include' }, role, createdAt,
});
const MON_DEC_14_0912_IST = Date.UTC(2026, 11, 14, 3, 42);
const THU_DEC_17_0800_LONDON = Date.UTC(2026, 11, 17, 8, 0);

describe('dated history', () => {
  it('each row says when it was written, in the zone the owner was in then, and the chat it was on', () => {
    const store = kv();
    zoneLog(store, 'Asia/Kolkata', MON_DEC_14_0912_IST - 1000);
    const log = zoneLog(store, 'Europe/London', THU_DEC_17_0800_LONDON - 1000);
    const tree = new ConversationTree();
    tree.append(row('a1', null, 'assistant', 'whatsapp', 'Your board deck is due today.', MON_DEC_14_0912_IST));
    tree.append(row('u1', 'a1', 'user', 'app', 'Landed. What is on today?', THU_DEC_17_0800_LONDON));
    const view = compactedHistory(tree, 'u1', undefined, { ...COMPACTION, surfaceLabels: true, stamp: stampAt(log) }).messages.map(message => message.content);
    expect(view).toEqual(['[Mon 14 Dec 2026 09:12 +05:30, on WhatsApp] Your board deck is due today.', '[Thu 17 Dec 2026 08:00 +00:00] Landed. What is on today?']);
  });

  it('a move between zones never changes an older row\'s stamp, so the cached history stays the same', () => {
    const store = kv();
    const before = stampAt(zoneLog(store, 'Asia/Kolkata', 0))(MON_DEC_14_0912_IST);
    const after = stampAt(zoneLog(store, 'America/New_York', THU_DEC_17_0800_LONDON))(MON_DEC_14_0912_IST);
    expect(after).toBe(before);
    expect(stampAt(zoneLog(store, 'America/New_York', THU_DEC_17_0800_LONDON + 1))(THU_DEC_17_0800_LONDON)).toBe('Thu 17 Dec 2026 03:00 -05:00');
    expect(zoneLog(store, 'America/New_York', THU_DEC_17_0800_LONDON + 2)).toHaveLength(2);
  });

  it('without a stamp the history reads as before', () => {
    const tree = new ConversationTree();
    tree.append(row('a1', null, 'assistant', 'whatsapp', 'Hi.', MON_DEC_14_0912_IST));
    expect(compactedHistory(tree, 'a1', undefined, { ...COMPACTION, surfaceLabels: true }).messages[0]!.content).toBe('Hi.');
  });
});
