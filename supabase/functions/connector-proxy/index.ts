// Typed connector proxy. The only place a Google token is read, refreshed or used: the runtime
// sends a connection id and a typed operation, signed with the router secret, and gets data back.
import { exchangeGoogleCode, GOOGLE_METHODS, googleClient, googleHas, GoogleError, proxyClientOptions, type GoogleErrorReason, type GoogleClient, type GoogleMethod, type GoogleProfile } from '../../../packages/runtime/src/connectors/google.ts';
import { driveRestClient, DRIVE_REST_METHODS, DriveRestError, type DriveRestMethod } from '../../../packages/runtime/src/connectors/drive-rest.ts';
import { accessTokenCache, cachedGoogleBearer, GOOGLE_REVOKE_OUTCOMES, googleAccessToken, GoogleTokenError, revokeGoogleGrant } from '../../../packages/runtime/src/connectors/google.ts';
import { executeProxyIntent, ProxyIntentError, type IntentClaim } from '../../../packages/runtime/src/connectors/proxy-intent.ts';
import { callMcpTransport, McpAuthError, McpHttpError, McpToolError } from '../../../packages/runtime/src/connectors/mcp-transport.ts';
import { GOOGLE_MCP_READ_ONLY, googleMcpServer, isGoogleMcpRead } from '../../../packages/runtime/src/connectors/google-mcp.ts';
import { CALENDAR_PUSH_PATH, describePushFailure, GooglePushError, PUSH_UNSUPPORTED, pushUnsupported, startCalendarWatch, startGmailWatch, stopChannel } from '../../../packages/runtime/src/connectors/google-push.ts';
import { safeMcpErrorDiagnostic, type McpErrorDiagnostic } from '../../../packages/runtime/src/connectors/mcp-error-diagnostic.ts';

declare const Deno: {env:{get(name:string):string|undefined};serve(handler:(request:Request)=>Promise<Response>):unknown};

const env = (name: string) => Deno.env.get(name) ?? '';
const url=env('SUPABASE_URL'), service=env('SUPABASE_SERVICE_ROLE_KEY'), router=env('WALDO_ROUTER_HMAC_SECRET'), clientId=env('GOOGLE_CLIENT_ID'), clientSecret=env('GOOGLE_CLIENT_SECRET');
const METHODS = [...GOOGLE_METHODS, ...DRIVE_REST_METHODS];
// Access tokens for this isolate, by grant. A call reaches it only after proxy_access has returned the grant's secret,
// so a disconnected or out-of-scope grant is refused before any kept token is looked at.
const tokenCache = accessTokenCache();
type Method = GoogleMethod;
const driveRead = (body: Body) => body.op === 'call' && DRIVE_REST_METHODS.includes(body.method as DriveRestMethod);

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const sha256 = async (text: string) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const hmac = async (message: string) => {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(router), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)));
};
const same = (a: string, b: string) => {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fail = (status: number, message: string, diagnostic?: McpErrorDiagnostic, reason?: GoogleErrorReason) => reply({ error: { status, message, ...(reason ? { reason } : {}), ...(diagnostic ? { provider_diagnostic: diagnostic } : {}) } }, status === 401 || status === 403 || status === 404 ? 200 : 502);
const db = async (fn: string, args: Record<string, unknown>) => {
  const response = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers: { apikey: service, authorization: `Bearer ${service}`, 'content-profile': 'waldo', 'content-type': 'application/json' }, body: JSON.stringify(args),
  });
  if (!response.ok) throw new Error(`db ${fn} ${response.status}`);
  return response.json();
};
// The Google profile only passes through to the owner object: the edge stores none of it.
const store = async (doName: string, email: string, scopes: readonly string[], token: string, profile?: GoogleProfile) => {
  const id = await db('proxy_store', { p_do_name: doName, p_provider: 'google', p_account: email, p_scopes: scopes.join(' '), p_secret: token }) as string | null;
  return id ? reply({ id, email: email.toLowerCase(), scopes, ...(profile ? { profile } : {}) }) : fail(404, 'unknown owner');
};

