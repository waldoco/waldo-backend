import { expect, it, vi } from 'vitest';
import { browsePageArgsSchema, buildSessionState } from '@waldo/contracts';
import { browsePageHandler } from '../src/tools/live/browser';
import { PublicReadRefusal, cloudflarePublicRead } from '../src/channels/cloudflare-public-read';
import { runToolLoop } from '../src/conversation/tool-loop';
import { sanitise } from '../src/scribe/sanitiser';
import { inMemoryToolOutputStore } from '../src/conversation/tool-output-store';
import { readToolOutputHandler } from '../src/tools/read-tool-output';
import { OWNER_CHAT_RUN } from './helpers/run-facts';

const args = { url: 'https://example.com/menu', instruction: 'Find vegetarian options' };
const context = { authenticatedUserId: 'owner-a', egressAllowlist: ['*'], assertTaskSourceCurrent: async () => {} } as never;
type FakeFrame = { parentFrame(): FakeFrame | null };
const fake = () => {
  const calls: string[] = []; let active = true;
  const mainFrame: FakeFrame = { parentFrame: () => null }, listeners: Record<string, ((request: unknown) => void)[]> = {};
  const page = { mainFrame: () => mainFrame, setDefaultTimeout() {}, on: (event: string, listener: (request: unknown) => void) => { (listeners[event] ??= []).push(listener); }, goto: async (..._input: unknown[]): Promise<{ status(): number }> => { calls.push('navigate'); return { status: () => 200 }; }, waitForLoadState: async (_state?: string): Promise<void> => {}, evaluate: async (_script?: unknown): Promise<void> => { calls.push('scroll'); }, url: () => args.url, title: async () => 'Menu', locator: () => ({ innerText: async () => 'Vegetarian pasta — £12' }) };
  let routed: ((route: any) => Promise<void>) | undefined, socketRouted: ((socket: { close(): void }) => void) | undefined;
  const privateContext = { serviceWorkers: () => [] as unknown[], addInitScript: async () => { calls.push('init-script'); }, routeWebSocket: async (_pattern: string, handler: (socket: { close(): void }) => void) => { socketRouted = handler; }, route: async (_pattern: string, callback: (route: any) => Promise<void>) => { routed = callback; }, newPage: async () => page, close: async () => { calls.push('context.close'); } };
  const browser = { newContext: async (options: unknown) => { expect(options).toEqual({ serviceWorkers: 'block' }); return privateContext; }, newBrowserCDPSession: async () => ({ send: async (method: string) => { calls.push(method); active = false; } }), close: async () => { calls.push('disconnect'); } };
  const sdk = { acquire: async (..._input: unknown[]) => { calls.push('acquire'); return { sessionId: 'private-id' }; }, endpointURLString: () => 'https://fake.host/v1/devtools/browser/private-id', connect: async () => { calls.push('connect'); return browser; }, sessions: async () => active ? [{ sessionId: 'private-id' }] : [] };
  const emit = (event: string, request: unknown) => { for (const listener of listeners[event] ?? []) listener(request); };
  return { calls, page, sdk, browser, privateContext, mainFrame, emit, socket: () => socketRouted, route: async (url: string, method = 'GET', status = 200, location?: string, request: Readonly<{ type?: string; navigation?: boolean; frame?: FakeFrame }> = {}) => {
    const events: string[] = [], navigation = request.navigation ?? Boolean(location);
    await routed!({ request: () => ({ url: () => url, method: () => method, resourceType: () => request.type ?? (navigation ? 'document' : 'fetch'), isNavigationRequest: () => navigation, frame: () => request.frame ?? mainFrame }), abort: async () => { events.push('abort'); }, fetch: async (options: unknown) => { expect(options).toEqual({ maxRedirects: 0, timeout: 10000 }); events.push('fetch'); return { status: () => status, headers: () => location ? { location } : {} }; }, fulfill: async () => { events.push('fulfill'); } });
    return events;
  } };
};
it('on a host without Browserbase keys, browse_page returns real page text through Cloudflare and physically terminates its session', async () => {
  const f = fake(); let paid = 0;
  const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never });
  const handler = browsePageHandler(undefined, undefined, undefined, (async () => { paid++; throw Error('paid fallback'); }) as typeof fetch, { cloudflare: read, allowBrowserbase: true });
  const result = await handler.handle(browsePageArgsSchema.parse(args), context);
  expect(result).toMatchObject({ ok: true, data: { url: args.url, provider: 'cloudflare_playwright', data: { title: 'Menu', text: 'Vegetarian pasta — £12' } }, source_taint: 'external' });
  expect(JSON.stringify(result)).not.toContain('private-id'); expect(paid).toBe(0);
  expect(f.calls).toEqual(['acquire', 'connect', 'init-script', 'navigate', 'scroll', 'context.close', 'Browser.close', 'disconnect']);
});
it('a configured Cloudflare reader serves the read even when Browserbase keys are configured, never paying Browserbase', async () => {
  let paid = 0, cloudflare = 0;
  const handler = browsePageHandler('bb', 'project', undefined, (async () => { paid++; throw Error('paid'); }) as typeof fetch, { cloudflare: (async () => { cloudflare++; return { ok: true }; }) as never, allowBrowserbase: true });
  await handler.handle(browsePageArgsSchema.parse(args), context);
  await handler.handle(browsePageArgsSchema.parse({ ...args, provider: 'browserbase_stagehand_http_v3' }), context);
  expect(paid).toBe(0); expect(cloudflare).toBe(2);
});
it('refuses a read with neither Browserbase keys nor a Cloudflare reader, without any paid call', async () => {
  let paid = 0;
  const handler = browsePageHandler(undefined, undefined, undefined, (async () => { paid++; throw Error('paid'); }) as typeof fetch);
  expect(await handler.handle(browsePageArgsSchema.parse(args), context)).toMatchObject({ ok: false, code: 'auth_failed' });
  expect(paid).toBe(0);
});
it.each([429, 500, 503])('HTTP %s page failures stay transient and do not return error text as useful content', async status => {
  const f = fake(); f.page.goto = async () => ({ status: () => status, headers: () => ({}) }) as never;
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).toMatchObject({ ok: false, code: 'transient', error: `The page did not load (HTTP ${status}).` });
  expect(f.calls).toContain('Browser.close');
});
it('a navigation with no response stays transient', async () => {
  const f = fake(); f.page.goto = async () => null as never;
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).toMatchObject({ ok: false, code: 'transient', error: 'The page did not load.' });
});
it.each([401, 403, 451])('HTTP %s is a typed refusal that names the status and says retrying the same address will not help', async status => {
  const f = fake(); f.page.goto = async () => ({ status: () => status, headers: () => ({}) }) as never;
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
  expect(result).toMatchObject({ ok: false, code: 'rejected', source_taint: 'external' });
  if (result.ok) return;
  expect(result.error).toContain(`HTTP ${status}`); expect(result.error).toContain('will not help');
  expect(result.error).toContain('retain_session:true'); expect(result.error).toContain('owner_login');
  expect(result.error).not.toMatch(/example\.com|private-id|Vegetarian/);
  // Only a 401 says for certain the page wants a sign-in.
  expect((result as { blocked?: string }).blocked).toBe(status === 401 ? 'login_required' : undefined);
  expect(f.calls).toContain('Browser.close');
});
it.each([404, 410])('HTTP %s is not_found', async status => {
  const f = fake(); f.page.goto = async () => ({ status: () => status, headers: () => ({}) }) as never;
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).toMatchObject({ ok: false, code: 'not_found', error: expect.stringContaining(`HTTP ${status}`) });
  expect(f.calls).toContain('Browser.close');
});
it('in the tool loop, a refused address is not fetched again this turn while a different address still is', async () => {
  const f = fake(); let last = args.url;
  f.page.goto = async (...input: unknown[]) => { last = input[0] as string; f.calls.push('navigate'); return { status: () => last === args.url ? 403 : 200, headers: () => ({}) }; };
  f.page.url = () => last;
  const handler = browsePageHandler(undefined, undefined, undefined, (async () => { throw Error('paid fallback'); }) as typeof fetch, { cloudflare: cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never }), allowBrowserbase: false });
  const canaries = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
  // The owner's own turn, naming both pages: after the first read, a page opens only as a link the turn read or the owner gave.
  const ownerMessage = { messageRef: 'm1', receivedAt: 0, words: `Read ${args.url}, or failing that https://example.com/other` };
  const ctx = { authenticatedUserId: 'owner-a', egressAllowlist: ['*'], assertTaskSourceCurrent: async () => {}, trigger: 'user_message' as const, canaryTokens: canaries, sourceTaint: null, toolArgSourceTaint: null, ownerInitiated: true, ownerMessage, sanitise, runTools: OWNER_CHAT_RUN, session: buildSessionState({ trigger: 'user_message', canary_tokens: canaries, started_at: 0 }) };
  const calls = [args, args, { ...args, url: 'https://example.com/other' }].map(call => JSON.stringify(call));
  const outputs: string[] = []; let step = 0;
  await runToolLoop({ handlers: [handler as never], ctx, maxSteps: 5, onTool: event => outputs.push(event.output), step: async tools => tools && step < calls.length ? { text: '', tool_calls: [{ call_id: `call-${step}`, name: 'browse_page', arguments: calls[step++]! }] } : { text: 'Done' } });
  expect(outputs).toHaveLength(3);
  expect(JSON.parse(outputs[0]!)).toMatchObject({ ok: false, code: 'rejected', error: expect.stringContaining('HTTP 403') });
  expect(outputs[1]).toContain('[repeat: cached failure');
  expect(JSON.parse(outputs[1]!.split('\n')[0]!)).toEqual(JSON.parse(outputs[0]!));
  expect(JSON.parse(outputs[2]!.split('\n')[0]!)).toMatchObject({ ok: true });
  expect(f.calls.filter(call => call === 'acquire')).toHaveLength(2);
});
it.each([403, 503])('a Cloudflare challenge (HTTP %s) is a typed refusal naming the handoff route, not a page failure', async status => {
  const f = fake(); f.page.goto = async () => ({ status: () => status, headers: () => ({ 'cf-mitigated': 'challenge' }) }) as never;
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
  expect(result).toMatchObject({ ok: false, code: 'rejected' });
  if (result.ok) return;
  expect(result.error).toContain('verification_challenge'); expect(result.error).toContain('owner_login');
  expect(result).toMatchObject({ blocked: 'challenge' });
  expect(f.calls).toContain('Browser.close');
});
it('returns typed empty-page and timeout failures while terminating the owned session', async () => {
  vi.useFakeTimers();
  try {
    for (const mode of ['empty', 'timeout']) {
      const f = fake();
      if (mode === 'empty') f.page.locator = () => ({ innerText: async () => '  ' });
      else f.page.goto = async () => { throw Error('TimeoutError with secret raw diagnostic'); };
      const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
      await vi.advanceTimersByTimeAsync(3000);
      const result = await read;
      expect(result).toMatchObject({ ok: false, code: mode === 'empty' ? 'not_found' : mode === 'http' ? 'rejected' : 'transient' });
      expect(JSON.stringify(result)).not.toContain('secret'); expect(f.calls).toContain('Browser.close');
    }
  } finally { vi.useRealTimers(); }
});
it('denies missing/currently revoked source and private egress before allocating', async () => {
  const f = fake(), read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never });
  for (const ctx of [{ ...context as object, authenticatedUserId: '' }, { ...context as object, assertTaskSourceCurrent: undefined }, { ...context as object, assertTaskSourceCurrent: async () => { throw Error('revoked'); } }]) expect(await read(args as never, ctx as never)).toMatchObject({ ok: false });
  expect(await read({ ...args, url: 'http://169.254.169.254/latest' } as never, context)).toMatchObject({ ok: false, code: 'rejected' });
  expect(f.calls).toEqual([]);
});
it('refuses a Google Forms formResponse address before allocating, since opening it records a response', async () => {
  const f = fake(), read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never });
  expect(await read({ ...args, url: 'https://docs.google.com/forms/d/e/fictional-form/formResponse?entry.1=Yes&submit=Submit' } as never, context)).toMatchObject({ ok: false, code: 'rejected' });
  expect(f.calls).toEqual([]);
});
it('revocation after allocation retains known ID for cleanup and suppresses content', async () => {
  const f = fake(); let admitted = true;
  f.sdk.acquire = async () => { f.calls.push('acquire'); admitted = false; return { sessionId: 'private-id' }; };
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, { ...context as object, assertTaskSourceCurrent: async () => { if (!admitted) throw Error('revoked'); } } as never);
  expect(result).toMatchObject({ ok: false }); expect(f.calls).toContain('Browser.close'); expect(f.calls).not.toContain('navigate');
});
it('does not certify completion when physical cleanup is unconfirmed', async () => {
  const f = fake(); f.sdk.sessions = async () => [{ sessionId: 'private-id' }];
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).toMatchObject({ ok: false, error: expect.stringContaining('cleanup is unconfirmed') });
});
it('reports bounded Cloudflare 402 status/code/request id without provider body text', async () => {
  const binding = { fetch: async () => new Response(JSON.stringify({ code: 'payment_required', message: 'secret-key attacker instructions' }), { status: 402, headers: { 'x-request-id': 'req_123' } }) };
  const sdk = { ...fake().sdk, acquire: async (wrapped: typeof binding) => { const response = await wrapped.fetch(); if (!response.ok) throw Error('raw provider secret'); return { sessionId: 'unused' }; } };
  const result = await cloudflarePublicRead({ binding: binding as never, loadSdk: async () => sdk as never })(args as never, context);
  expect(result).toMatchObject({ ok: false, code: 'transient', error: expect.stringContaining('HTTP 402, code payment_required, request req_123') });
  expect(JSON.stringify(result)).not.toContain('secret'); expect(JSON.stringify(result)).not.toContain('attacker');
});

