import { ownerTyped } from './helpers/owner-typed';
import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import { CREDENTIAL_MARKER } from '../src/scribe/sanitiser';

// The owner's reply through a real owner turn: a canary or a written secret in the model's text loses its span, and the
// owner reads the rest. Synthetic values only.
const model = vi.hoisted(() => ({ text: '' }));
vi.mock('openai', () => ({ default: class { responses = { create: async () =>
  ({ id: 'fixture', output_text: model.text, output: [], usage: { input_tokens: 1, output_tokens: 1, input_tokens_details: { cached_tokens: 0 } } }) }; } }));
const { createOwnerResponder } = await import('../src/channels/owner-turn');

// The session's canaries come from crypto.randomUUID when the responder is made; fixed here so the model can repeat one.
const UUID = '0123abcd-4567-4ef0-8123-456789abcdef' as const;
const CANARY = UUID.replaceAll('-', '').slice(0, 16);
afterEach(() => { vi.restoreAllMocks(); });

const reply = async (name: string, text: string) => {
  model.text = text;
  const random = crypto.randomUUID.bind(crypto);
  const uuid = vi.spyOn(crypto, 'randomUUID').mockImplementationOnce(() => UUID).mockImplementation(random);
  const responder = createOwnerResponder('fixture');
  uuid.mockRestore();
  return runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), () =>
    responder.respond(ownerTyped({ traceId: `${name}-1`, conversationRef: 'owner', surface: 'telegram', text: 'what did that mail say?' }), (_name, work) => work()));
};
const textOf = (sent: unknown) => typeof sent === 'string' ? sent : JSON.stringify(sent);

it('a canary the model repeats is replaced in the reply the owner reads, and the rest of the reply arrives', async () => {
  const sent = textOf(await reply('canary-span', `Your 3pm with Ana moved to 4pm. The mail also said ${CANARY.toUpperCase()}.`));
  expect(sent).toContain('Your 3pm with Ana moved to 4pm.');
  expect(sent).toContain(CREDENTIAL_MARKER);
  expect(sent.toLowerCase()).not.toContain(CANARY);
});

it('a written secret the model repeats is replaced in the reply, and the rest arrives', async () => {
  const key = `sk-proj-${'Q7w8E9r0'.repeat(4)}`;
  const sent = textOf(await reply('secret-span', `The vendor pasted their key (${key}) into the thread; ask them to rotate it.`));
  expect(sent).toContain('ask them to rotate it');
  expect(sent).toContain(CREDENTIAL_MARKER);
  expect(sent).not.toContain(key);
});

// A written secret is removed to the end of its word: a tail past a character the pattern stops at is still the secret.
it.each([
  `password=Abcdefghijkl!mnopqrstu`,
  `api_key=Q7w8E9r0Q7w8E9r0%21Q7w8E9r0`,
  `Bearer abcdefghijklmnop$qrstuvwxyz0123`,
])('a written secret with a tail past its pattern loses the whole word: %s', async (secret) => {
  const sent = textOf(await reply(`secret-tail-${secret.length}`, `Use ${secret} for the vendor portal, then call Ana.`));
  expect(sent).toContain('then call Ana.');
  expect(sent).toContain(CREDENTIAL_MARKER);
  const tail = secret.slice(-8);
  expect(sent).not.toContain(tail);
});

// A canary inside a written key: every pattern reads the reply as the model wrote it, so the key goes whole, not just the canary.
it('a key with a canary inside it loses the whole key, its tail included', async () => {
  const tail = 'Z9y8X7w6'.repeat(3);
  const key = `sk-proj-${'Q7w8E9r0'.repeat(2)}${CANARY}${tail}`;
  const sent = textOf(await reply('canary-in-key', `The vendor pasted ${key} into the thread; ask them to rotate it.`));
  expect(sent).toContain('ask them to rotate it');
  expect(sent).toContain(CREDENTIAL_MARKER);
  expect(sent).not.toContain(tail);
  expect(sent).not.toContain('sk-proj-');
});

it('a Slack token the model repeats is replaced in the reply, and the rest arrives', async () => {
  const token = ['xo', 'xb', '-2847561930-', 'Q7w8E9r0'.repeat(3)].join('');
  const sent = textOf(await reply('slack-span', `The bot's token is ${token}; ask Ana to revoke it.`));
  expect(sent).toContain('ask Ana to revoke it.');
  expect(sent).toContain(CREDENTIAL_MARKER);
  expect(sent).not.toContain('2847561930');
});
