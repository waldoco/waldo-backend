import { sameSecret } from './telegram-webhook';
import { enqueueIngress, type IngressMessage } from '../ingress/queue';
import { CALENDAR_PUSH_PATH, GMAIL_PUSH_PATH, gmailPush, googlePushKeys, parseCalendarPush, parseGmailPush, verifyCalendarChannel, verifyPushToken, type GmailPushConfig } from '../connectors/google-push';
import { signedRpc } from '../identity/owner-directory';
import { handleWhoopWebhook, WHOOP_WEBHOOK_PATH } from '../health/providers/whoop-routes';
import { publicOrigin, type PublicOriginEnv } from '../connectors/public-origin';

// Verified source events await bounded owner admission. A provider ack means the owner
// durably recorded the event, never that its optional notification was delivered.
// Sources remain explicitly pinned config, not an invented directory linking flow.

// Taint posture: envelope text is external content. It is stored (capped) in background_runs
// and shown in the console escaped, and sent to the owner as a plain Telegram note - it is
// NEVER recorded as an episode and NEVER fed to a turn, so a crafted commit message cannot
// ride episode recall into the model's context.

export const EVENT_INGRESS_PREFIX = '/events/';
const PUSH_SOURCES = [CALENDAR_PUSH_PATH, GMAIL_PUSH_PATH].map((path) => path.slice(EVENT_INGRESS_PREFIX.length));

export type EventSourceConfig = Readonly<{
  secret: string;
  verify: 'hmac-sha256' | 'token';
  owner_do: string;
  timezone?: string;
  notify?: boolean;
}>;

export type EventEnvelope = Readonly<{
  subject: string;
  kind: string;
  title: string;
  detail?: string;
  url?: string;
  occurred_at?: string;
}>;

export type EventIngressEnv = PublicOriginEnv & Readonly<{
  OWNER_DO?: DurableObjectNamespace;
  // ONE_LOOP with the ingress queue bound: verified Google pushes are enqueued instead of sent to the owner object.
  ONE_LOOP?: string;
  INGRESS_QUEUE?: Readonly<{ send(body: IngressMessage, options?: Readonly<{ contentType?: 'json' }>): Promise<void> }>;
  WALDO_ROUTER_HMAC_SECRET?: string;
  SUPABASE_PROJECT_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
  WALDO_EVENT_SOURCES?: string;
  GMAIL_PUSH_PROJECT?: string;
}>;

const cap = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

export const parseEventSources = (raw: string | undefined): Readonly<Record<string, EventSourceConfig>> => {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, EventSourceConfig>;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    // A Google push path is served before the configured sources, so a source of the same name would never be reached.
    return Object.fromEntries(Object.entries(parsed).filter(([name]) => !PUSH_SOURCES.includes(name)));
  } catch {
    return {};
  }
};