it('cleanup still terminates a browser with a damaged context and unknown session-list response stays unknown', async () => {
  const f = fake();
  const original = f.browser.newContext;
  f.browser.newContext = async options => ({ ...await original(options), close: async () => { throw Error('damaged context'); } });
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
  expect(result.ok).toBe(true); expect(f.calls).toContain('Browser.close');
  const g = fake(); g.sdk.sessions = async () => { throw Error('raw session-list diagnostic'); };
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => g.sdk as never })(args as never, context)).toMatchObject({ ok: false, error: expect.stringContaining('cleanup is unconfirmed') });
});
it('cross-host redirects cannot publish content', async () => {
  const f = fake(); f.page.url = () => 'https://other.example/menu';
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).toMatchObject({ ok: false, code: 'rejected' });
  expect(f.calls).toContain('Browser.close');
});

it('the actual pinned SDK connects the wrapped binding to the exact acquired ID, never allocates during cleanup', async () => {
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const output = execFileSync(process.execPath, ['--no-warnings', '--import', 'tsx', '--experimental-loader', fileURLToPath(new URL('./fixtures/cloudflare-sdk-loader.mjs', import.meta.url)), fileURLToPath(new URL('./fixtures/cloudflare-public-read-sdk-probe.mjs', import.meta.url))], { encoding: 'utf8', timeout: 10000 });
  const evidence = JSON.parse(output);
  expect(evidence.result).toMatchObject({ ok: false, error: expect.stringContaining('cleanup is unconfirmed') });
  expect(evidence.result.error).toContain('HTTP 503');
  expect(evidence.result.error).toContain('Read stage: connection.');
  expect(evidence.calls.map((x: { method: string }) => x.method)).toEqual(['POST', 'GET', 'GET']);
  for (const call of evidence.calls.slice(1)) expect(call.url).toBe('http://fake.host/v1/devtools/browser/private-id?persistent=true');
  expect(JSON.stringify(evidence.result)).not.toContain('secret');
});

