import { describe, expect, it, vi } from 'vitest';
import { buildSessionState, readDriveArgsSchema } from '@waldo/contracts';
import { driveRestClient } from '../src/connectors/drive-rest';
import type { GoogleClient } from '../src/connectors/google';
import { sanitise } from '../src/scribe/sanitiser';
import { readDriveHandler } from '../src/tools/live/drive';

// Owner ruling, 30 November 2026: Drive reads are whole, paged and converted, any file type, as mail attachments are. The
// connector downloads the file (a Google Doc or Slides as text, a Sheet as a workbook so every sheet comes through, anything
// else as it is); the tool turns it into text once and pages it. Synthetic files only.
const id = 'document_123456', at = '2026-10-03T10:00:00Z';
const meta = (mimeType: string) => ({ id, name: 'Plan', mimeType, modifiedTime: at, version: '17', capabilities: { canDownload: true } });
const connector = (mimeType: string, body: BodyInit, type: string, after: Record<string, unknown> = {}) => {
  const urls: URL[] = [];
  let reads = 0;
  const fetcher = vi.fn(async (raw: RequestInfo | URL) => {
    const url = new URL(String(raw));
    urls.push(url);
    if (url.searchParams.has('fields')) return Response.json({ ...meta(mimeType), ...(++reads === 2 ? after : {}) });
    return new Response(body, { headers: { 'content-type': type } });
  });
  return { client: driveRestClient(fetcher, async () => 'fixture-token'), urls };
};
const decode = (base64: string) => new TextDecoder().decode(Uint8Array.from(atob(base64), c => c.charCodeAt(0)));

describe('the connector downloads a whole Drive file', () => {
  it('a Google Doc of any length comes back whole as text', async () => {
    const long = `${'A whole planning document. '.repeat(2_000)}The last line.`;
    const f = connector('application/vnd.google-apps.document', long, 'text/plain; charset=utf-8');
    const file = await f.client.driveDownloadFile({ fileId: id, expectedModifiedTime: at });
    expect(decode(file.data_base64)).toBe(long);
    expect(file).toMatchObject({ mime_type: 'text/plain', version: '17', file: { id, name: 'Plan' } });
    expect(f.urls[1]!.pathname).toBe(`/drive/v3/files/${id}/export`);
  });

  it('a Sheet exports as a workbook, every sheet; a PDF downloads as it is', async () => {
    const sheet = connector('application/vnd.google-apps.spreadsheet', 'PK-workbook', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(await sheet.client.driveDownloadFile({ fileId: id, expectedModifiedTime: at })).toMatchObject({ mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    expect(sheet.urls[1]!.searchParams.get('mimeType')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const pdf = connector('application/pdf', '%PDF-1.7 synthetic', 'application/pdf');
    const file = await pdf.client.driveDownloadFile({ fileId: id, expectedModifiedTime: at });
    expect(decode(file.data_base64)).toBe('%PDF-1.7 synthetic');
    expect(pdf.urls[1]!.searchParams.get('alt')).toBe('media');
  });

  it('a file that changed while it was read, or a folder, is refused', async () => {
    await expect(connector('application/pdf', 'x', 'application/pdf', { version: '18' }).client.driveDownloadFile({ fileId: id, expectedModifiedTime: at })).rejects.toMatchObject({ code: 'drive_source_changed' });
    await expect(connector('application/vnd.google-apps.folder', 'x', 'text/plain').client.driveDownloadFile({ fileId: id, expectedModifiedTime: at })).rejects.toMatchObject({ code: 'drive_content_unsupported' });
  });
});

describe('read_drive content reads any file whole, in pages', () => {
  const account = { connection_id: 'conn-1', email: 'owner@example.com' };
  const args = (offset?: number) => readDriveArgsSchema.parse({ action: 'content', file_id: id, connection_id: account.connection_id, expected_modified_time: at, ...(offset === undefined ? {} : { offset }) });
  const ctx = { sanitise, session: buildSessionState({ trigger: 'user_message', canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'], started_at: 1 }) } as never;
  const download = (mime: string, text: string) => vi.fn(async () => ({ file: { id, name: 'Plan.pdf', mimeType: mime, modifiedTime: at, webViewLink: null, size: String(text.length) }, mime_type: mime, data_base64: btoa(text), version: '17' }));

  it('pages a long document by offset, and converts a PDF once for every page', async () => {
    const text = `${'Quarterly numbers in words. '.repeat(3_000)}The end.`;
    const convert = vi.fn(async () => text);
    const fetched = download('application/pdf', '%PDF synthetic');
    const h = readDriveHandler({ client: async () => ({ account, driveDownloadFile: fetched }) as unknown as GoogleClient }, true, true, convert);
    const first = await h.handle(args(), ctx) as { ok: true; data: { text: string; next_offset?: number; total_chars: number } };
    expect(first).toMatchObject({ ok: true, source_taint: 'external', data: { total_chars: text.length } });
    let read = first.data.text, next = first.data.next_offset;
    while (next !== undefined) { const page = await h.handle(args(next), ctx) as { data: { text: string; next_offset?: number } }; read += page.data.text; next = page.data.next_offset; }
    expect(read).toBe(text);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  it('says plainly when this Waldo cannot turn a kind of file into text', async () => {
    const h = readDriveHandler({ client: async () => ({ account, driveDownloadFile: download('application/pdf', '%PDF') }) as unknown as GoogleClient }, true, true);
    expect(await h.handle(args(), ctx)).toMatchObject({ ok: false, code: 'rejected' });
  });
});
