import { linkCodeHash } from '../src/identity/owner-directory';
import { describe, expect, it, vi } from 'vitest';
import { appTranscriptPage, handleApp } from '../src/channels/app-api';
import type { ConsoleAuth } from '../src/identity/console-auth';

const SESSION = 'a'.repeat(32);
const CREDENTIAL = `owner-1.${SESSION}.sig`;

const fakeAuth = (over: Partial<ConsoleAuth> = {}) => {
  const calls: string[] = [];
  let revoked = false;
  const auth = {
    throttle: async () => true,
    sendCode: async (email: string) => { calls.push(`send:${email}`); return email === 'member@example.test'; },
    verifyOrJoin: async (email: string, code: string) => (email === 'member@example.test' && code === '123456' ? 'owner-1' : null),
    ownerAppCredential: async () => CREDENTIAL,
    readAppCredential: async (credential: string) => (credential === CREDENTIAL ? 'owner-1' : null),
    listSessions: async () => revoked ? [] : [{session:await linkCodeHash(SESSION),created_at:new Date().toISOString(),last_seen_at:new Date().toISOString(),expires_at:new Date(Date.now()+12*60*60_000).toISOString(),rotated_to:null,signed_in_at:new Date().toISOString()}],
    revokeSession: async () => { calls.push('revoke'); revoked=true; return true; },
    ...over,
  } as unknown as ConsoleAuth;
  return { auth, calls };
};
const forwards: Request[] = [];
const env = () => ({
  OWNER_DO: { idFromName: (n: string) => n, get: () => ({ fetch: async (r: Request) => { forwards.push(r); return Response.json({ forwarded: true }); } }) },
  RESPONSIBILITY_RATE_LIMITER: { limit: async () => ({ success: true }) },
  SUPABASE_PROJECT_URL:'https://directory.fixture.invalid',SUPABASE_PUBLISHABLE_KEY:'fictional-public-key',WALDO_ROUTER_HMAC_SECRET:'fictional-router-secret-00000000000000000',
}) as never;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://w.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('app sign-in and main chat routes', () => {
  it('ignores paths outside /app/v1', async () => {
    expect(await handleApp(new Request('https://w.test/console'), env(), fakeAuth().auth)).toBeNull();
  });
  it('answers ok only when a code was sent, and names the refusal when none was', async () => {
    const { auth } = fakeAuth();
    const known = await handleApp(post('/app/v1/auth/code', { email: 'member@example.test' }), env(), auth);
    const unknown = await handleApp(post('/app/v1/auth/code', { email: 'stranger@example.test' }), env(), auth);
    expect([known!.status, await known!.json()]).toEqual([200, { ok: true }]);
    expect([unknown!.status, await unknown!.json()]).toEqual([403, { error: 'signup_closed' }]);
  });
  it('verifies a code into the console session artifact and labels the surface app', async () => {
    const response = await handleApp(post('/app/v1/auth/verify', { email: 'member@example.test', code: '123456' }), env(), fakeAuth().auth);
    expect(await response!.json()).toMatchObject({ state: 'active', credential: CREDENTIAL, surface: 'app' });
    expect(response!.headers.get('cache-control')).toBe('no-store');
  });
  it('says needs_invite for a wrong code without opening a session', async () => {
    const ownerAppCredential = vi.fn(async () => CREDENTIAL);
    const response = await handleApp(post('/app/v1/auth/verify', { email: 'member@example.test', code: '000000' }), env(), fakeAuth({ ownerAppCredential }).auth);
    expect(await response!.json()).toEqual({ state: 'needs_invite' });
    expect(ownerAppCredential).not.toHaveBeenCalled();
  });
  it('rejects without a valid credential, generically', async () => {
    const response = await handleApp(new Request('https://w.test/app/v1/session'), env(), fakeAuth().auth);
    expect([response!.status, await response!.json()]).toEqual([401, { error: 'unavailable' }]);
    const bad = await handleApp(new Request('https://w.test/app/v1/session', { headers: { authorization: 'Bearer not-a-real-credential-value' } }), env(), fakeAuth().auth);
    expect(bad!.status).toBe(401);
  });
  it('fails closed when the session check is unavailable', async () => {
    const readAppCredential = async () => { throw new Error('down'); };
    const response = await handleApp(new Request('https://w.test/app/v1/session', { headers: { authorization: `Bearer ${CREDENTIAL}` } }), env(), fakeAuth({ readAppCredential }).auth);
    expect(response!.status).toBe(503);
  });
  it('signs out by revoking exactly its own session', async () => {
    const { auth, calls } = fakeAuth();
    const push=vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json(0));
    const response = await handleApp(post('/app/v1/auth/signout', {}, { authorization: `Bearer ${CREDENTIAL}` }), env(), auth);
    push.mockRestore();
    expect(await response!.json()).toEqual({ result: 'revoked' });
    expect(calls).toContain('revoke');
  });
  it('forwards chat calls to the credential owner DO and never takes an owner id from the client', async () => {
    forwards.length = 0;
    const response = await handleApp(post('/app/v1/chat/main/messages', { client_message_id: 'c1', text: 'hi', owner: 'someone-else' }, { authorization: `Bearer ${CREDENTIAL}` }), env(), fakeAuth().auth);
    expect(await response!.json()).toEqual({ forwarded: true });
    expect(forwards[0]!.headers.get('x-waldo-do-name')).toBe('owner-1');
    expect(new URL(forwards[0]!.url).pathname).toBe('/app/v1/chat/main/messages');
  });
  it('forwards a file read to the credential owner DO as a counted read, and refuses any other method or an unauthenticated read', async () => {
    forwards.length = 0;
    const keys: string[] = [];
    const counted = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } } as never;
    const path = `/app/v1/files/${encodeURIComponent('exp:t1')}`;
    expect(await (await handleApp(new Request(`https://w.test${path}`, { headers: { authorization: `Bearer ${CREDENTIAL}` } }), counted, fakeAuth().auth))!.json()).toEqual({ forwarded: true });
    expect(new URL(forwards[0]!.url).pathname).toBe(path);expect(forwards[0]!.headers.get('x-waldo-do-name')).toBe('owner-1');expect(keys).toEqual(['app-read:owner-1']);
    expect((await handleApp(new Request(`https://w.test${path}`, { method: 'POST', headers: { authorization: `Bearer ${CREDENTIAL}` } }), env(), fakeAuth().auth))!.status).toBe(405);
    expect((await handleApp(new Request(`https://w.test${path}`), env(), fakeAuth().auth))!.status).toBe(401);
    expect(forwards).toHaveLength(1);
  });
  it('forwards the configured public origin, not the host the app called', async () => {
    forwards.length = 0;
    const configured = { ...(env() as object), WALDO_PUBLIC_ORIGIN: 'https://staging.fixture.invalid' } as never;
    await handleApp(post('/app/v1/chat/main/messages', { client_message_id: 'c1', text: 'hi' }, { authorization: `Bearer ${CREDENTIAL}` }), configured, fakeAuth().auth);
    expect(forwards[0]!.headers.get('x-waldo-app-origin')).toBe('https://staging.fixture.invalid');
  });
  it('forwards a stop to the owner DO and counts it as a read, not a send', async () => {
    forwards.length = 0;
    const keys: string[] = [];
    const counted = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } } as never;
    const response = await handleApp(new Request('https://w.test/app/v1/chat/main/messages/client-msg-0001/cancel', { method: 'POST', headers: { authorization: `Bearer ${CREDENTIAL}` } }), counted, fakeAuth().auth);
    expect(await response!.json()).toEqual({ forwarded: true });
    expect(forwards[0]!.method).toBe('POST');
    expect(new URL(forwards[0]!.url).pathname).toBe('/app/v1/chat/main/messages/client-msg-0001/cancel');
    expect(keys).toEqual(['app-read:owner-1']);
  });
  it('forwards the phone\'s time zone to the owner DO with the session, in its own rate bucket, never the chat-send one', async () => {
    forwards.length = 0;
    const keys: string[] = [];
    const counted = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } } as never;
    const report = (method: string) => new Request('https://w.test/app/v1/device/timezone', { method, headers: { authorization: `Bearer ${CREDENTIAL}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify({ timezone: 'Asia/Kolkata' }) } : {}) });
    const response = await handleApp(report('POST'), counted, fakeAuth().auth);
    expect(await response!.json()).toEqual({ forwarded: true });
    expect([forwards[0]!.method, new URL(forwards[0]!.url).pathname, forwards[0]!.headers.get('x-waldo-do-name'), await forwards[0]!.json()]).toEqual(['POST', '/app/v1/device/timezone', 'owner-1', { timezone: 'Asia/Kolkata' }]);
    expect(forwards[0]!.headers.get('x-waldo-app-session-hash')).toMatch(/^[0-9a-f]{64}$/);
    expect(keys).toEqual(['app-device-timezone:owner-1']);
    expect((await handleApp(report('GET'), counted, fakeAuth().auth))!.status).toBe(404);
    expect(forwards).toHaveLength(1);
    expect((await handleApp(new Request('https://w.test/app/v1/device/timezone', { method: 'POST', body: '{}' }), counted, fakeAuth().auth))!.status).toBe(401);
  });
  it('the phone\'s focus is always there (night is information, never a hold): forwarded with the session in its own rate bucket', async () => {
    forwards.length = 0;
    const keys: string[] = [];
    const counted = () => ({ ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } }) as never;
    const report = (method: string, headers: Record<string, string> = { authorization: `Bearer ${CREDENTIAL}` }) => new Request('https://w.test/app/v1/device/focus', { method, headers: { ...headers, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify({ state: 'sleeping', at: '2026-11-28T23:10:00+05:30' }) } : {}) });
    const response = await handleApp(report('POST'), counted(), fakeAuth().auth);
    expect(await response!.json()).toEqual({ forwarded: true });
    expect([forwards[0]!.method, new URL(forwards[0]!.url).pathname, forwards[0]!.headers.get('x-waldo-do-name'), await forwards[0]!.json()]).toEqual(['POST', '/app/v1/device/focus', 'owner-1', { state: 'sleeping', at: '2026-11-28T23:10:00+05:30' }]);
    expect(forwards[0]!.headers.get('x-waldo-app-session-hash')).toMatch(/^[0-9a-f]{64}$/);
    expect(keys).toEqual(['app-device-focus:owner-1']);
    expect((await handleApp(report('GET'), counted(), fakeAuth().auth))!.status).toBe(404);
    expect((await handleApp(report('POST', {}), counted(), fakeAuth().auth))!.status).toBe(401);
    expect(forwards).toHaveLength(1);
  });
  it('forwards device signals to the owner DO on their own budget while DEVICE_SIGNALS is on, and is absent while it is off', async () => {
    forwards.length = 0;
    const keys: string[] = [];
    const counted = (on: boolean) => ({ ...(env() as object), ...(on ? { DEVICE_SIGNALS: '1' } : {}), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } }) as never;
    const body = { request_id: 'req-00000001', device_id: '3f2b8c1e-5a6d-4e7f-8a9b-0c1d2e3f4a5b', state: 'charging', observed_at: '2026-12-01T22:10:00+05:30' };
    const send = (path: string, method = 'POST', payload: unknown = body) => new Request(`https://w.test${path}`, { method, headers: { authorization: `Bearer ${CREDENTIAL}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: JSON.stringify(payload) } : {}) });
    const signals = ['/app/v1/device/power', '/app/v1/device/app-open', '/app/v1/device/unlock', '/app/v1/device/sleep-plan'];
    for (const path of signals)
      expect((await handleApp(send(path), counted(false), fakeAuth().auth))!.status, path).toBe(404);
    expect(forwards).toHaveLength(0);
    // Opening the app and unlocking the phone reach the owner's object, which wakes Waldo on them.
    for (const path of signals)
      expect(await (await handleApp(send(path), counted(true), fakeAuth().auth))!.json(), path).toEqual({ forwarded: true });
    expect(await Promise.all(forwards.map(async sent => [new URL(sent.url).pathname, sent.headers.get('x-waldo-do-name'), await sent.json()])))
      .toEqual(signals.map(path => [path, 'owner-1', body]));
    expect(forwards.every(sent => /^[0-9a-f]{64}$/.test(sent.headers.get('x-waldo-app-session-hash') ?? ''))).toBe(true);
    expect(keys).toEqual(signals.map(() => 'app-device-signals:owner-1'));
    expect((await handleApp(send('/app/v1/device/power', 'GET'), counted(true), fakeAuth().auth))!.status).toBe(405);
    expect((await handleApp(send('/app/v1/device/power', 'POST', { pad: 'x'.repeat(4_000) }), counted(true), fakeAuth().auth))!.status).toBe(413);
    expect(forwards).toHaveLength(signals.length);
  });
  it('forwards a rating PUT with its body to the owner DO as a read, and answers PUT anywhere else with 405', async () => {
    forwards.length = 0;
    const keys: string[] = [];
    const counted = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } } as never;
    const put = (path: string) => new Request(`https://w.test${path}`, { method: 'PUT', headers: { authorization: `Bearer ${CREDENTIAL}`, 'content-type': 'application/json' }, body: JSON.stringify({ request_id: 'rating-0001', rating: 'up' }) });
    const response = await handleApp(put('/app/v1/chat/main/messages/entry%3A42/rating'), counted, fakeAuth().auth);
    expect(await response!.json()).toEqual({ forwarded: true });
    expect([forwards[0]!.method, new URL(forwards[0]!.url).pathname, await forwards[0]!.json()]).toEqual(['PUT', '/app/v1/chat/main/messages/entry%3A42/rating', { request_id: 'rating-0001', rating: 'up' }]);
    expect(keys).toEqual(['app-read:owner-1']);
    for (const path of ['/app/v1/chat/main/messages', '/app/v1/chat/main', '/app/v1/chat/main/messages/client-msg-0001/cancel'])
      expect((await handleApp(put(path), counted, fakeAuth().auth))!.status).toBe(405);
    expect(forwards).toHaveLength(1);
  });
  it('forwards thread calls to the credential owner DO: a list as a read, a change as a send', async () => {
    forwards.length = 0;
    const keys: string[] = [];
    const counted = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } } as never;
    const bearer = { authorization: `Bearer ${CREDENTIAL}` };
    expect(await (await handleApp(new Request('https://w.test/app/v1/threads?state=active', { headers: bearer }), counted, fakeAuth().auth))!.json()).toEqual({ forwarded: true });
    const rename = post('/app/v1/threads/thr_11111111-2222-4333-8444-555555555555/rename', { operation_id: '0b6f3c1e-8a2d-4f5b-9c7e-000000000001', expected_title_revision: 1, title: 'Trip' }, bearer);
    expect(await (await handleApp(rename, counted, fakeAuth().auth))!.json()).toEqual({ forwarded: true });
    expect(forwards.map(request => [request.method, new URL(request.url).pathname + new URL(request.url).search, request.headers.get('x-waldo-do-name')])).toEqual([
      ['GET', '/app/v1/threads?state=active', 'owner-1'], ['POST', '/app/v1/threads/thr_11111111-2222-4333-8444-555555555555/rename', 'owner-1']]);
    expect(keys).toEqual(['app-read:owner-1', 'app-chat-send:owner-1']);
  });
  it('forwards the calendar day to the credential owner DO as a read, and refuses it without a credential or over the limit', async () => {
    forwards.length = 0;
    const keys: string[] = [];
    const counted = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } } as never;
    const auth = fakeAuth().auth, day = (headers: Record<string, string>) => new Request('https://w.test/app/v1/calendar/day?day=2026-10-27', { headers });
    expect(await (await handleApp(day({ authorization: `Bearer ${CREDENTIAL}` }), counted, auth))!.json()).toEqual({ forwarded: true });
    expect(forwards.map(r => [r.method, new URL(r.url).pathname + new URL(r.url).search, r.headers.get('x-waldo-do-name')])).toEqual([['GET', '/app/v1/calendar/day?day=2026-10-27', 'owner-1']]);
    expect(keys).toEqual(['app-read:owner-1']);
    expect((await handleApp(day({}), counted, auth))!.status).toBe(401);
    const limited = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async () => ({ success: false }) } } as never;
    expect((await handleApp(day({ authorization: `Bearer ${CREDENTIAL}` }), limited, auth))!.status).toBe(429);
    expect(forwards).toHaveLength(1);
    expect((await handleApp(post('/app/v1/calendar/day', {}, { authorization: `Bearer ${CREDENTIAL}` }), counted, auth))!.status).toBe(405);
    expect(forwards).toHaveLength(1);
    expect(keys).toEqual(['app-read:owner-1', 'app-chat-send:owner-1']);
  });
  it('forwards a calendar proposal to the credential owner DO as a POST on its own budget, and refuses it without a credential or over the limit', async () => {
    forwards.length = 0;
    const keys: string[] = [];
    const counted = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } } as never;
    const auth = fakeAuth().auth, bearer = { authorization: `Bearer ${CREDENTIAL}` };
    const body = { request_id: 'request-0001', change: { action: 'cancel', event_id: 'evt_0123456789abcdef', day: '2026-10-27' } };
    expect(await (await handleApp(post('/app/v1/calendar/proposals', body, bearer), counted, auth))!.json()).toEqual({ forwarded: true });
    expect([forwards[0]!.method, new URL(forwards[0]!.url).pathname, forwards[0]!.headers.get('x-waldo-do-name'), await forwards[0]!.json()]).toEqual(['POST', '/app/v1/calendar/proposals', 'owner-1', body]);
    expect(keys).toEqual(['app-calendar-proposal:owner-1']);
    expect((await handleApp(post('/app/v1/calendar/proposals', body), counted, auth))!.status).toBe(401);
    const limited = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async () => ({ success: false }) } } as never;
    expect((await handleApp(post('/app/v1/calendar/proposals', body, bearer), limited, auth))!.status).toBe(429);
    expect((await handleApp(new Request('https://w.test/app/v1/calendar/proposals', { headers: bearer }), counted, auth))!.status).toBe(405);
    expect(forwards).toHaveLength(1);
  });
  it('rate limits chat sends per owner and fails closed without the limiter', async () => {
    const auth = fakeAuth().auth;
    const limited = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async () => ({ success: false }) } } as never;
    const send = () => post('/app/v1/chat/main/messages', { client_message_id: 'client-msg-0001', text: 'hi' }, { authorization: `Bearer ${CREDENTIAL}` });
    expect((await handleApp(send(), limited, auth))!.status).toBe(429);
    const absent = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: undefined } as never;
    expect((await handleApp(send(), absent, auth))!.status).toBe(503);
  });
  it('rate limits protected reads before forwarding or exposing inventory', async () => {
    const auth=fakeAuth().auth,limited={...(env() as object),RESPONSIBILITY_RATE_LIMITER:{limit:async()=>({success:false})}} as never;
    for(const path of ['/session','/chat/main','/chat/main/messages/client-msg-0001','/controls?view=day','/actions/action-id-0001']) {
      expect((await handleApp(new Request(`https://w.test/app/v1${path}`,{headers:{authorization:`Bearer ${CREDENTIAL}`}}),limited,auth))!.status).toBe(429);
    }
  });
  it('forwards the contract revisions a build declares, and drops a value that does not parse', async () => {
    forwards.length = 0;
    const auth = fakeAuth().auth, read = (contract?: string) => handleApp(new Request('https://w.test/app/v1/approvals', { headers: { authorization: `Bearer ${CREDENTIAL}`, ...(contract === undefined ? {} : { 'x-waldo-app-contract': contract }) } }), env(), auth);
    for (const contract of ['approvals=2', 'approvals=2,threads=3', undefined, 'approvals=two', 'approvals=2,approvals=2']) await read(contract);
    expect(forwards.map(r => r.headers.get('x-waldo-app-contract'))).toEqual(['approvals=2', 'approvals=2,threads=3', null, null, null]);
  });
  it('forwards approval reads and decisions to the credential owner DO, with decisions in their own rate bucket', async () => {
    forwards.length = 0; const keys: string[] = [];
    const counted = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; } } } as never;
    const auth = fakeAuth().auth, bearer = { authorization: `Bearer ${CREDENTIAL}` };
    expect(await (await handleApp(new Request('https://w.test/app/v1/approvals?state=open', { headers: bearer }), counted, auth))!.json()).toEqual({ forwarded: true });
    const decision = { approval_id: 'p1', action: 'approve', expected_digest: `sha256:${'a'.repeat(64)}`, request_id: 'decision-0001', owner: 'someone-else' };
    expect(await (await handleApp(post('/app/v1/approvals/decisions', decision, bearer), counted, auth))!.json()).toEqual({ forwarded: true });
    expect(forwards.map(r => `${r.method} ${new URL(r.url).pathname}${new URL(r.url).search}`)).toEqual(['GET /app/v1/approvals?state=open', 'POST /app/v1/approvals/decisions']);
    expect(forwards.map(r => r.headers.get('x-waldo-do-name'))).toEqual(['owner-1', 'owner-1']);
    expect(keys).toEqual(['app-read:owner-1', 'app-approval-decision:owner-1']);
    expect((await handleApp(post('/app/v1/approvals', {}, bearer), counted, auth))!.status).toBe(405);
    expect((await handleApp(new Request('https://w.test/app/v1/approvals/decisions', { headers: bearer }), counted, auth))!.status).toBe(405);
    const anonymous = await handleApp(post('/app/v1/approvals/decisions', decision), counted, auth);
    expect([anonymous!.status, await anonymous!.json()]).toEqual([401, { error: 'unavailable' }]);
    const limited = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async () => ({ success: false }) } } as never;
    expect((await handleApp(post('/app/v1/approvals/decisions', decision, bearer), limited, auth))!.status).toBe(429);
    expect(forwards).toHaveLength(2);
  });
  it('rate limits sign-in attempts', async () => {
    const limited = { ...(env() as object), RESPONSIBILITY_RATE_LIMITER: { limit: async () => ({ success: false }) } } as never;
    const response = await handleApp(post('/app/v1/auth/code', { email: 'member@example.test' }), limited, fakeAuth().auth);
    expect(response!.status).toBe(429);
  });
});