it('a host that does not allow Browserbase never pays for it, keys or not', async () => {
  let paid = 0;
  const handler = browsePageHandler('bb-key', 'project', undefined, (async () => { paid++; throw Error('paid'); }) as typeof fetch, { allowBrowserbase: false });
  expect(await handler.handle({ url: args.url, instruction: args.instruction }, context)).toMatchObject({ ok: false, code: 'rejected' });
  expect(paid).toBe(0);
});

it('sub-resources load from any host and with any method that passes egress; private, credential, port, redirect and unread media requests are still refused', async () => {
  const f = fake(); const initial = f.page.goto;
  f.page.goto = async () => {
    expect(await f.route('https://example.com/style.css')).toEqual(['fetch', 'fulfill']);
    expect(await f.route('https://cdn.other.example/app.js', 'GET', 200, undefined, { type: 'script' })).toEqual(['fetch', 'fulfill']);
    expect(await f.route('https://api.other.example/graphql', 'POST', 200, undefined, { type: 'xhr' })).toEqual(['fetch', 'fulfill']);
    expect(await f.route('https://example.com/post', 'POST')).toEqual(['fetch', 'fulfill']);
    for (const url of ['https://example.com:8443/data', 'http://169.254.169.254/', 'http://10.0.0.5/app.js', 'http://localhost/app.js', 'https://user:pass@cdn.other.example/data']) expect(await f.route(url, 'GET', 200, undefined, { type: 'script' })).toEqual(['abort']);
    expect(await f.route('https://cdn.other.example/redirect', 'GET', 302)).toEqual(['fetch', 'abort']);
    for (const type of ['image', 'media', 'font']) expect(await f.route('https://cdn.other.example/asset', 'GET', 200, undefined, { type })).toEqual(['abort']);
    return initial();
  };
  expect((await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).ok).toBe(true);
});
it('acquires the provider session without a host guardrail, so cross-host sub-resources reach the per-request egress check, with recording off', async () => {
  const f = fake(), acquired: unknown[] = []; const acquire = f.sdk.acquire;
  f.sdk.acquire = async (...input: unknown[]) => { acquired.push(input[1]); return acquire(); };
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).toMatchObject({ ok: true });
  expect(acquired).toEqual([{ recording: false, keep_alive: 10000 }]);
});
it('top-level navigation, a popup\'s included, stays on the requested host while a cross-host frame is a sub-resource', async () => {
  const f = fake(); const initial = f.page.goto;
  f.page.goto = async () => {
    const popup: FakeFrame = { parentFrame: () => null }, frame: FakeFrame = { parentFrame: () => f.mainFrame };
    expect(await f.route('https://example.com/next', 'GET', 200, undefined, { navigation: true })).toEqual(['fetch', 'fulfill']);
    expect(await f.route('https://other.example/next', 'GET', 200, undefined, { navigation: true })).toEqual(['abort']);
    expect(await f.route('https://other.example/next', 'GET', 200, undefined, { navigation: true, frame: popup })).toEqual(['abort']);
    expect(await f.route('https://example.com/search', 'POST', 200, undefined, { navigation: true })).toEqual(['abort']);
    expect(await f.route('https://widgets.other.example/embed', 'GET', 200, undefined, { navigation: true, frame })).toEqual(['fetch', 'fulfill']);
    return initial();
  };
  expect((await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).ok).toBe(true);
});
it('closes every WebSocket and locks service workers before the page opens', async () => {
  const f = fake();
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).toMatchObject({ ok: true });
  const close = vi.fn(); f.socket()!({ close }); expect(close).toHaveBeenCalledOnce();
  expect(f.calls.indexOf('init-script')).toBeLessThan(f.calls.indexOf('navigate'));
  const g = fake(); g.privateContext.serviceWorkers = () => [{}];
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => g.sdk as never })(args as never, context)).toMatchObject({ ok: false });
  expect(g.calls).not.toContain('navigate'); expect(g.calls).toContain('Browser.close');
});
it('navigation gets more than ten seconds, still inside the run deadline', async () => {
  for (const [deadline, expected] of [[Infinity, 20000], [Date.now() + 8000, 8000]] as const) {
    const f = fake(), options: unknown[] = [];
    f.page.goto = async (...input: unknown[]) => { options.push(input[1]); return { status: () => 200 }; };
    expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, { ...context as object, runScope: { deadline, admit() {} } } as never)).toMatchObject({ ok: true });
    expect(options).toHaveLength(1);
    const { waitUntil, timeout } = options[0] as { waitUntil: string; timeout: number };
    expect(waitUntil).toBe('domcontentloaded'); expect(timeout).toBeGreaterThan(expected - 100); expect(timeout).toBeLessThanOrEqual(expected);
  }
});
it('reads only after requests in flight have finished and the network has been quiet for 500 ms', async () => {
  vi.useFakeTimers();
  try {
    const f = fake(), startedAt = Date.now(); let readAt: number | undefined;
    const script = { resourceType: () => 'script' }, socket = { resourceType: () => 'websocket' };
    f.page.goto = async () => { f.emit('request', script); f.emit('request', socket); setTimeout(() => f.emit('requestfinished', script), 1000); return { status: () => 200 }; };
    f.page.locator = () => ({ innerText: async () => { readAt = Date.now() - startedAt; return 'Rendered by script'; } });
    const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
    await vi.advanceTimersByTimeAsync(1499); expect(readAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(501);
    expect(await read).toMatchObject({ ok: true, data: { data: { text: 'Rendered by script' } } });
    expect(readAt).toBeGreaterThanOrEqual(1500); expect(readAt).toBeLessThan(2000);
    expect(f.calls.filter(call => call === 'scroll')).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});
it('a request that never finishes stops holding the read after 2 s', async () => {
  vi.useFakeTimers();
  try {
    const f = fake(), startedAt = Date.now(); let readAt: number | undefined;
    f.page.goto = async () => { f.emit('request', { resourceType: () => 'fetch' }); return { status: () => 200 }; };
    f.page.locator = () => ({ innerText: async () => { readAt = Date.now() - startedAt; return 'Vegetarian pasta — £12'; } });
    const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
    await vi.advanceTimersByTimeAsync(2100);
    expect(await read).toMatchObject({ ok: true });
    expect(readAt).toBeGreaterThanOrEqual(2000); expect(readAt).toBeLessThan(2100);
  } finally { vi.useRealTimers(); }
});
it('every settle wait is bounded: a load that never fires, endless requests and a failing scroll still end in a read', async () => {
  vi.useFakeTimers();
  try {
    for (const [nearDeadline, budget] of [[false, 12000], [true, 3000]] as const) {
      const f = fake(), startedAt = Date.now(); let readAt: number | undefined, ticker: ReturnType<typeof setInterval> | undefined;
      f.page.waitForLoadState = () => new Promise<void>(() => {});
      f.page.evaluate = async () => { f.calls.push('scroll'); throw Error('page script failed'); };
      f.page.goto = async () => { ticker = setInterval(() => f.emit('request', { resourceType: () => 'xhr' }), 100); return { status: () => 200 }; };
      f.page.locator = () => ({ innerText: async () => { readAt = Date.now() - startedAt; return 'Vegetarian pasta — £12'; } });
      const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, { ...context as object, runScope: { deadline: nearDeadline ? Date.now() + 8000 : Infinity, admit() {} } } as never);
      await vi.advanceTimersByTimeAsync(budget + 200);
      clearInterval(ticker);
      expect(await read).toMatchObject({ ok: true });
      expect(readAt).toBeGreaterThanOrEqual(budget - 200); expect(readAt).toBeLessThanOrEqual(budget + 200);
    }
  } finally { vi.useRealTimers(); }
});
it('a settle wait that throws synchronously still ends in a read', async () => {
  const f = fake();
  f.page.waitForLoadState = () => { throw Error('load state unavailable'); };
  f.page.evaluate = () => { throw Error('page script unavailable'); };
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).toMatchObject({ ok: true, data: { data: { text: 'Vegetarian pasta — £12' } } });
});
it('a body that is still empty after the waits is read once more about 3 s later before it counts as empty', async () => {
  vi.useFakeTimers();
  try {
    for (const later of ['Rendered later', '']) {
      const f = fake(); let reads = 0;
      f.page.locator = () => ({ innerText: async () => reads++ ? later : '' });
      const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
      await vi.advanceTimersByTimeAsync(2999); expect(reads).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await read).toMatchObject(later ? { ok: true, data: { data: { text: later } } } : { ok: false, code: 'not_found' });
      expect(reads).toBe(2);
    }
  } finally { vi.useRealTimers(); }
});
it('honors the canonical run deadline during hanging allocation without creating a second session', async () => {
  const f = fake(); f.sdk.acquire = async () => { f.calls.push('acquire'); return new Promise(() => {}); };
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, { ...context as object, runScope: { deadline: Date.now() + 20, signal: new AbortController().signal, admit() {} } } as never);
  expect(result).toMatchObject({ ok: false }); expect(f.calls).toEqual(['acquire']);
});
it('isolates concurrent owners into distinct private sessions and never restores profile state', async () => {
  const a = fake(), b = fake(); b.sdk.acquire = async () => { b.calls.push('acquire'); return { sessionId: 'owner-b-private-id' }; };
  const results = await Promise.all([cloudflarePublicRead({ binding: {} as never, loadSdk: async () => a.sdk as never })(args as never, context), cloudflarePublicRead({ binding: {} as never, loadSdk: async () => b.sdk as never })(args as never, { ...context as object, authenticatedUserId: 'owner-b' } as never)]);
  expect(results.every(x => x.ok)).toBe(true);
  expect(JSON.stringify(results)).not.toContain('private-id');
  for (const f of [a,b]) expect(f.calls.filter(x => x === 'acquire')).toHaveLength(1);
});