type Body = Readonly<{ intent_id?: string; read_only?: boolean; do_name: string; op: 'exchange' | 'adopt' | 'call' | 'mcp_call' | 'calendar_watch' | 'events_watch' | 'channel_stop' | 'gmail_watch' | 'revoke'; topic?: string; channel_id?: string; calendar_id?: string; token?: string; address?: string; resource_id?: string; server_url?: string; tool?: string; code?: string; code_verifier?: string; redirect_uri?: string; refresh_token?: string; email?: string; scopes?: string[]; connection?: string; method?: string; args?: unknown[]; calendar_details?: boolean; calendar_owner_status?: boolean }>;
// Edge-owned, exact read authority from the shared catalogue. Never accept a request-supplied registry or a generic Google host match.
const nonStoringRead = (body: Body): boolean => body.op === 'mcp_call' && body.read_only === true && /^mcpread:[0-9a-f]{64}$/.test(body.intent_id ?? '') && isGoogleMcpRead(body.server_url, body.tool);
const READ_FAILURE_CODES = new Set(['intent_unavailable', 'insufficient scopes', 'google_refresh_failed', 'google_reauth_needed', 'google_scope_missing', 'mcp_read_rejected', 'mcp_read_unavailable', 'mcp_read_failed']);
// The proxy's own fixed failure codes. Any other message is provider or runtime text, which can repeat a
// recipient or other mail details, so the log carries one code in its place. The reply keeps the message.
const LOGGED_CODES = new Set([...READ_FAILURE_CODES, GOOGLE_MCP_READ_ONLY, 'unknown owner', 'connector proxy is not configured', 'unsigned proxy call', 'unknown operation', 'connection unavailable',
  'intent_required', 'intent_conflict', 'intent_pending', 'unreadable response', 'google token failed: invalid_grant', 'google token transient failure', 'google token configuration failure',
  'google token protocol failure', 'drive_invalid_request', 'drive_invalid_response', 'drive_auth_failed', 'drive_access_denied', 'drive_scope_missing', 'drive_service_disabled',
  'drive_not_found', 'drive_rate_limited', 'drive_read_failed', 'drive_source_changed', 'drive_content_unsupported',
  'google_push_invalid_request', 'google_push_auth', 'google_push_refused', 'google_push_transient', 'google_push_malformed', PUSH_UNSUPPORTED]);

// One structured line per call: operation, method, outcome and duration. Never the code, verifier,
// token, account or arguments. The operation and method come from the request body, so only known ones are logged.
const LOGGED_OPS = new Set(['exchange', 'adopt', 'call', 'mcp_call', 'calendar_watch', 'channel_stop', 'gmail_watch', 'revoke', 'unconfigured', 'unsigned']);
const REVOKE_OUTCOMES: ReadonlySet<unknown> = new Set(GOOGLE_REVOKE_OUTCOMES);
const logged = async (started: number, op: unknown, method: unknown, response: Response, read = false) => {
  const outcome = await response.clone().json().then(value => (value as {error?:{status:number;message:string;provider_diagnostic?:unknown}}).error ?? null).catch(() => ({ status: response.status, message: 'unreadable response' }));
  const message = !outcome ? undefined : read && !READ_FAILURE_CODES.has(outcome.message) ? 'mcp_read_failed' : LOGGED_CODES.has(outcome.message) ? outcome.message : 'provider_error';
  const diagnostic = read && outcome && 'provider_diagnostic' in outcome ? safeMcpErrorDiagnostic(outcome.provider_diagnostic) : undefined;
  // A revoke's answer is one word from a fixed set, so it is safe to log.
  const revoked = op === 'revoke' && !outcome ? await response.clone().json().then(value => (value as {data?:{provider?:unknown}}).data?.provider).catch(() => undefined) : undefined;
  console.log(JSON.stringify({ hop: 'connector_proxy', op: LOGGED_OPS.has(op as string) ? op : 'unknown', ...(method !== undefined ? { method: METHODS.includes(method as Method) ? method : 'unknown' } : {}), ok: !outcome, ms: Date.now() - started, ...(outcome ? { status: outcome.status, error: message } : {}), ...(REVOKE_OUTCOMES.has(revoked) ? { outcome: revoked } : {}), ...(diagnostic ? { provider_diagnostic: diagnostic } : {}) }));
  return response;
};