describe('main chat transcript page', () => {
  const entry = (n: number, role: 'user' | 'assistant', surface = 'telegram') => ({ id: `e${n}`, ownerId: 'o', chatId: 'c', parentId: null, threadAnchorId: null, surface, modelPayload: `m${n}`, appPayload: `text ${n}`, modelProjection: { mode: 'include' as const }, role });
  const all = Array.from({ length: 5 }, (_, i) => entry(i, i % 2 === 0 ? 'user' : 'assistant', i < 2 ? 'telegram' : 'app'));
  it('returns newest first with the channel label and a cursor for older rows', () => {
    const page = appTranscriptPage(all, null, 2);
    expect(page.messages.map(m => m.text)).toEqual(['text 4', 'text 3']);
    expect(page.messages[0]).toMatchObject({ id: 'e4', role: 'user', channel: 'app', parent_id: null, parts: [{ type: 'text', text: 'text 4' }] });
    expect(page.next_cursor).toBe('before:e3');
    const older = appTranscriptPage(all, page.next_cursor, 10);
    expect(older.messages.map(m => m.text)).toEqual(['text 2', 'text 1', 'text 0']);
    expect(older.messages[2]!.channel).toBe('telegram');
    expect(older.next_cursor).toBeNull();
  });
  it('shows a stored receipt as a part and keeps its line in the text, byte for byte the part\'s fallback', () => {
    const receipt = { line: 'Done: reminder set', items: [{ kind: 'reminder_set', target: null, outcome: 'accepted' as const, via_task: false, at: Date.UTC(2026, 9, 13, 8), digest: null }], more: 0 };
    const part = { type: 'receipt', items: receipt.items, more: 0, fallback_text: 'Done: reminder set' };
    const shown = (appPayload: string) => appTranscriptPage([{ ...entry(20, 'assistant', 'app'), appPayload, receipt }], null, 5).messages[0]!;
    expect(shown('Set for 9.\n\nDone: reminder set')).toMatchObject({ text: 'Set for 9.\n\nDone: reminder set', parts: [{ type: 'text', text: 'Set for 9.\n\nDone: reminder set' }, part] });
    expect(shown('Set for 9.\n\nDone: reminder set').text.endsWith(`\n\n${part.fallback_text}`)).toBe(true);
    expect(shown('Set for 9. Done: reminder set')).toMatchObject({ text: 'Set for 9. Done: reminder set', parts: [{ type: 'text' }, part] });
    expect(shown('\n\nDone: reminder set')).toMatchObject({ text: '\n\nDone: reminder set', parts: [{ type: 'text' }, part] });
    expect(appTranscriptPage([entry(21, 'assistant', 'app')], null, 5).messages[0]!.parts).toEqual([{ type: 'text', text: 'text 21' }]);
  });
  it('attaches the approval parts presented for a run to the assistant reply to that run', () => {
    const part: import('../src/channels/surfaces/app').AppApprovalPart = { type: 'approval', approval_id: 'p1', kind: 'calendar_change', review: 'Proposed: Walk', payload_digest: `sha256:${'b'.repeat(64)}`, actions: ['approve', 'edit', 'skip'], expires_at: Date.UTC(2026, 9, 10, 15), fallback_text: 'Walk' };
    const user = entry(10, 'user', 'app'), first = { ...entry(11, 'assistant', 'app'), parentId: 'e10' }, reply = { ...entry(12, 'assistant', 'app'), parentId: 'e10' };
    const asked: string[] = [];
    const page = appTranscriptPage([user, first, reply], null, 10, parentId => { asked.push(parentId); return parentId === 'e10' ? { live: [part], fallbacks: [part.fallback_text] } : { live: [], fallbacks: [] }; });
    expect(page.messages[0]!.parts).toEqual([{ type: 'text', text: 'text 12' }, part]);
    expect(page.messages[1]!.parts).toEqual([{ type: 'text', text: 'text 11' }]);
    expect(page.messages[2]!.parts).toEqual([{ type: 'text', text: 'text 10' }]);
    expect(asked).toEqual(['e10']);
  });
  it('gives a reply that carries an approval part readable text of its own, for readers that drop the part', () => {
    const part: import('../src/channels/surfaces/app').AppApprovalPart = { type: 'approval', approval_id: 'p2', kind: 'google_task_change', review: 'Google task change to review', payload_digest: `sha256:${'c'.repeat(64)}`, actions: ['approve', 'edit', 'skip'], expires_at: Date.UTC(2026, 9, 10, 15), fallback_text: 'update Google task “Buy milk” in Errands (me@example.com).' };
    const user = entry(20, 'user', 'app'), silent = { ...entry(21, 'assistant', 'app'), parentId: 'e20', appPayload: '  ' };
    const [reply] = appTranscriptPage([user, silent], null, 10, () => ({ live: [part], fallbacks: [part.fallback_text] })).messages;
    expect(reply).toMatchObject({ id: 'e21', text: part.fallback_text, parts: [{ type: 'text', text: part.fallback_text }, part] });
    const spoken = { ...silent, appPayload: 'I prepared the task change.' };
    expect(appTranscriptPage([user, spoken], null, 10, () => ({ live: [part], fallbacks: [part.fallback_text] })).messages[0]).toMatchObject({ text: 'I prepared the task change.', parts: [{ type: 'text', text: 'I prepared the task change.' }, part] });
    const decided = appTranscriptPage([user, silent], null, 10, () => ({ live: [], fallbacks: [part.fallback_text] })).messages[0]!;
    expect(decided).toEqual({ id: 'e21', role: 'assistant', text: part.fallback_text, parts: [{ type: 'text', text: part.fallback_text }], channel: 'app', parent_id: 'e20' });
  });
  it('skips rows with no role and treats a bad cursor as the start', () => {
    const { role: _role, ...bare } = entry(9, 'user');
    expect(appTranscriptPage([bare as never, ...all], 'zzz', 50).messages).toHaveLength(5);
  });
});