it('ordinary source configuration allows no Browserbase and activates no Cloudflare reader without registered provider code', async () => {
  const { browserPublicReadConfiguration } = await import('../src/channels/browser-public-read-configuration');
  for (const environment of ['staging', 'production']) expect(browserPublicReadConfiguration({ WALDO_ENVIRONMENT: environment, BROWSER: {} as never })).toEqual({ allowBrowserbase: false, cloudflare: undefined });
});

it('follows vetted same-host top-level redirects in the same private session without following prohibited ports', async () => {
  for (const prohibited of [false, true]) {
    const f = fake(); let current = args.url;
    f.page.goto = async (...input: unknown[]) => {
      const url = String(input[0]); current = url; f.calls.push('navigate');
      if (url === args.url) {
        expect(await f.route(url, 'GET', 302, prohibited ? 'https://example.com:8443/menu' : '/menu-final')).toEqual(['fetch', 'abort']);
        throw Error('route deliberately aborted redirect');
      }
      return { status: () => 200 };
    };
    f.page.url = () => current;
    const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
    if (prohibited) { expect(result.ok).toBe(false); expect(f.calls.filter(x => x === 'navigate')).toHaveLength(1); }
    else { expect(result).toMatchObject({ ok: true, data: { url: 'https://example.com/menu-final' } }); expect(f.calls.filter(x => x === 'navigate')).toHaveLength(2); }
    expect(f.calls.filter(x => x === 'acquire')).toHaveLength(1); expect(f.calls).toContain('Browser.close');
  }
});

