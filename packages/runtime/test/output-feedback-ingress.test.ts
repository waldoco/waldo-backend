import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { appRatingEntry, editEntry, imessageTapbackEntry, undoEntry, whatsappReactionEntry, whatsappReactions } from '../src/output/feedback-ingress';
import { feedbackOn, toldToday } from '../src/output/told-today';

const T0 = Date.UTC(2026, 10, 29, 8, 0, 0);
const webhook = (messages: unknown[]) => ({ object: 'whatsapp_business_account', entry: [{ id: 'w', changes: [{ field: 'messages', value: { messages } }] }] });

describe('reaction and feedback ingress', () => {
  it('reads WhatsApp reactions, including one taken back, and skips other and malformed messages', () => {
    const body = webhook([
      { id: 'wamid.r1', from: '447700900123', timestamp: String(T0 / 1000), type: 'reaction', reaction: { message_id: 'wamid.W1', emoji: '👍' } },
      { id: 'wamid.r2', from: '447700900123', timestamp: String(T0 / 1000 + 5), type: 'reaction', reaction: { message_id: 'wamid.W1', emoji: '' } },
      { id: 'wamid.t', from: '447700900123', timestamp: String(T0 / 1000), type: 'text', text: { body: 'hi' } },
      { id: 'wamid.bad', type: 'reaction', reaction: {} },
    ]);
    expect(whatsappReactions(body)).toEqual([
      { id: 'wamid.r1', at: T0, from: '447700900123', targetProviderId: 'wamid.W1', emoji: '👍' },
      { id: 'wamid.r2', at: T0 + 5000, from: '447700900123', targetProviderId: 'wamid.W1', emoji: null },
    ]);
    expect(whatsappReactions(null)).toEqual([]);
    expect(whatsappReactions({ entry: 'x' })).toEqual([]);
  });

  it('each surface\'s feedback lands on the message it is about', async () => {
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('feedback-ingress')), async (_i, state) => {
      const told = toldToday(state.storage.sql);
      told.recordWaldo({ id: 'wa', at: T0, surface: 'whatsapp', kind: 'said', text: 'Brief', providerIds: ['wamid.W1'] });
      told.recordWaldo({ id: 'im', at: T0, surface: 'imessage', kind: 'said', text: 'Nudge', providerIds: ['guid-1'] });
      told.recordWaldo({ id: 'ap', at: T0, surface: 'app', kind: 'said', text: 'Reply', providerIds: ['app-msg-1'] });
      told.recordWaldo({ id: 'act', at: T0, surface: null, kind: 'did', text: 'Declined the 3pm', undoRef: 'u1' });
      for (const reaction of whatsappReactions(webhook([{ id: 'wamid.r1', from: 'x', timestamp: String(T0 / 1000 + 1), type: 'reaction', reaction: { message_id: 'wamid.W1', emoji: '🔥' } }]))) {
        told.recordOwner(whatsappReactionEntry(reaction));
      }
      told.recordOwner(imessageTapbackEntry({ id: 't1', at: T0 + 2, targetGuid: 'guid-1', reaction: 'dislike', removed: false }));
      told.recordOwner(appRatingEntry({ messageId: 'app-msg-1', rating: 'up', at: T0 + 3 }));
      told.recordOwner(undoEntry({ id: 'u1', at: T0 + 4, surface: 'app', toldId: 'act' }));
      told.recordOwner(editEntry({ id: 'e1', at: T0 + 5, surface: 'app', toldId: 'ap', edited: 'Shorter please' }));
      const fb = feedbackOn(told.since(T0), T0 + 10, []);
      expect(fb.map(f => [f.toldId, f.reactions, f.edits, f.undone])).toEqual([
        ['wa', ['🔥'], [], false], ['im', ['👎'], [], false], ['ap', ['👍'], ['Shorter please'], false], ['act', [], [], true]]);
    });
  });
});

describe('the data lane\'s reaction port', () => {
  it('maps a reaction, and one taken back, onto the message it names', async () => {
    const { ingressReactionEntry } = await import('../src/output/feedback-ingress');
    expect(ingressReactionEntry({ surface: 'imessage', message_id: 'r1', target_id: 'waldo-7', emoji: '👍', at: T0 }))
      .toEqual({ id: 'imessage:reaction:r1', at: T0, surface: 'imessage', kind: 'reaction', text: '👍', refersTo: { providerId: 'waldo-7' } });
    const removed = ingressReactionEntry({ surface: 'whatsapp', message_id: 'r2', target_id: 'w', emoji: '', at: T0 });
    // A reaction taken back is still a reaction on the same message, recorded with words, never as an empty emoji.
    expect(removed).toMatchObject({ kind: 'reaction', refersTo: { providerId: 'w' } });
    expect(removed.text.trim().length).toBeGreaterThan(0);
  });
});
