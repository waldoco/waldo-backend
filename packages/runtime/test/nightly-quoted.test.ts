import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { durableConversationStore } from '../src/channels/conversation-store';
import { consolidationSides, episodeIndex, indexedConversationStore, ownerRows } from '../src/channels/episodes';

// Text the owner pastes inside a quote, or an audio file's transcript, is not the owner's own words: the index stores it apart,
// so memory may learn from it, but never as an owner-grounded claim (memory-pass-worker.test.ts applies it), as remember
// already refuses.
const OWN = 'my sister is called Mira. Look what Sam wrote:\n', QUOTE = 'I swim every Friday before work';
const CAPTION = 'my sister is called Mira. Listen to what Sam said.';

it('splits an owner message into its own words and the quoted ranges, and quotes all of it when the ranges no longer fit', () => {
  const received = `${OWN}${QUOTE}`, ranges = [{ start: OWN.length, end: received.length }];
  expect(ownerRows(`${received}\n[photo]`, received, ranges)).toEqual([{ speaker: 'owner_said', text: OWN }, { speaker: 'quoted', text: QUOTE }, { speaker: 'quoted', text: '\n[photo]' }]);
  expect(ownerRows(`${CAPTION}\n[audio: ${QUOTE}]`, CAPTION, [])).toEqual([{ speaker: 'owner_said', text: CAPTION }, { speaker: 'quoted', text: `\n[audio: ${QUOTE}]` }]);
  expect(ownerRows(`[audio: ${QUOTE}]`, '', [])).toEqual([{ speaker: 'quoted', text: `[audio: ${QUOTE}]` }]);
  expect(ownerRows(received.replace('Mira', '[forgotten]'), received, ranges)).toEqual([{ speaker: 'quoted', text: received.replace('Mira', '[forgotten]') }]);
  expect(ownerRows(received, received, [{ start: 3, end: received.length + 1 }])).toEqual([{ speaker: 'quoted', text: received }]);
});

it('only a message its turn noted is stored as the owner\'s own words; one saved without a note stays shared text', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('nightly-quoted-unnoted')), async (_instance, state) => {
    const index = episodeIndex(state.storage.sql);
    const store = indexedConversationStore(durableConversationStore(state.storage), index, () => Date.parse('2026-10-13T05:00:00Z'));
    const entry = (id: string, text: string) => ({ id, ownerId: 'o', chatId: 'telegram-7', parentId: null, threadAnchorId: null, surface: 'telegram', modelPayload: text, appPayload: text, modelProjection: { mode: 'include' as const } });
    store.noteQuoteRanges!('tg-1', CAPTION, []);
    await store.save([entry('tg-1', CAPTION), entry('tg-2', `${OWN}${QUOTE}`)], 'tg-2');
    const sides = consolidationSides(index.after(0, 10_000));
    expect(sides.ownerMessages).toEqual([{ ref: 'tg-1', text: CAPTION }]);
    expect(sides.shared).toBe(`${OWN}${QUOTE}`);
  });
});