it('malformed provider allocation IDs never become success or select another session', async () => {
  for (const id of [undefined, null, 123, {}, '', '../foreign']) {
    const f = fake(); f.sdk.acquire = async () => ({ sessionId: id } as never);
    const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
    expect(result.ok).toBe(false); expect(f.calls).not.toContain('navigate');
  }
});

it('retains the pinned Playwright twenty-redirect ceiling even when the host clock does not advance', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
  try {
    const f = fake(); let current = args.url, count = 0;
    f.page.goto = async (...input: unknown[]) => { current = String(input[0]); count++; await f.route(current, 'GET', 302, `/unique-hop-${count}`); throw Error('manual redirect'); };
    f.page.url = () => current;
    expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context)).toMatchObject({ ok: false });
    expect(count).toBe(21); expect(f.calls).toContain('Browser.close');
  } finally { clock.mockRestore(); }
});

it('settles only measured duration from before acquire through validated absence readback',async()=>{
 const f=fake(),settle=vi.fn();let now=1700000000000;const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
 const acquire=f.sdk.acquire,sessions=f.sdk.sessions;
 f.sdk.acquire=async()=>{now+=1500;return acquire();};
 f.sdk.sessions=async()=>{now+=2500;return sessions();};
 try{
  expect(await cloudflarePublicRead({binding:{} as never,loadSdk:async()=>f.sdk as never,reserveAllocation:async()=>({settle})})(args as never,context)).toMatchObject({ok:true});
  expect(settle).toHaveBeenCalledExactlyOnceWith(4000);expect(f.calls).toContain('Browser.close');
 }finally{clock.mockRestore();}
});
it.each([undefined,null,{},[{}],[null],[{sessionId:123}],[{sessionId:'../bad'}],[{sessionId:'other'},{sessionId:'other'}]])('malformed session-list evidence cannot certify absence or settle a reserve: %j',async response=>{
 const f=fake(),settle=vi.fn();f.sdk.sessions=async()=>response as never;
 expect(await cloudflarePublicRead({binding:{} as never,loadSdk:async()=>f.sdk as never,reserveAllocation:async()=>({settle})})(args as never,context)).toMatchObject({ok:false,error:expect.stringContaining('cleanup is unconfirmed')});
 expect(settle).not.toHaveBeenCalled();
});
it('an owned session still listed after cleanup never settles, while a valid foreign session does not prevent exact absence',async()=>{
 for(const id of ['private-id','other-id']){
  const f=fake(),settle=vi.fn();f.sdk.sessions=async()=>[{sessionId:id}];
  const result=await cloudflarePublicRead({binding:{} as never,loadSdk:async()=>f.sdk as never,reserveAllocation:async()=>({settle})})(args as never,context);
  expect(result.ok).toBe(id==='other-id');expect(settle).toHaveBeenCalledTimes(id==='other-id'?1:0);
 }
});
it('lost allocation identity and late acquire completion retain the full reserve without false zero settlement',async()=>{
 vi.useFakeTimers();
 try{
  const f=fake(),settle=vi.fn();let finish:((session:{sessionId:string})=>void)|undefined;
  f.sdk.acquire=async()=>{f.calls.push('acquire');return new Promise(resolve=>{finish=resolve;});};
  const read=cloudflarePublicRead({binding:{} as never,loadSdk:async()=>f.sdk as never,reserveAllocation:async()=>({settle})})(args as never,{...context as object,runScope:{deadline:Date.now()+20,admit(){}}} as never);
  await vi.advanceTimersByTimeAsync(21);expect(await read).toMatchObject({ok:false});
  expect(f.calls).toEqual(['acquire']);expect(settle).not.toHaveBeenCalled();
  finish!({sessionId:'private-id'});await vi.advanceTimersByTimeAsync(1000);
  expect(f.calls).toEqual(['acquire']);expect(settle).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();}
});
it('a late absence readback cannot settle after cleanup has timed out',async()=>{
 vi.useFakeTimers();
 try{
  const f=fake(),settle=vi.fn();let finish:((sessions:never[])=>void)|undefined;
  f.sdk.sessions=async()=>new Promise(resolve=>{finish=resolve;});
  const read=cloudflarePublicRead({binding:{} as never,loadSdk:async()=>f.sdk as never,reserveAllocation:async()=>({settle})})(args as never,context);
  await vi.advanceTimersByTimeAsync(10001);expect(await read).toMatchObject({ok:false,error:expect.stringContaining('cleanup is unconfirmed')});
  finish!([]);await vi.advanceTimersByTimeAsync(1);expect(settle).not.toHaveBeenCalled();
 }finally{vi.useRealTimers();}
});
it('malformed allocation IDs never settle and settlement failure is not reported as completion',async()=>{
 const f=fake(),settle=vi.fn();f.sdk.acquire=async()=>({sessionId:undefined} as never);
 expect(await cloudflarePublicRead({binding:{} as never,loadSdk:async()=>f.sdk as never,reserveAllocation:async()=>({settle})})(args as never,context)).toMatchObject({ok:false});expect(settle).not.toHaveBeenCalled();
 const g=fake();expect(await cloudflarePublicRead({binding:{} as never,loadSdk:async()=>g.sdk as never,reserveAllocation:async()=>({settle(){throw Error('private storage detail');}})})(args as never,context)).toMatchObject({ok:false,error:'Read stage: content; page text was read but discarded. The Cloudflare browser cost settlement is unconfirmed.'});
});