Deno.serve(async (request) => {
  const started = Date.now();
  if (request.method !== 'POST' || !router || !clientId || !clientSecret || !service) return logged(started, 'unconfigured', undefined, fail(404, 'connector proxy is not configured'));
  const raw = await request.text();
  const at = Number(request.headers.get('x-waldo-at'));
  if (!Number.isFinite(at) || Math.abs(Date.now() / 1000 - at) > 300 || !same(request.headers.get('x-waldo-sig') ?? '', await hmac(`${at}.proxy.${await sha256(raw)}`))) return logged(started, 'unsigned', undefined, fail(401, 'unsigned proxy call'));
  const body = JSON.parse(raw) as Body;
  return logged(started, body.op, body.op === 'call' ? body.method : undefined, await handle(body), body.op === 'mcp_call' && body.read_only === true);
});

const intentDispatch = async (body: Body, dispatch: () => Promise<unknown>) => executeProxyIntent(
  body.intent_id ? {id:body.intent_id} : undefined,
  {do_name:body.do_name,connection:body.connection,op:body.op,method:body.method??null,server_url:body.server_url??null,tool:body.tool??null,args:body.args??[]},
  {
    claim: async(id,digest)=>await db('proxy_idem_claim',{p_do_name:body.do_name,p_connection:body.connection,p_key:id,p_digest:digest}) as IntentClaim|null,
    store: async(id,result)=>(await db('proxy_idem_store',{p_do_name:body.do_name,p_connection:body.connection,p_key:id,p_result:result}))===true,
  },dispatch);