it('requires valid fresh inventory for session DTO and push-first verified signout',async()=>{
  const headers={authorization:`Bearer ${CREDENTIAL}`};
  const missing=fakeAuth({listSessions:async()=>[]}).auth;
  expect((await handleApp(new Request('https://w.test/app/v1/session',{headers}),env(),missing))!.status).toBe(503);
  const stillLive=fakeAuth({revokeSession:async()=>true}).auth;
  const fetcher=vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json(0));
  try{expect((await handleApp(post('/app/v1/auth/signout',{},headers),env(),stillLive))!.status).toBe(503);}finally{fetcher.mockRestore();}
  const {auth,calls}=fakeAuth();
  const failedPush=vi.spyOn(globalThis,'fetch').mockResolvedValue(Response.json({revoked:true}));
  try{expect((await handleApp(post('/app/v1/auth/signout',{},headers),env(),auth))!.status).toBe(503);expect(calls).not.toContain('revoke');}finally{failedPush.mockRestore();}
});

it('fences again once the session is revoked, and a failed second fence does not fail the signout',async()=>{
  const {auth,calls}=fakeAuth();
  const owners={idFromName:(n:string)=>n,get:()=>({fetch:async()=>{calls.push('fence');return new Response('{}',{status:calls.filter(call=>call==='fence').length===1?200:503});}})};
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>{calls.push('push');return Response.json(0);});
  try{
    const response=await handleApp(post('/app/v1/auth/signout',{},{authorization:`Bearer ${CREDENTIAL}`}),{...env() as object,OWNER_DO:owners} as never,auth);
    expect([response!.status,await response!.json()]).toEqual([200,{result:'revoked'}]);
    expect(calls).toEqual(['fence','push','revoke','fence']);
  }finally{fetcher.mockRestore();}
});