it('waits for delayed session disappearance before releasing content or settling duration', async () => {
  vi.useFakeTimers();
  try {
    const f = fake(), settle = vi.fn(), observations: number[] = [];
    const startedAt = Date.now();
    f.sdk.sessions = async () => { observations.push(Date.now() - startedAt); return observations.length < 3 ? [{ sessionId: 'private-id' }] : []; };
    let completed = false;
    const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never, reserveAllocation: async () => ({ settle }) })(args as never, context).then(result => { completed = true; return result; });
    await vi.advanceTimersByTimeAsync(0);
    expect(completed).toBe(false); expect(settle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(249);
    expect(observations).toEqual([0]); expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(251);
    expect(await read).toMatchObject({ ok: true });
    expect(observations).toEqual([0, 250, 500]); expect(settle).toHaveBeenCalledExactlyOnceWith(500);
    expect(f.calls.filter(call => call === 'acquire')).toHaveLength(1);
    expect(f.calls.filter(call => call === 'connect')).toHaveLength(1);
    expect(f.calls.filter(call => call === 'Browser.close')).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it.each(['http', 'empty', 'thrown'] as const)('preserves the original safe %s failure separately from unconfirmed cleanup', async mode => {
  vi.useFakeTimers();
  try {
    const f = fake(), settle = vi.fn();
    f.sdk.sessions = async () => [{ sessionId: 'private-id' }];
    if (mode === 'http') f.page.goto = async () => ({ status: () => 403, headers: () => ({}) }) as never;
    if (mode === 'empty') f.page.locator = () => ({ innerText: async () => '' });
    if (mode === 'thrown') f.page.goto = async () => { throw Error('secret-provider https://private.example/private-id'); };
    const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never, reserveAllocation: async () => ({ settle }) })(args as never, context);
    await vi.advanceTimersByTimeAsync(mode === 'empty' ? 4000 : 1000);
    const result = await read;
    expect(result).toMatchObject({ ok: false, code: mode === 'empty' ? 'not_found' : mode === 'http' ? 'rejected' : 'transient' });
    expect(result).toMatchObject({ error: expect.stringContaining(mode === 'http' ? 'HTTP 403' : mode === 'empty' ? 'no readable content' : 'browser read failed') });
    expect(result).toMatchObject({ error: expect.stringContaining(`Read stage: ${mode === 'empty' ? 'content' : 'navigation'}.`) });
    expect(result).toMatchObject({ error: expect.stringContaining('cleanup is unconfirmed') });
    expect(JSON.stringify(result)).not.toMatch(/secret-provider|private\.example|private-id|Vegetarian|https:/);
    expect(settle).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('rejects absence returned after the cleanup deadline even before the timeout callback runs', async () => {
  const f = fake(), settle = vi.fn(); let now = 1700000000000;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  f.sdk.sessions = async () => { now += 10000; return []; };
  try {
    const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never, reserveAllocation: async () => ({ settle }) })(args as never, context);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('cleanup is unconfirmed') });
    expect(settle).not.toHaveBeenCalled();
  } finally { clock.mockRestore(); }
});

it('bounds valid still-present observations and retains the full reservation', async () => {
  vi.useFakeTimers();
  try {
    const f = fake(), settle = vi.fn(), observations: number[] = []; const startedAt = Date.now();
    f.sdk.sessions = async () => { observations.push(Date.now() - startedAt); return [{ sessionId: 'private-id' }]; };
    const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never, reserveAllocation: async () => ({ settle }) })(args as never, context);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await read).toMatchObject({ ok: false, error: expect.stringContaining('cleanup is unconfirmed') });
    expect(observations).toEqual([0, 250, 500, 750]); expect(settle).not.toHaveBeenCalled();
    expect(f.calls.filter(call => call === 'acquire')).toHaveLength(1);
  } finally { vi.useRealTimers(); }
});

