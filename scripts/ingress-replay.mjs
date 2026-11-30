#!/usr/bin/env node
// Replays kept ingress dead letters (R2 waldo-artifacts, deadletter/<do_name>/<id>.json) onto the waldo-ingress queue,
// unchanged, so each message keeps its dedupe key and an owner object stores nothing twice. A dry run by default:
// --apply sends. Prints counts only, never a payload, an address or a trace. The kept copies are not deleted.
//
//   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... node scripts/ingress-replay.mjs [--owner <do_name>] [--source gmail] [--apply]
import { fileURLToPath } from 'node:url';

export const BUCKET = 'waldo-artifacts';
export const QUEUE = 'waldo-ingress';
const PREFIX = 'deadletter/';
const SOURCES = ['gmail', 'gcal', 'whatsapp', 'imessage', 'app', 'health', 'inbound_email'];
const DO_NAME = /^[A-Za-z0-9_-]{1,128}$/;

export function parseArgs(argv) {
  const out = { apply: false, owner: null, source: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--owner' && DO_NAME.test(argv[i + 1] ?? '')) out.owner = argv[(i += 1)];
    else if (arg === '--source' && SOURCES.includes(argv[i + 1])) out.source = argv[(i += 1)];
    else throw new Error(`unknown or invalid argument: ${arg}`);
  }
  return out;
}

// A kept letter is replayed only when it is a well-formed ingress message filed under its own owner.
export function replayable(key, body, filter) {
  const owner = decodeURIComponent(key.slice(PREFIX.length).split('/')[0] ?? '');
  if (!body || body.v !== 1 || body.do_name !== owner || !SOURCES.includes(body.source) || typeof body.dedupe_key !== 'string') return 'malformed';
  if (filter.owner && owner !== filter.owner) return 'filtered';
  if (filter.source && body.source !== filter.source) return 'filtered';
  return 'replay';
}

export async function replay({ api, filter }) {
  const prefix = filter.owner ? `${PREFIX}${encodeURIComponent(filter.owner)}/` : PREFIX;
  const keys = await api.listKeys(prefix);
  const tally = { kept: keys.length, replay: 0, filtered: 0, malformed: 0, sent: 0, failed: 0, bySource: {} };
  const queueId = filter.apply ? await api.queueId(QUEUE) : null;
  for (const key of keys) {
    let body = null;
    try { body = JSON.parse(await api.read(key)); } catch { body = null; }
    const verdict = replayable(key, body, filter);
    tally[verdict] += 1;
    if (verdict !== 'replay') continue;
    tally.bySource[body.source] = (tally.bySource[body.source] ?? 0) + 1;
    if (!filter.apply) continue;
    (await api.send(queueId, body)) ? (tally.sent += 1) : (tally.failed += 1);
  }
  return tally;
}

export function cloudflareApi({ token, account, fetchImpl = fetch }) {
  const base = `https://api.cloudflare.com/client/v4/accounts/${account}`;
  const call = async (path, init = {}) => {
    const response = await fetchImpl(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
    if (!response.ok) throw new Error(`cloudflare_http_${response.status}`);
    return response;
  };
  return {
    async listKeys(prefix) {
      const keys = [];
      let cursor = null;
      do {
        const query = new URLSearchParams({ prefix, per_page: '1000', ...(cursor ? { cursor } : {}) });
        const json = await (await call(`/r2/buckets/${BUCKET}/objects?${query}`)).json();
        keys.push(...(json.result ?? []).map((o) => o.key));
        cursor = json.result_info?.is_truncated ? json.result_info.cursor : null;
      } while (cursor);
      return keys;
    },
    read: async (key) => (await call(`/r2/buckets/${BUCKET}/objects/${encodeURIComponent(key)}`)).text(),
    async queueId(name) {
      const json = await (await call('/queues')).json();
      const id = (json.result ?? []).find((q) => q.queue_name === name)?.queue_id;
      if (!id) throw new Error(`queue_not_found_${name}`);
      return id;
    },
    send: async (queueId, body) => (await (await call(`/queues/${queueId}/messages`, { method: 'POST', body: JSON.stringify({ body, content_type: 'json' }) })).json()).success === true,
  };
}

async function main() {
  const filter = parseArgs(process.argv.slice(2));
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;
  if (!token || !account) throw new Error('CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required');
  const tally = await replay({ api: cloudflareApi({ token, account }), filter });
  console.log(JSON.stringify({ mode: filter.apply ? 'apply' : 'dry_run', ...tally }));
  return tally.failed ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => { console.error(`replay failed: ${error.message}`); process.exitCode = 1; });
}