it('fences the session\'s in-flight work before revoking it, and revokes nothing when the fence cannot be placed',async()=>{
  const fences:Request[]=[];
  const owners=(status:number)=>({idFromName:(n:string)=>n,get:()=>({fetch:async(r:Request)=>{fences.push(r);return new Response('{}',{status});}})});
  const headers={authorization:`Bearer ${CREDENTIAL}`};
  const withOwners=(status:number)=>({...env() as object,OWNER_DO:owners(status)}) as never;
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json(0));
  try{
    const failing=fakeAuth();
    expect((await handleApp(post('/app/v1/auth/signout',{},headers),withOwners(503),failing.auth))!.status).toBe(503);
    expect(failing.calls).not.toContain('revoke');
    expect(fences).toHaveLength(1);
    const url=new URL(fences[0]!.url);expect(url.pathname).toBe('/app/v1/internal/session-fence');
    expect(fences[0]!.method).toBe('POST');
    expect(fences[0]!.headers.get('x-waldo-do-name')).toBe('owner-1');
    expect(fences[0]!.headers.get('x-waldo-app-session-hash')).toMatch(/^[a-f0-9]{64}$/);
    expect(fences[0]!.headers.get('x-waldo-fence-sig')).toMatch(/^[a-f0-9]{16,}$/);
  }finally{fetcher.mockRestore();}
});