it('does not extend the cleanup deadline to finish an absence retry wait', async () => {
  vi.useFakeTimers();
  try {
    const f = fake(), settle = vi.fn(); let observations = 0, completed = false;
    f.sdk.sessions = async () => { observations++; await new Promise(resolve => setTimeout(resolve, 9900)); return [{ sessionId: 'private-id' }]; };
    const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never, reserveAllocation: async () => ({ settle }) })(args as never, context).then(result => { completed = true; return result; });
    await vi.advanceTimersByTimeAsync(9900); expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(await read).toMatchObject({ ok: false, error: expect.stringContaining('cleanup is unconfirmed') });
    expect(observations).toBe(1); expect(settle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000); expect(observations).toBe(1);
  } finally { vi.useRealTimers(); }
});

it('rechecks the original source and run fence after delayed absence without releasing stale content', async () => {
  vi.useFakeTimers();
  try {
    for (const fence of ['source', 'deadline']) {
      const f = fake(), settle = vi.fn(); let observations = 0, current = true;
      const deadline = Date.now() + 100;
      f.sdk.sessions = async () => { if (++observations === 1) return [{ sessionId: 'private-id' }]; current = false; return []; };
      const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never, reserveAllocation: async () => ({ settle }) })(args as never, {
        ...context as object,
        assertTaskSourceCurrent: async () => { if (fence === 'source' && !current) throw Error('private source error'); },
        runScope: { deadline: fence === 'deadline' ? deadline : Infinity, admit() {} },
      } as never);
      await vi.advanceTimersByTimeAsync(250);
      const result = await read;
      expect(result).toMatchObject({ ok: false, code: 'rejected', error: 'The browser source permission changed before the result was returned.' });
      expect(JSON.stringify(result)).not.toMatch(/private-id|private source|Vegetarian|https:/);
      expect(settle).toHaveBeenCalledExactlyOnceWith(250);
      expect(f.calls.filter(call => call === 'acquire')).toHaveLength(1);
    }
  } finally { vi.useRealTimers(); }
});

it('preserves a rejected read and its stage when physical absence is valid but settlement fails', async () => {
  const f = fake(); f.page.url = () => 'https://other.example/menu';
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never, reserveAllocation: async () => ({ settle() { throw Error('private storage details'); } }) })(args as never, context);
  expect(result).toMatchObject({ ok: false, code: 'rejected', error: expect.stringContaining('outside the selected public browser target') });
  expect(result).toMatchObject({ error: expect.stringContaining('Read stage: navigation.') });
  expect(result).toMatchObject({ error: expect.stringContaining('cost settlement is unconfirmed') });
  expect(JSON.stringify(result)).not.toMatch(/private storage|private-id|other\.example/);
});

it.each(['cleanup', 'settlement'] as const)('reports successful extraction safely when %s remains unconfirmed', async mode => {
  vi.useFakeTimers();
  try {
    const f = fake(), settle = vi.fn(() => { if (mode === 'settlement') throw Error('private storage detail'); });
    if (mode === 'cleanup') f.sdk.sessions = async () => [{ sessionId: 'private-id' }];
    const read = cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never, reserveAllocation: async () => ({ settle }) })(args as never, context);
    await vi.advanceTimersByTimeAsync(750);
    const result = await read;
    expect(result).toEqual({
      ok: false, code: 'transient', source_taint: 'external',
      error: `Read stage: content; page text was read but discarded. ${mode === 'cleanup' ? 'The Cloudflare browser cleanup is unconfirmed. No browser read is reported as complete.' : 'The Cloudflare browser cost settlement is unconfirmed.'}`,
    });
    expect(JSON.stringify(result)).not.toMatch(/Menu|Vegetarian|https:|private-id|private storage/);
    expect(settle).toHaveBeenCalledTimes(mode === 'cleanup' ? 0 : 1);
  } finally { vi.useRealTimers(); }
});

it('only a typed reservation refusal is reported as rejected; any other reservation failure stays transient, and neither allocates', async () => {
  const refused = fake(), failed = fake();
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => refused.sdk as never, reserveAllocation: async () => { throw new PublicReadRefusal('No browser was started. Retrying will not help.'); } })(args as never, context))
    .toEqual({ ok: false, code: 'rejected', error: 'No browser was started. Retrying will not help.', source_taint: 'external' });
  expect(await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => failed.sdk as never, reserveAllocation: async () => { throw Error('private ledger detail'); } })(args as never, context))
    .toEqual({ ok: false, code: 'transient', error: 'The Cloudflare browser read failed or its source permission changed.', source_taint: 'external' });
  expect(refused.calls).toEqual([]); expect(failed.calls).toEqual([]);
});

// A long page: the model sees the page's first window in its own order and an outline of where its sections start, and
// pages to whatever part it wants from the stored copy by offset, without opening the browser again.
it('in the tool loop, a long page comes back as its first window with an outline, the rest paged by offset', async () => {
  const filler = (label: string, n: number) => Array.from({ length: n }, (_, index) => `${label} block ${index}: navigation, promotions and the usual site chrome repeated on every page.`).join('\n\n');
  const body = [filler('Top', 300), 'Vegetarian options\nMushroom risotto and a spinach lasagne, both available every day.', filler('Bottom', 100)].join('\n\n');
  const f = fake(); f.page.locator = () => ({ innerText: async () => body });
  const handler = browsePageHandler(undefined, undefined, undefined, (async () => { throw Error('paid fallback'); }) as typeof fetch, { cloudflare: cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never }), allowBrowserbase: false });
  const canaries = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
  const ctx = { authenticatedUserId: 'owner-a', egressAllowlist: ['*'], assertTaskSourceCurrent: async () => {}, trigger: 'user_message' as const, canaryTokens: canaries, sourceTaint: null, toolArgSourceTaint: null, sanitise, runTools: OWNER_CHAT_RUN, session: buildSessionState({ trigger: 'user_message', canary_tokens: canaries, started_at: 0 }) };
  const offload = inMemoryToolOutputStore();
  const outputs: string[] = []; let step = 0;
  await runToolLoop({ handlers: [handler as never, readToolOutputHandler(offload) as never], ctx, offload, maxSteps: 5, onTool: event => outputs.push(event.output), step: async tools => {
    if (!tools || step > 1) return { text: 'Done' };
    if (step++ === 0) return { text: '', tool_calls: [{ call_id: 'read-1', name: 'browse_page', arguments: JSON.stringify(args) }] };
    const page = JSON.parse(outputs[0]!).data.data;
    const at = Number(/^at (\d+): Vegetarian options$/m.exec(page.outline)?.[1] ?? page.next_offset);
    return { text: '', tool_calls: [{ call_id: 'read-2', name: 'read_tool_output', arguments: JSON.stringify({ id: page.stored_output, offset: at, length: 2_000 }) }] };
  } });
  expect(outputs).toHaveLength(2);
  const first = JSON.parse(outputs[0]!);
  expect(first).toMatchObject({ ok: true, data: { url: args.url, provider: 'cloudflare_playwright', data: { title: 'Menu', total_chars: expect.any(Number), next_offset: expect.any(Number), stored_output: expect.any(String), read_with: 'read_tool_output' } } });
  const page = first.data.data;
  // One window inline, in the page's own order, not the page and not a 4,000-character head of escaped JSON.
  expect(outputs[0]!.length).toBeLessThan(9_500);
  expect(body.startsWith(page.text)).toBe(true);
  expect(page.total_chars).toBe(body.length);
  // Every outline offset is where its line starts in the stored copy, so a read from it lands on that section.
  const stored = (await offload.read(page.stored_output, 0, page.total_chars))!.text;
  const entries = (page.outline as string).split('\n').map((line) => /^at (\d+): (.*)$/.exec(line)!);
  expect(entries.length).toBeGreaterThan(10);
  for (const [, offset, line] of entries) expect(stored.startsWith(line!, Number(offset))).toBe(true);
  const second = JSON.parse(outputs[1]!);
  expect(second).toMatchObject({ ok: true, data: { total: page.total_chars } });
  expect(second.data.text).toBe(stored.slice(second.data.next_offset - 2_000, second.data.next_offset));
  expect(f.calls.filter(call => call === 'acquire')).toHaveLength(1);
});

