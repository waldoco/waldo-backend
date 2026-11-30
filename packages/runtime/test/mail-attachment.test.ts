import { describe, expect, it } from 'vitest';
import { b64url, googleClient, type GoogleClient } from '../src/connectors/google';
import { mailAttachmentHandler, type FileToText } from '../src/tools/live/google';

// Synthetic mail and files only.
const app = { clientId: 'c', clientSecret: 's', redirectUri: 'https://example.invalid' };
const encode = (bytes: Uint8Array) => Array.from({ length: Math.ceil(bytes.length / 8_190) }, (_, i) => b64url(bytes.subarray(i * 8_190, (i + 1) * 8_190))).join('');
const text = (value: string) => encode(new TextEncoder().encode(value));
const words = (length: number) => 'lorem ipsum '.repeat(Math.ceil(length / 12)).slice(0, length);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3]);

// A mailbox whose Gmail hands out a new attachmentId on every read of the message, as Gmail may.
const mailbox = (files: Readonly<Record<string, Readonly<{ mime: string; name?: string; bytes: string; inline?: boolean }>>>) => {
  let reads = 0;
  const fetched: string[] = [];
  const parts = () => [
    { partId: '0', mimeType: 'text/plain', body: { data: text('see attached') } },
    ...Object.entries(files).map(([partId, file]) => ({ partId, mimeType: file.mime, ...(file.name ? { filename: file.name } : {}),
      headers: file.inline ? [{ name: 'Content-Disposition', value: 'attachment' }] : [], body: { attachmentId: `att-${partId}-${reads}`, size: 10 } })),
  ];
  const client = googleClient(app, { refresh_token: 'r' }, (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('oauth2')) return Response.json({ access_token: 'a' });
    if (url.includes('/threads/')) return Response.json({ messages: [{ id: 'm1', internalDate: '1791417600000', payload: { mimeType: 'multipart/mixed', headers: [], parts: parts() } }] });
    const attachment = url.match(/\/attachments\/att-([\d.]+)-(\d+)$/);
    if (attachment) { fetched.push(attachment[0]); return Number(attachment[2]) === reads ? Response.json({ data: files[attachment[1]!]!.bytes }) : Response.json({ error: { code: 400 } }, { status: 400 }); }
    if (url.includes('/messages/m1?format=full')) { reads += 1; return Response.json({ id: 'm1', payload: { mimeType: 'multipart/mixed', headers: [], parts: parts() } }); }
    return Response.json({ error: { code: 404 } }, { status: 404 });
  }) as typeof fetch);
  return { client, fetched };
};
const handler = (client: Partial<GoogleClient>, convert?: FileToText) => mailAttachmentHandler({ client: async () => client as GoogleClient }, convert);
type Page = { ok: boolean; source_taint?: string; code?: string; error?: string; data: { text: string; next_offset?: number; total_chars: number; filename: string } };
const read = async (h: ReturnType<typeof handler>, part_id: string, offset?: number) =>
  await h.handle({ thread_id: 't1', message_id: 'm1', part_id, ...(offset === undefined ? {} : { offset }) } as never, {} as never) as unknown as Page;

describe('a file attached to a mail', () => {
  it('is listed with its part id, inline files too, and fetched whole by part id though Gmail changes its attachment id', async () => {
    const { client, fetched } = mailbox({ '1': { mime: 'text/csv', name: 'totals.csv', bytes: text('a,b\n1,2') }, '2': { mime: 'image/png', bytes: encode(PDF), inline: true } });
    const [message] = (await client.threadPage!('t1', 10, undefined, { fullBodies: true, bodyChunks: true })).messages;
    expect(message!.attachments).toEqual([{ filename: 'totals.csv', mime_type: 'text/csv', size: 10, part_id: '1' }, { filename: 'image/png', mime_type: 'image/png', size: 10, part_id: '2' }]);
    const first = await client.mailAttachment!('m1', '1'), second = await client.mailAttachment!('m1', '1');
    expect([first, second].map(file => atob(file.data_base64))).toEqual(['a,b\n1,2', 'a,b\n1,2']);
    expect(fetched).toEqual(['/attachments/att-1-1', '/attachments/att-1-2']);
    await expect(client.mailAttachment!('m1', '0')).rejects.toThrow('no attachment with that part_id');
  });

  it('a long text file is read in pages by offset, never cut, as outside content', async () => {
    const body = words(90_000);
    const h = handler(mailbox({ '1': { mime: 'text/plain', name: 'notes.txt', bytes: text(body) } }).client);
    const pages: Page[] = [await read(h, '1')];
    while (pages.at(-1)!.data.next_offset !== undefined) pages.push(await read(h, '1', pages.at(-1)!.data.next_offset));
    expect(pages.every(page => page.ok && page.source_taint === 'external')).toBe(true);
    expect(pages.length).toBe(3);
    expect(pages.map(page => page.data.text).join('')).toBe(body);
    expect(pages[0]!.data.total_chars).toBe(90_000);
  });

  it('a PDF is turned into text once, and a verification code inside it is quarantined', async () => {
    const calls: string[] = [];
    const convert: FileToText = async file => { calls.push(`${file.name}:${file.mime_type}:${file.bytes[0]}`); return `# Invoice\nUse 654321 is your sign-in code.\n${words(50_000)}`; };
    const h = handler(mailbox({ '1': { mime: 'application/pdf', name: 'invoice.pdf', bytes: encode(PDF) } }).client, convert);
    const first = await read(h, '1');
    const second = await read(h, '1', first.data.next_offset);
    expect(calls).toEqual(['invoice.pdf:application/pdf:37']);
    expect(first.data.text).toContain('# Invoice');
    expect(first.data.text + second.data.text).not.toContain('654321');
    expect(first.data.text).toContain('[quarantined');
  });

  it('a kind of file this Waldo cannot turn into text, or a connector without the read, is a plain answer, not a failed run', async () => {
    const noConvert = await read(handler(mailbox({ '1': { mime: 'application/pdf', name: 'a.pdf', bytes: encode(PDF) } }).client), '1');
    expect(noConvert).toMatchObject({ ok: false, code: 'rejected' });
    expect(noConvert.error).toContain('cannot turn this kind of file into text');
    const { mailAttachment: _drop, ...older } = mailbox({}).client;
    const lacking = await read(handler(older), '1');
    expect(lacking).toMatchObject({ ok: false, code: 'rejected' });
    expect(lacking.error).toContain('cannot read a mail attachment yet');
  });
});