describe('Connect iMessage from the app', () => {
  const route = '/app/v1/channels/imessage/link-code';
  const authed = (method = 'POST') => new Request(`https://w.test${route}`, { method, headers: { authorization: `Bearer ${CREDENTIAL}` } });
  const withAddress = () => ({ ...(env() as object), IMESSAGE_WALDO_ADDRESS: 'woof@heywaldo.in' }) as never;

  it('issues a one-time imessage code for the signed-in owner, with a one-tap Messages link', async () => {
    const issued: string[] = [];
    const { auth } = fakeAuth({ issueProviderLinkCode: async (doName: string, provider: string) => { issued.push(`${doName}:${provider}`); return 'ABCDEFGHJK'; } } as never);
    const response = await handleApp(authed(), withAddress(), auth);
    expect(response!.status).toBe(200);
    expect(await response!.json()).toEqual({ code: 'ABCDEFGHJK', text: 'waldo ABCDEFGHJK', address: 'woof@heywaldo.in',
      send_url: 'sms:woof@heywaldo.in&body=waldo%20ABCDEFGHJK', expires_in_seconds: 600 });
    expect(issued).toEqual(['owner-1:imessage']); // always the authenticated owner's own code
  });

  it('issues a code to a session signed in over two hours ago, without asking for a fresh email code', async () => {
    const issued: string[] = [];
    const issueProviderLinkCode = async (doName: string, provider: string) => { issued.push(`${doName}:${provider}`); return 'ABCDEFGHJK'; };
    const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const auth = fakeAuth({ issueProviderLinkCode, listSessions: async () => [{ session: await linkCodeHash(SESSION), created_at: old, last_seen_at: old, signed_in_at: old }] } as never).auth;
    expect((await handleApp(authed(), withAddress(), auth))!.status).toBe(200);
    expect(issued).toEqual(['owner-1:imessage']);
  });

  it('starts a health provider connection for a session signed in over two hours ago', async () => {
    const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const auth = fakeAuth({ listSessions: async () => [{ session: await linkCodeHash(SESSION), created_at: old, last_seen_at: old, signed_in_at: old }] } as never).auth;
    const answer = { provider: 'whoop', authorize_url: 'https://api.prod.whoop.com/oauth/oauth2/auth?client_id=x&state=AbCd1234', expires_at: 1_790_000_000_000 };
    const owner = { ...(env() as object), OWNER_DO: { idFromName: (n: string) => n, get: () => ({ fetch: async () => Response.json(answer) }) } } as never;
    const request = new Request('https://w.test/app/v1/health/providers/connect', { method: 'POST',
      headers: { authorization: `Bearer ${CREDENTIAL}`, 'x-waldo-app-contract': 'health=2', 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: 'provider-connect-1', provider: 'whoop' }) });
    const response = await handleApp(request, owner, auth);
    expect([response!.status, await response!.json()]).toEqual([200, answer]);
  });

  it('refuses without a session, other methods, and where the Waldo number is not configured', async () => {
    const { auth } = fakeAuth({ issueProviderLinkCode: async () => 'ABCDEFGHJK' } as never);
    expect((await handleApp(new Request(`https://w.test${route}`, { method: 'POST' }), withAddress(), auth))!.status).toBe(401);
    expect((await handleApp(authed('GET'), withAddress(), auth))!.status).toBe(405);
    expect((await handleApp(authed(), env(), auth))!.status).toBe(503);
    expect((await handleApp(authed(), withAddress(), fakeAuth({ issueProviderLinkCode: async () => null } as never).auth))!.status).toBe(503);
  });
});