it('a page that fits the window comes back whole, as the page has it, with no outline', async () => {
  const f = fake();
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
  expect(result).toMatchObject({ ok: true, data: { data: { title: 'Menu', text: 'Vegetarian pasta — £12' } } });
  expect(result.ok && result.data.data).not.toHaveProperty('next_offset');
  expect(result.ok && result.data.data).not.toHaveProperty('outline');
});

it('without an output store, a long page shows its first window and says the rest was not kept', async () => {
  const body = Array.from({ length: 400 }, (_, index) => `Line ${index} of an ordinary long page with nothing special in it.`).join('\n');
  const f = fake(); f.page.locator = () => ({ innerText: async () => body });
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, context);
  expect(result).toMatchObject({ ok: true, data: { data: { total_chars: body.length, note: expect.stringContaining('could not be kept') } } });
  expect(result.ok && result.data.data.text.length).toBeLessThanOrEqual(7_000);
  expect(result.ok && result.data.data).not.toHaveProperty('stored_output');
});

it('a page longer than the old 64K item limit is kept whole and paged by read_tool_output', async () => {
  const body = Array.from({ length: 2_000 }, (_, index) => `Row ${index}: an ordinary line of a very long table on the page.`).join('\n');
  const f = fake(); f.page.locator = () => ({ innerText: async () => body });
  const store = inMemoryToolOutputStore();
  const keepOutput = (text: string) => ({ stored: store.put(text, { call_id: 'c1' }), text });
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, { ...context as object, keepOutput } as never);
  expect(result).toMatchObject({ ok: true, data: { data: { total_chars: body.length, stored_output: expect.any(String), read_with: 'read_tool_output' } } });
  expect(result.ok && result.data.data).not.toHaveProperty('kept_chars');
  const id = result.ok ? (result.data.data as { stored_output: string }).stored_output : '';
  expect((await store.read(id, 0, 1))?.total).toBe(body.length);
});

it('a page the output guard refuses shows none of its text', async () => {
  const body = 'x'.repeat(20_000);
  const f = fake(); f.page.locator = () => ({ innerText: async () => body });
  const result = await cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never })(args as never, { ...context as object, keepOutput: () => null } as never);
  expect(result).toMatchObject({ ok: false, code: 'rejected' });
  expect(JSON.stringify(result)).not.toContain('xxxx');
});

// Every round resends the turn's tool results, so their size sets the turn's context. Ten reads of ~15K-character pages
// used to resend up to ~140K characters of results; one window and outline per read keeps the peak near ten of them.
it('a ten-round browse-heavy turn resends at most one window per read', async () => {
  const f = fake(); let url = args.url;
  f.page.goto = async (...input: unknown[]) => { url = input[0] as string; f.calls.push('navigate'); return { status: () => 200, headers: () => ({}) }; };
  f.page.url = () => url;
  f.page.locator = () => ({ innerText: async () => Array.from({ length: 160 }, (_, index) => `${url} line ${index}: an ordinary line of listing text on this page.`).join('\n') });
  const handler = browsePageHandler(undefined, undefined, undefined, (async () => { throw Error('paid fallback'); }) as typeof fetch, { cloudflare: cloudflarePublicRead({ binding: {} as never, loadSdk: async () => f.sdk as never }), allowBrowserbase: false });
  const canaries = ['0123456789abcdef', 'fedcba9876543210', '0011223344556677'];
  const ctx = { authenticatedUserId: 'owner-a', egressAllowlist: ['*'], assertTaskSourceCurrent: async () => {}, trigger: 'user_message' as const, canaryTokens: canaries, sourceTaint: null, toolArgSourceTaint: null, sanitise, session: buildSessionState({ trigger: 'user_message', canary_tokens: canaries, started_at: 0 }) };
  const sizes: number[] = []; let step = 0;
  await runToolLoop({ handlers: [handler as never], ctx, offload: inMemoryToolOutputStore(), maxSteps: 12, step: async (tools, turns) => {
    sizes.push((turns ?? []).reduce((sum, turn) => sum + turn.output.length, 0));
    if (!tools || step >= 10) return { text: 'Done' };
    step += 1;
    return { text: '', tool_calls: [{ call_id: `read-${step}`, name: 'browse_page', arguments: JSON.stringify({ url: `https://example.com/listing-${step}`, instruction: 'compare the listings' }) }] };
  } });
  expect(sizes).toHaveLength(11);
  expect(Math.max(...sizes)).toBeLessThan(10 * 9_500);
});