const hmacSha256Hex = async (secret: string, body: string): Promise<string> => {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return [...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

const verify = async (config: EventSourceConfig, request: Request, body: string): Promise<boolean> => {
  if (config.verify === 'token') return sameSecret(request.headers.get('x-waldo-event-token') ?? '', config.secret);
  const given = request.headers.get('x-hub-signature-256') ?? '';
  return sameSecret(given, `sha256=${await hmacSha256Hex(config.secret, body)}`);
};

// A pre-formatted envelope from a generic source: subject/kind/title required, everything
// capped. Unknown fields are dropped; nothing is trusted beyond shape.
const genericEnvelope = (payload: Record<string, unknown>): EventEnvelope | null => {
  const subject = typeof payload.subject === 'string' ? payload.subject : '';
  const kind = typeof payload.kind === 'string' ? payload.kind : '';
  const title = typeof payload.title === 'string' ? payload.title : '';
  if (!subject || !kind || !title) return null;
  return {
    subject: cap(subject, 120), kind: cap(kind, 60), title: cap(title, 200),
    ...(typeof payload.detail === 'string' ? { detail: cap(payload.detail, 400) } : {}),
    ...(typeof payload.url === 'string' ? { url: cap(payload.url, 300) } : {}),
    ...(typeof payload.occurred_at === 'string' ? { occurred_at: cap(payload.occurred_at, 40) } : {}),
  };
};

// GitHub push + pull_request events, reduced to the generic envelope. Commit messages and PR
// titles are contributor-controlled text - capped here, tainted all the way down.
const githubEnvelope = (event: string, payload: Record<string, unknown>): EventEnvelope | null => {
  const repo = (payload.repository as { full_name?: string } | undefined)?.full_name ?? 'unknown repo';
  if (event === 'push') {
    const commits = Array.isArray(payload.commits) ? payload.commits as { message?: string }[] : [];
    const head = (payload.head_commit as { message?: string } | undefined)?.message ?? commits[0]?.message ?? '';
    const first = head.split('\n')[0] ?? '';
    const pusher = (payload.pusher as { name?: string } | undefined)?.name ?? 'someone';
    return {
      subject: cap(String(repo),120), kind: 'push',
      title: cap(`${pusher} pushed ${commits.length || 1} commit${commits.length === 1 ? '' : 's'}: ${first}`, 200),
      ...(typeof payload.compare === 'string' ? { url: cap(payload.compare, 300) } : {}),
    };
  }
  if (event === 'pull_request') {
    const pr = payload.pull_request as { title?: string; number?: number; html_url?: string } | undefined;
    if (!pr) return null;
    const action = typeof payload.action === 'string' ? payload.action : 'updated';
    return {
      subject: cap(String(repo),120), kind: `pull_request.${cap(action, 30)}`,
      title: cap(`PR #${pr.number ?? '?'} ${action}: ${pr.title ?? ''}`, 200),
      ...(typeof pr.html_url === 'string' ? { url: cap(pr.html_url, 300) } : {}),
    };
  }
  return null;
};

const queued = (env: EventIngressEnv): boolean => env.ONE_LOOP === '1' && env.INGRESS_QUEUE !== undefined;
// A push that could not be queued is answered 503, so Google retries it; one the queue refused as invalid is dropped.
const enqueued = async (queue: NonNullable<EventIngressEnv['INGRESS_QUEUE']>, input: Parameters<typeof enqueueIngress>[1]): Promise<Response> => {
  try {
    const outcome = await enqueueIngress(queue, input);
    if (outcome.state === 'refused') console.log(JSON.stringify({ hop: 'ingress_enqueue', ok: false, code: outcome.reason, source: input.source }));
    return new Response('ok');
  } catch {
    console.log(JSON.stringify({ hop: 'ingress_enqueue', ok: false, code: 'queue_unavailable', source: input.source }));
    return new Response('queue unavailable', { status: 503 });
  }
};

// A Calendar push names its owner in the channel token Waldo minted; it carries no event data.
// The owner object gets only channel, state and message number, and runs its own update check.
const handleCalendarPush = async (request: Request, env: EventIngressEnv): Promise<Response> => {
  if (request.method !== 'POST' || !env.OWNER_DO || !env.WALDO_ROUTER_HMAC_SECRET) return new Response('not found', { status: 404 });
  void request.body?.cancel();
  const push = parseCalendarPush(request.headers);
  if (!push) return new Response('ok');
  const doName = await verifyCalendarChannel(env.WALDO_ROUTER_HMAC_SECRET, push.token, push.channelId);
  if (!doName) return new Response('forbidden', { status: 403 });
  if (push.state !== 'sync' && queued(env)) return enqueued(env.INGRESS_QUEUE!, { do_name: doName, source: 'gcal', dedupe_key: `gcal:${push.channelId}:${push.messageNumber}`, received_at: Date.now(), payload: { channel_id: push.channelId, message_number: push.messageNumber } });
  try {
    const response = await env.OWNER_DO.get(env.OWNER_DO.idFromName(doName)).fetch('https://owner/google-push', {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'x-waldo-gcal-channel': push.channelId, 'x-waldo-gcal-state': push.state, 'x-waldo-gcal-number': String(push.messageNumber) },
    });
    void response.body?.cancel();
    // An owner object that does not take pushes (link mode) never will; a push is only a nudge, so stop Google retrying.
    if (response.status === 404) return new Response('ok');
    if (!response.ok) return new Response('owner unavailable', { status: 503 });
    return new Response('ok');
  } catch {
    console.log(JSON.stringify({ hop: 'calendar_push', ok: false, code: 'admission_unavailable' }));
    return new Response('owner unavailable', { status: 503 });
  }
};

type PushVerifier = (token: string, expect: Readonly<{ audience: string; serviceAccount: string; now: number; keys(kid: string): Promise<CryptoKey | null> }>) => Promise<boolean>;

// A Gmail push comes through Pub/Sub with Google's OIDC token for the owner's push service account.
// It names only a mailbox and a history point; the connections table says whose mailbox it is, and
// each owner object gets only its connection and the history point, then runs its own update check.
export const handleGmailPush = async (request: Request, env: EventIngressEnv, config: GmailPushConfig | null = gmailPush(env.GMAIL_PUSH_PROJECT), verify: PushVerifier = verifyPushToken): Promise<Response> => {
  const rpc = signedRpc(env);
  if (request.method !== 'POST' || !config || !env.OWNER_DO || !rpc) return new Response('not found', { status: 404 });
  const url = new URL(request.url);
  const token = /^Bearer ([A-Za-z0-9._-]{1,4096})$/.exec(request.headers.get('authorization') ?? '')?.[1] ?? '';
  if (!token || !(await verify(token, { audience: `${url.origin}${GMAIL_PUSH_PATH}`, serviceAccount: config.serviceAccount, now: Math.floor(Date.now() / 1000), keys: googlePushKeys() }))) return new Response('forbidden', { status: 403 });
  const push = parseGmailPush(await request.text());
  if (!push) return new Response('ok');
  try {
    const rows = await rpc('gmail_push_route', `gmailroute.${push.account}`, { p_account: push.account });
    const owners = Array.isArray(rows) ? rows.filter((row): row is { do_name: string; connection: string } => typeof row?.do_name === 'string' && typeof row?.connection === 'string') : [];
    if (queued(env)) {
      const sent = await Promise.all(owners.map(({ do_name, connection }) => enqueued(env.INGRESS_QUEUE!, { do_name, source: 'gmail', dedupe_key: `gmail:${connection}:${push.historyId}`, received_at: Date.now(), payload: { account: connection, history_id: push.historyId } })));
      return sent.every(response => response.ok) ? new Response('ok') : new Response('queue unavailable', { status: 503 });
    }
    const results = await Promise.all(owners.map(async ({ do_name, connection }) => {
      const response = await env.OWNER_DO!.get(env.OWNER_DO!.idFromName(do_name)).fetch('https://owner/gmail-push', {
        method: 'POST', signal: AbortSignal.timeout(5000), headers: { 'x-waldo-gmail-connection': connection, 'x-waldo-gmail-history': push.historyId },
      });
      void response.body?.cancel();
      // As for Calendar: an owner object that does not take pushes never will, and the push is only a nudge.
      return response.ok || response.status === 404;
    }));
    return results.every(Boolean) ? new Response('ok') : new Response('owner unavailable', { status: 503 });
  } catch {
    console.log(JSON.stringify({ hop: 'gmail_push', ok: false, code: 'admission_unavailable' }));
    return new Response('owner unavailable', { status: 503 });
  }
};

export const handleEventIngress = async (
  request: Request,
  env: EventIngressEnv,
  _waitUntil: (work: Promise<unknown>) => void,
): Promise<Response> => {
  const url = new URL(request.url);
  if (url.pathname === CALENDAR_PUSH_PATH) return handleCalendarPush(request, env);
  if (url.pathname === GMAIL_PUSH_PATH) return handleGmailPush(request, env);
  if (url.pathname === WHOOP_WEBHOOK_PATH) return handleWhoopWebhook(request, env);
  const source = url.pathname.slice(EVENT_INGRESS_PREFIX.length).replace(/\/+$/, '');
  const config = parseEventSources(env.WALDO_EVENT_SOURCES)[source];
  if (request.method !== 'POST' || !config || !env.OWNER_DO || !source || source.length>60 || source.includes('/')) {
    return new Response('not found', { status: 404 });
  }
  const reader=request.body?.getReader();if(!reader)return new Response('invalid body',{status:400});
  const chunks:Uint8Array[]=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536){void reader.cancel();return new Response('body too large',{status:413});}chunks.push(value);}}catch{return new Response('body unavailable',{status:400});}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  const body = new TextDecoder().decode(bytes);
  if (!(await verify(config, request, body))) return new Response('forbidden', { status: 403 });
  let envelope: EventEnvelope | null = null;
  try {
    const payload = JSON.parse(body) as Record<string, unknown>;
    envelope = source === 'github'
      ? githubEnvelope(request.headers.get('x-github-event') ?? '', payload)
      : genericEnvelope(payload);
  } catch {
    envelope = null;
  }
  // Unknown shapes are acknowledged and dropped: a verified source sending noise must not
  // become a retry storm at the provider.
  if (!envelope) return new Response('ok');
  const owners = env.OWNER_DO;
  const origin = publicOrigin(env, url);
  const notify = config.notify !== false;
  const digest = await hmacSha256Hex(config.secret, body);
  // Provider identity is scoped to a configured source and checked against raw bytes.
  // Without an explicit identity, byte-identical deliveries collapse intentionally.
  let explicit: unknown;
  try { explicit = (JSON.parse(body) as Record<string,unknown>).event_id; } catch { explicit = undefined; }
  const provider = source==='github' ? request.headers.get('x-github-delivery') : explicit;
  if(provider!=null && (typeof provider!=='string'||!provider||provider.length>200||/[\r\n]/.test(provider)))return new Response('invalid delivery identity',{status:400});
  const delivery = typeof provider==='string' ? `id:${provider}` : `body:${digest}`;
  const controller = new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    const headers: Record<string, string> = {
      'x-waldo-origin': origin,
      'x-waldo-event-source': source,
      'x-waldo-event-notify': notify ? '1' : '0',
      'x-waldo-event-delivery': delivery,
      'x-waldo-event-digest': digest,
    };
    if (config.timezone) headers['x-waldo-timezone'] = config.timezone;
    const timeout = new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error('admission_timeout'));},5000);});
    const response = await Promise.race([owners.get(owners.idFromName(config.owner_do)).fetch('https://telegram-owner/event', { method: 'POST', body: JSON.stringify(envelope), headers, signal:controller.signal }),timeout]);
    void response.body?.cancel();
    if(!response.ok)return new Response('owner admission unavailable',{status:503});
    return new Response('ok');
  } catch {
    console.log(JSON.stringify({hop:'event_route',ok:false,code:'admission_unavailable'}));
    return new Response('owner admission unavailable',{status:503});
  } finally {if(timer!==undefined)clearTimeout(timer);}
};