describe('a chat attachment upload at the Worker', () => {
  const upload = (headers: Record<string, string>) => new Request('https://w.test/app/v1/chat/uploads', {
    method: 'POST', body: new Uint8Array(1024).fill(7), headers: { authorization: `Bearer ${CREDENTIAL}`, ...headers } });
  const on = () => ({ ...(env() as object), APP_CHAT_ATTACHMENTS: '1' }) as never;

  it('refuses an upload its headers already rule out without reading its bytes or reaching the owner object', async () => {
    for (const [headers, status, error] of [
      [{ 'content-type': 'image/png', 'x-waldo-upload-kind': 'sticker' }, 400, 'invalid_kind'],
      [{ 'content-type': 'image/png' }, 400, 'invalid_kind'],
      [{ 'content-type': 'image/png', 'x-waldo-upload-kind': 'voice' }, 415, 'unsupported_type'],
      [{ 'content-type': 'application/pdf', 'x-waldo-upload-kind': 'file', 'x-waldo-upload-name': '%E0%A4%A' }, 400, 'invalid_name'],
      [{ 'content-type': 'application/pdf', 'x-waldo-upload-kind': 'file' }, 400, 'invalid_name'],
    ] as const) {
      forwards.length = 0;
      const request = upload(headers);
      const response = (await handleApp(request, on(), fakeAuth().auth))!;
      expect([error, response.status, await response.json(), request.bodyUsed, forwards.length]).toEqual([error, status, { error }, false, 0]);
    }
  });

  it('forwards an upload whose headers pass to the owner object, with its kind and name', async () => {
    forwards.length = 0;
    const response = (await handleApp(upload({ 'content-type': 'application/pdf', 'x-waldo-upload-kind': 'file', 'x-waldo-upload-name': 'lease.pdf' }), on(), fakeAuth().auth))!;
    expect(await response.json()).toEqual({ forwarded: true });
    expect([forwards[0]!.headers.get('x-waldo-upload-kind'), forwards[0]!.headers.get('x-waldo-upload-name'), (await forwards[0]!.arrayBuffer()).byteLength]).toEqual(['file', 'lease.pdf', 1024]);
  });
});