const handle = async (body: Body): Promise<Response> => {
  const app = { clientId, clientSecret, redirectUri: body.redirect_uri ?? '' };
  try {
    if (body.op === 'exchange' && body.code) {
      const tokens = await exchangeGoogleCode(app, body.code, fetch, body.code_verifier);
      return store(body.do_name, tokens.email ?? 'google', tokens.scopes ?? [], tokens.refresh_token, tokens.profile);
    }
    // One-time move of a token saved in the Durable Object before this proxy existed.
    if (body.op === 'adopt' && body.refresh_token) return store(body.do_name, body.email ?? 'google', body.scopes ?? [], body.refresh_token);
    // Calendar push channels for a Vault-backed grant. Starting one is not an owner-visible effect (a push
    // only wakes the owner's own update check), so there is no ledger row; a repeat start makes a channel
    // that simply expires.
    if (body.op === 'calendar_watch' || body.op === 'events_watch' || body.op === 'channel_stop') {
      const channelId = body.channel_id ?? '';
      let address: URL | null = null;
      const watching = body.op === 'calendar_watch' || body.op === 'events_watch';
      // events_watch names one calendar the grant can read; calendar_watch is the primary calendar.
      const calendarId = body.op === 'events_watch' ? body.calendar_id ?? '' : 'primary';
      try { address = watching ? new URL(body.address ?? '') : null; } catch { address = null; }
      if (!body.connection || !/^[A-Za-z0-9_-]{1,64}$/.test(channelId)) return fail(404, 'unknown operation');
      if (watching && (!address || address.protocol !== 'https:' || address.pathname !== CALENDAR_PUSH_PATH || !body.token || !calendarId || calendarId.length > 1024 || /[\r\n\0]/.test(calendarId))) return fail(400, 'google_push_invalid_request');
      if (body.op === 'channel_stop' && !body.resource_id) return fail(400, 'google_push_invalid_request');
      const access = await db('proxy_access', { p_do_name: body.do_name, p_connection: body.connection }) as {secret:string;scopes:unknown}[];
      const grant = Array.isArray(access) ? access[0] : undefined;
      if (!grant || typeof grant.secret !== 'string' || !grant.secret) return fail(401, 'connection unavailable');
      if (!googleHas(Array.isArray(grant.scopes) ? grant.scopes : undefined, 'calendar')) return fail(403, 'insufficient scopes');
      try {
        const bearer = await googleAccessToken(app, { refresh_token: grant.secret }, fetch);
        if (body.op === 'channel_stop') { await stopChannel(fetch, bearer, { channelId, resourceId: body.resource_id! }); return reply({ data: null }); }
        return reply({ data: await startCalendarWatch(fetch, bearer, { channelId, token: body.token!, address: address!.toString() }, calendarId) });
      } catch (error) {
        if (error instanceof GooglePushError) {
          console.error(JSON.stringify({ event: 'google_watch_failed', op: body.op, ...describePushFailure(error) }));
          return fail(error.status, pushUnsupported(error) ? PUSH_UNSUPPORTED : error.message);
        }
        if (error instanceof GoogleTokenError) return fail(error.status, 'google_refresh_failed');
        return fail(502, 'google_push_transient');
      }
    }
    // The Gmail watch for a Vault-backed grant, into Waldo's own push topic only. Like a calendar channel,
    // starting one is not an owner-visible effect, so there is no ledger row.
    if (body.op === 'gmail_watch') {
      if (!body.connection) return fail(404, 'unknown operation');
      if (!/^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/topics\/waldo-gmail-push$/.test(body.topic ?? '')) return fail(400, 'google_push_invalid_request');
      const access = await db('proxy_access', { p_do_name: body.do_name, p_connection: body.connection }) as {secret:string;scopes:unknown}[];
      const grant = Array.isArray(access) ? access[0] : undefined;
      if (!grant || typeof grant.secret !== 'string' || !grant.secret) return fail(401, 'connection unavailable');
      if (!googleHas(Array.isArray(grant.scopes) ? grant.scopes : undefined, 'mail')) return fail(403, 'insufficient scopes');
      try {
        const bearer = await googleAccessToken(app, { refresh_token: grant.secret }, fetch);
        return reply({ data: await startGmailWatch(fetch, bearer, body.topic!) });
      } catch (error) {
        if (error instanceof GooglePushError) {
          console.error(JSON.stringify({ event: 'google_watch_failed', op: body.op, ...describePushFailure(error) }));
          return fail(error.status, error.message);
        }
        if (error instanceof GoogleTokenError) return fail(error.status, 'google_refresh_failed');
        return fail(502, 'google_push_transient');
      }
    }
    // Google-auth MCP servers: the runtime names server/tool/args; the token never leaves the edge.
    if (body.op === 'mcp_call') {
      // A non-retaining read request must never silently fall back to the retaining
      // effect rail. Ordinary calls (no read flag) keep their existing ledger.
      if (body.read_only === true && !nonStoringRead(body)) return fail(400, 'mcp_read_rejected');
      if (!body.connection || !body.server_url || !body.tool || !/^https:\/\/([a-z0-9-]+\.)?googleapis\.com\//.test(body.server_url)) return fail(404, 'unknown operation');
      // The catalogue governs both rails: a tool that is not one of its reads never reaches Google with the owner's token.
      if (!isGoogleMcpRead(body.server_url, body.tool)) return fail(403, GOOGLE_MCP_READ_ONLY);
      // Each signed read is an independent observation on this explicit connection.
      // No exactly-once/result replay promise and no effect-ledger claim or result storage.
      const read = nonStoringRead(body);
      const access = read ? await db('proxy_access', { p_do_name: body.do_name, p_connection: body.connection }) as {secret:string;scopes:unknown}[] : undefined;
      const grant = Array.isArray(access) ? access[0] : undefined;
      if (read && (!grant || typeof grant.secret !== 'string' || !grant.secret)) return fail(503, 'intent_unavailable');
      if (read && !googleHas(Array.isArray(grant?.scopes) ? grant.scopes : undefined, googleMcpServer(body.server_url)!.feature)) return fail(403, 'insufficient scopes');
      const mcpToken = read ? grant?.secret : await db('proxy_secret', { p_do_name: body.do_name, p_connection: body.connection }) as string | null;
      if (!mcpToken) return fail(body.intent_id?503:401, body.intent_id?'intent_unavailable':'connection unavailable');
      try {
        const dispatch = async()=> (await cachedGoogleBearer(tokenCache, app, mcpToken, fetch,
          bearer => callMcpTransport({ url: body.server_url! }, body.tool!, ((body.args ?? [])[0] ?? {}) as Record<string, unknown>, fetch, bearer),
          error => error instanceof McpAuthError && error.status === 401)).content ?? null;
        const content = read ? await dispatch() : await intentDispatch(body, dispatch);
        await db('proxy_health', { p_do_name: body.do_name, p_connection: body.connection, p_error: '' }).catch(()=>{console.log(JSON.stringify({hop:'connector_proxy_health',ok:false,code:'unavailable'}));});
        return reply({ data: content ?? null });
      } catch (error) {
        if(error instanceof ProxyIntentError)return fail(error.code==='intent_conflict'?409:503,error.code);
        // Read failures are provider-controlled content too. Never put that content in
        // response errors or health telemetry: logged() persists the error message.
        if (read) {
          if (error instanceof GoogleTokenError && error.kind === 'auth') await db('proxy_health', { p_do_name: body.do_name, p_connection: body.connection, p_error: 'google_refresh_failed' }).catch(()=>{console.log(JSON.stringify({hop:'connector_proxy_health',ok:false,code:'unavailable'}));});
          if (error instanceof McpHttpError && error.status === 404) return fail(404, 'mcp_read_unavailable');
          return fail(error instanceof GoogleTokenError ? error.status : error instanceof McpAuthError ? error.status : error instanceof McpToolError ? 400 : 502,
            error instanceof GoogleTokenError ? 'google_refresh_failed' : error instanceof McpAuthError ? error.status === 401 ? 'google_reauth_needed' : 'google_scope_missing' : error instanceof McpToolError ? 'mcp_read_rejected' : 'mcp_read_failed', error instanceof McpToolError ? safeMcpErrorDiagnostic(error.diagnostic) : undefined);
        }
        if (error instanceof GoogleTokenError && error.kind === 'auth') await db('proxy_health', { p_do_name: body.do_name, p_connection: body.connection, p_error: 'google_refresh_failed' });
        return fail(error instanceof GoogleTokenError ? error.status : error instanceof McpAuthError ? error.status : 502, error instanceof Error ? error.message : String(error));
      }
    }
    // A disconnect: Google is asked to revoke the grant before the Worker deletes its secret. The edge reads the secret as any
    // call does (stamping its last use) and changes no grant; the Worker deletes it whatever Google answers. Google's
    // revocation ends every grant on that Google user, so callers come through the Worker's googleProxy.revoke, which asks
    // only for a mailbox no other owner holds.
    if (body.op === 'revoke') {
      if (!body.connection) return fail(404, 'unknown operation');
      const access = await db('proxy_access', { p_do_name: body.do_name, p_connection: body.connection }) as {secret:string}[];
      const grant = Array.isArray(access) ? access[0] : undefined;
      if (!grant || typeof grant.secret !== 'string' || !grant.secret) return reply({ data: { provider: 'not_held' } });
      await tokenCache.drop(grant.secret);
      return reply({ data: { provider: await revokeGoogleGrant(fetch, grant.secret) } });
    }
    if (body.op !== 'call' || !body.connection || !METHODS.includes(body.method as Method)) return fail(404, 'unknown operation');
    const access = await db('proxy_access', { p_do_name: body.do_name, p_connection: body.connection }) as {secret:string;scopes:unknown}[];
    const grant=Array.isArray(access)?access[0]:undefined;
    if(!grant||typeof grant.secret!=='string'||!grant.secret)return fail(body.intent_id?503:401,body.intent_id?'intent_unavailable':'connection unavailable');
    if (driveRead(body)) {
      const scopes = Array.isArray(grant.scopes) ? grant.scopes : [];
      const allowedScopes = body.method === 'driveReadFileContent' ? ['drive.readonly'] : ['drive.readonly','drive.metadata.readonly'];
      if (!allowedScopes.some(scope => scopes.includes(`https://www.googleapis.com/auth/${scope}`))) return fail(403, 'drive_scope_missing');
      if (!Array.isArray(body.args) || body.args.length !== 1) return fail(400, 'drive_invalid_request');
      // Drive wraps bearer errors; retain the typed refresh failure before that boundary.
      let refreshFailure: GoogleTokenError | undefined;
      const args = body.args[0];
      try {
        const data = await cachedGoogleBearer(tokenCache, app, grant.secret, fetch, bearer => {
          const client = driveRestClient(fetch, () => bearer().catch((error: unknown) => {
            if (error instanceof GoogleTokenError) refreshFailure = error;
            throw error;
          }));
          return (client[body.method as DriveRestMethod] as (args: unknown) => Promise<unknown>)(args);
        }, error => error instanceof DriveRestError && error.status === 401);
        await db('proxy_health', { p_do_name: body.do_name, p_connection: body.connection, p_error: '' }).catch(() => { console.log(JSON.stringify({hop:'connector_proxy_health',ok:false,code:'unavailable'})); });
        return reply({ data });
      } catch (error) {
        if (refreshFailure?.kind === 'auth') await db('proxy_health', { p_do_name: body.do_name, p_connection: body.connection, p_error: 'google_refresh_failed' }).catch(() => { console.log(JSON.stringify({hop:'connector_proxy_health',ok:false,code:'unavailable'})); });
        return fail(refreshFailure ? refreshFailure.status : error instanceof DriveRestError ? error.status : 502, refreshFailure ? refreshFailure.kind === 'auth' ? 'drive_auth_failed' : 'google_refresh_failed' : error instanceof DriveRestError ? error.code : 'drive_read_failed');
      }
    }
    if((body.method==='calendarPage'||body.method==='restBlocks'||body.method==='calendarDelta')&&!googleHas(Array.isArray(grant.scopes)?grant.scopes:undefined,'calendar'))return fail(403,'insufficient scopes');
    if(body.method==='freeBusy'&&!googleHas(Array.isArray(grant.scopes)?grant.scopes:undefined,'availability'))return fail(403,'insufficient scopes');
    if(body.method==='calendarListsPage'&&!googleHas(Array.isArray(grant.scopes)?grant.scopes:undefined,'calendar_list'))return fail(403,'insufficient scopes');
    if(body.method==='searchContacts'&&!googleHas(Array.isArray(grant.scopes)?grant.scopes:undefined,'contacts'))return fail(403,'insufficient scopes');
    const required = body.method==='sendRaw' ? 'gmail.send' : body.method==='draft' ? 'gmail.compose' : ['createTask','patchTask'].includes(body.method!) ? 'tasks' : ['createEvent','moveEvent','cancelEvent','restoreEvent'].includes(body.method!) ? 'calendar.events' : null;
    if(required && (!Array.isArray(grant.scopes)||!grant.scopes.includes(`https://www.googleapis.com/auth/${required}`)))return fail(body.intent_id?503:403,body.intent_id?'intent_unavailable':'insufficient scopes');
    const token=grant.secret;
    const client = googleClient(app, { refresh_token: token }, fetch, undefined, {connection_id:body.connection,email:null}, { ...proxyClientOptions(body), tokens: tokenCache });
    try {
      const dispatch=async()=> (await (client[body.method as Method] as (...args: unknown[]) => Promise<unknown>)(...(body.args ?? [])))??null;
      const data = ['draft','sendRaw','createEvent','moveEvent','cancelEvent','restoreEvent','createTask','patchTask'].includes(body.method!) ? await intentDispatch(body,dispatch) : await dispatch();
      await db('proxy_health', { p_do_name: body.do_name, p_connection: body.connection, p_error: '' }).catch(()=>{console.log(JSON.stringify({hop:'connector_proxy_health',ok:false,code:'unavailable'}));});
      return reply({ data: data ?? null });
    } catch (error) {
      if(error instanceof ProxyIntentError)return fail(error.code==='intent_conflict'?409:503,error.code);
      if (error instanceof GoogleTokenError && error.kind === 'auth') await db('proxy_health', { p_do_name: body.do_name, p_connection: body.connection, p_error: 'google_refresh_failed' });
      return fail(error instanceof GoogleTokenError ? error.status : error instanceof GoogleError ? error.status : 502, error instanceof Error ? error.message : String(error), undefined, error instanceof GoogleError ? error.reason : undefined);
    }
  } catch (error) {
    if (driveRead(body)) return fail(502, 'drive_read_failed');
    if (body.op === 'mcp_call' && body.read_only === true) return fail(502, 'mcp_read_failed');
    return fail(502, error instanceof Error ? error.message : String(error));
  }
};
