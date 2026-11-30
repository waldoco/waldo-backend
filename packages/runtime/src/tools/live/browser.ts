import {
  OPENAI_PROVIDER, OWNER_MODELS, TOOL_PERMISSIONS, triggerTypeSchema, browseActArgsSchema, browsePageArgsSchema,
  type ToolHandler, type ToolName, type BrowsePageArgs, type BrowseActArgs,
} from '@waldo/contracts';
import type { CloudflarePageReader } from '../../channels/cloudflare-public-read';
import type { ToolDispatcherContext } from '../dispatcher';
import type { BrowserSubmitProposal, RecordedLedgerKind } from '../../channels/approvals';
import { EGRESS_TARGET_PATHS, OPEN_PUBLIC, evaluateDeclaredEgress } from '../../hooks/egress-policy';

// Stagehand v3 hosted HTTP API (openapi v3.1.0, browserbase/stagehand packages/server-v3).
// Plain fetch - no SDK, no Node host. Keys stay server-side; session ids never reach model text.
const BASE = 'https://api.stagehand.browserbase.com';
// Browserbase GET /v1/sessions/{id}/debug lists the session's open pages (docs.browserbase.com/reference/api/session-live-urls).
const BROWSERBASE_BASE = 'https://api.browserbase.com';
// Stagehand's model only picks page elements and extracts page text for the owner turn's model, and a Stagehand
// session names a model with no reasoning effort, so it stays on a small model: OpenAI's, whichever provider runs the owner
// path, because the session is given the OpenAI key.
const MODEL = `${OPENAI_PROVIDER}/${OWNER_MODELS[OPENAI_PROVIDER].auxiliary}`;


// Provider failure bodies are untrusted and may echo credentials or page instructions.
// Return the known operation and HTTP status only; never relay provider diagnostics.
// A refused session start says what the provider actually answered, and no more: HTTP status plus a bounded
// code token and request id when the provider sent one. The body text is untrusted and is never relayed,
// and the text does not guess at a cause (plan, billing, quota); only the provider's own code can say that.
const TOKEN = /^[A-Za-z][A-Za-z0-9_.-]{0,31}$/;
// Reads at most 4 KiB of the body so an oversized provider reply cannot cost memory.
const boundedText = async (response: Response): Promise<string> => {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = []; let size = 0;
  while (size < 4096) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value); size += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  const bytes = new Uint8Array(size); let at = 0;
  for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
  return new TextDecoder().decode(bytes.subarray(0, 4096));
};
const refusedStart = async (response: Response): Promise<string> => {
  let code: string | undefined;
  try {
    const body = JSON.parse(await boundedText(response)) as { code?: unknown; error?: unknown };
    const raw = typeof body.code === 'string' ? body.code : typeof body.error === 'string' ? body.error : (body.error as { code?: unknown } | null)?.code;
    if (typeof raw === 'string' && TOKEN.test(raw)) code = raw;
  } catch { /* no usable body */ }
  const requestId = response.headers.get('x-request-id') || response.headers.get('x-bb-request-id') || undefined;
  const parts = [`HTTP ${response.status}`, ...(code ? [`code ${code}`] : []), ...(requestId && TOKEN.test(requestId) ? [`request ${requestId}`] : [])];
  return `The browser provider refused to start a session (${parts.join(', ')}). This is the provider's answer; it does not say why.`;
};

const allowlist = (name: ToolName) => triggerTypeSchema.options.filter((trigger) => TOOL_PERMISSIONS[trigger].includes(name));

const isEmptyExtraction = (value: unknown): boolean =>
  value === null || value === undefined || (typeof value === 'string' && value.trim() === '') ||
  (Array.isArray(value) && value.every(isEmptyExtraction)) ||
  (typeof value === 'object' && !Array.isArray(value) && Object.values(value as object).every(isEmptyExtraction));

// Stagehand navigate returns { success, data: { result } } (docs.stagehand.dev navigate openapi). HTTP 200 with
// success !== true is a navigation failure; an unreadable body is not evidence of a loaded page either.
const navigationSucceeded = async (response: Response): Promise<boolean> => {
  try {
    return ((await response.json()) as { success?: unknown }).success === true;
  } catch {
    return false;
  }
};

type PageCheck = Readonly<{ ok: true }> | Readonly<{ ok: false; code: 'transient' | 'rejected'; error: string }>;

// After a step the page may have redirected. GET /debug exposes pages[].url with no active-tab flag, so every
// open page is re-run through the egress policy. This detects a completed redirect, not a prevented request.
const recheckPages = async (
  fetcher: typeof fetch, apiKey: string, session: string, ctx: ToolDispatcherContext | undefined,
): Promise<PageCheck> => {
  await ctx?.assertTaskSourceCurrent?.();
  const unverified: PageCheck = { ok: false, code: 'transient', error: 'The page address could not be verified after the step, so its content was not read.' };
  // Only the Browserbase key goes to Browserbase: the model key and project id stay on Stagehand calls.
  const response = await fetcher(`${BROWSERBASE_BASE}/v1/sessions/${session}/debug`, { method: 'GET', headers: { 'x-bb-api-key': apiKey } });
  if (!response.ok) return unverified;
  const pages = ((await response.json()) as { pages?: unknown }).pages;
  // An empty list or any entry without a string url cannot be verified, so it is never read.
  if (!Array.isArray(pages) || pages.length === 0) return unverified;
  const allowlist = ctx?.egressAllowlist;
  for (const page of pages) {
    const url = (page as { url?: unknown } | null)?.url;
    if (typeof url !== 'string') return unverified;
    const scheme = (() => { try { return new URL(url).protocol; } catch { return null; } })();
    if (scheme !== 'http:' && scheme !== 'https:') return unverified;
    const verdict = evaluateDeclaredEgress({ url }, EGRESS_TARGET_PATHS.browse_act ?? [], allowlist, { openPublic: allowlist?.includes(OPEN_PUBLIC) === true });
    if (!verdict.ok) return { ok: false, code: 'rejected', error: 'The page moved to an address Waldo may not open, so its content was not read.' };
  }
  return { ok: true };
};

export type BrowserPageProviders = Readonly<{ cloudflare?: CloudflarePageReader; allowBrowserbase: boolean }>;

export const browsePageHandler = (
  apiKey: string | undefined,
  projectId: string | undefined,
  modelApiKey: string | undefined,
  fetcher: typeof fetch = fetch,
  providers: BrowserPageProviders = { allowBrowserbase: true },
): ToolHandler<BrowsePageArgs, Readonly<{ url: string; data: unknown }>, ToolDispatcherContext> => ({
  name: 'browse_page',
  description: 'Read a public web page in a real browser when web_search snippets are not enough: a dynamic page, or one to read in full. Read-only: it never clicks, fills or submits.',
  schema: browsePageArgsSchema,
  trigger_allowlist: allowlist('browse_page'),
  autonomy_gated: false,
  eligible: () => providers.cloudflare || (providers.allowBrowserbase && apiKey && projectId) ? { ok: true } : { ok: false, reason: 'not_configured' },
  async handle({ url, instruction }: BrowsePageArgs, ctx) {
    if (providers.cloudflare) return providers.cloudflare({ url, instruction }, ctx);
    if (!providers.allowBrowserbase) return { ok: false, code: 'rejected', error: 'The selected Browserbase provider is not enabled by this host.', source_taint: 'external' };
    if (!apiKey || !projectId) return { ok: false, code: 'auth_failed', error: 'Browsing is not set up on this Waldo yet.', source_taint: 'external' };
    const headers = { 'x-bb-api-key': apiKey, 'x-bb-project-id': projectId, 'content-type': 'application/json', ...(modelApiKey ? { 'x-model-api-key': modelApiKey } : {}) };
    const call = async (path: string, body: object) => {
      await ctx?.assertTaskSourceCurrent?.();
      return fetcher(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    };
    let session: string | null = null;
    const end = () => (session ? fetcher(`${BASE}/v1/sessions/${session}/end`, { method: 'POST', headers, body: '{}' }).catch(() => undefined) : Promise.resolve());
    try {
      const started = await call('/v1/sessions/start', { modelName: MODEL, verbose: 0 });
      if (started.status === 401 || started.status === 403) return { ok: false, code: 'auth_failed', error: `The browser key was rejected (HTTP ${started.status}) - it needs replacing.`, source_taint: 'external' };
      if (!started.ok) return { ok: false, code: 'transient', error: await refusedStart(started), source_taint: 'external' };
      const startBody = (await started.json()) as { success?: boolean; data?: { sessionId?: string } };
      session = startBody.data?.sessionId ?? null;
      if (!startBody.success || !session) return { ok: false, code: 'transient', error: 'Browser session start returned no session.', source_taint: 'external' };

      const navigated = await call(`/v1/sessions/${session}/navigate`, { url });
      if (!navigated.ok) return { ok: false, code: 'transient', error: `The page did not load (HTTP ${navigated.status})`, source_taint: 'external' };
      if (!(await navigationSucceeded(navigated))) return { ok: false, code: 'transient', error: 'The page did not load (the browser reported the navigation failed).', source_taint: 'external' };

      const model = modelApiKey ? { modelName: MODEL, apiKey: modelApiKey } : MODEL;
      const extracted = await call(`/v1/sessions/${session}/extract`, { instruction, options: { model, timeout: 30000 } });
      if (extracted.status === 401 || extracted.status === 403) return { ok: false, code: 'auth_failed', error: `The browser key was rejected (HTTP ${extracted.status}) - it needs replacing.`, source_taint: 'external' };
      if (!extracted.ok) return { ok: false, code: 'transient', error: `Extraction failed (HTTP ${extracted.status})`, source_taint: 'external' };
      const extractBody = (await extracted.json()) as { success?: boolean; data?: { result?: unknown } };
      if (!extractBody.success) return { ok: false, code: 'transient', error: 'Extraction was rejected by the browser service.', source_taint: 'external' };
      const result = extractBody.data?.result ?? null;
      // An empty extraction is a failed read, not an answer: say so, so the model tries another source instead of reporting a blank as a finding.
      if (isEmptyExtraction(result)) return { ok: false, code: 'not_found', error: 'The page loaded but returned nothing readable (blocked, empty or needs a login). Try another source or page.', source_taint: 'external' };
      return { ok: true, data: { url, data: result }, source_taint: 'external' };
    } catch {
      return { ok: false, code: 'transient', error: 'The browser request failed. No provider diagnostic was returned.', source_taint: 'external' };
    } finally {
      await end();
    }
  },
});

// Binding extraction is evidence, not a default. Empty or malformed evidence must
// never turn into an approval that commits an unbound external action.
const pageBinding = (body: unknown): Record<string, string> | null => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const envelope = body as { success?: unknown; data?: { result?: unknown } };
  if (envelope.success !== true) return null;
  const value = envelope.data?.result;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.some(([key, item]) => !key.trim() || typeof item !== 'string' || !item.trim())) return null;
  return Object.fromEntries(entries) as Record<string, string>;
};

type BrowserAction = Readonly<{ selector: string; description: string; method?: string; arguments?: string[] }>;

// The card-before-commit fence (owner ruling, 30 November): a step that would commit something off the page waits for the
// owner's card or stops; the link's words decide nothing ("Order history", "Book reviews" and "Remove filter" are reading).
// A step commits when:
// - its method is not an in-page, non-committing one (default deny: submit, press, which submits a form on Enter,
//   selectOption, check, drag, upload and anything unrecognised);
// - it is structurally a submit or a payment: a submit control, a button or input inside a form, or a payment field (the
//   standard cc- autocomplete tokens);
// - or the model declared the task a commit (commits: true) and the step presses a button or control.
// browse_act opens public pages in a fresh session with none of the owner's sign-ins or saved payments, so committing anything
// there needs a form or a sign-in, which this catches.
const SAFE_METHODS = new Set(['click', 'scroll', 'scrollTo', 'nextChunk', 'prevChunk', 'hover', 'fill', 'type', 'focus']);
const SUBMIT_CONTROL = /type\s*=\s*["']?submit|\binput\[type=["']?(submit|image)/i;
const PAYMENT_FIELD = /autocomplete\s*=\s*["']?cc-/i;
const FORM_CONTROL = /\/form(\[\d+\])?\/(.*\/)?(button|input)(\[\d+\])?$|\bform\b[^,]*\s(button|input)\b/i;
const PRESSABLE = /(^|[\/\s>])(button|input)(\[\d+\])?$|\[role=["']?button|^(xpath=)?.*\/(button|input)(\[\d+\])?$/i;
const commits = (action: BrowserAction, declared: boolean): boolean => {
  const method = action.method ?? '';
  if (method === 'submit' || !SAFE_METHODS.has(method)) return true;
  if (SUBMIT_CONTROL.test(action.selector) || PAYMENT_FIELD.test(action.selector)) return true;
  if (method === 'click' && FORM_CONTROL.test(action.selector)) return true;
  return declared && method === 'click' && PRESSABLE.test(action.selector);
};

export type BrowseActResult = Readonly<{
  url: string;
  actions_taken: readonly string[];
  stopped: 'task_done' | 'cap_reached' | 'irreversible_blocked' | 'approval_pending' | 'no_action_found';
  blocked_action?: string;
  proposal_id?: string;
  data: unknown;
}>;

export const browseActHandler = (
  apiKey: string | undefined,
  projectId: string | undefined,
  modelApiKey: string | undefined,
  record: (kind: RecordedLedgerKind, summary: string, payload: unknown) => void = () => undefined,
  proposeSubmit?: (payload: BrowserSubmitProposal) => Promise<string>,
  fetcher: typeof fetch = fetch,
): ToolHandler<BrowseActArgs, BrowseActResult, ToolDispatcherContext> => ({
  name: 'browse_act',
  description: 'Open a public web page in a real browser and take a few small in-page actions (click, type, scroll) toward a task, when reading the page with browse_page is not enough, then report what the page shows. Capped steps. Set commits to true when the task is meant to submit, pay, send, book, sign up or otherwise commit something: every button press then waits for the owner\'s approval card. Without it, a step that submits a form, presses Enter, picks an option or touches a payment field still stops for a card or a report.',
  schema: browseActArgsSchema,
  trigger_allowlist: allowlist('browse_act'),
  autonomy_gated: false,
  mutates_state: true,
  eligible: () => apiKey && projectId ? { ok: true } : { ok: false, reason: 'not_configured' },
  async handle({ url, task, max_actions, command, commits: declared }: BrowseActArgs, ctx) {
    if (command) return { ok: false, code: 'rejected', error: 'Typed browser commands require a configured current task host.', source_taint: 'external' };
    if (!apiKey || !projectId) return { ok: false, code: 'auth_failed', error: 'Browsing is not set up on this Waldo yet.', source_taint: 'external' };
    const headers = { 'x-bb-api-key': apiKey, 'x-bb-project-id': projectId, 'content-type': 'application/json', ...(modelApiKey ? { 'x-model-api-key': modelApiKey } : {}) };
    const call = async (path: string, body: object) => {
      await ctx?.assertTaskSourceCurrent?.();
      return fetcher(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    };
    const model = modelApiKey ? { modelName: MODEL, apiKey: modelApiKey } : MODEL;
    let session: string | null = null;
    const end = () => (session ? fetcher(`${BASE}/v1/sessions/${session}/end`, { method: 'POST', headers, body: '{}' }).catch(() => undefined) : Promise.resolve());
    const taken: string[] = [];
    try {
      const started = await call('/v1/sessions/start', { modelName: MODEL, verbose: 0 });
      if (started.status === 401 || started.status === 403) return { ok: false, code: 'auth_failed', error: `The browser key was rejected (HTTP ${started.status}) - it needs replacing.`, source_taint: 'external' };
      if (!started.ok) return { ok: false, code: 'transient', error: await refusedStart(started), source_taint: 'external' };
      const startBody = (await started.json()) as { success?: boolean; data?: { sessionId?: string } };
      session = startBody.data?.sessionId ?? null;
      if (!startBody.success || !session) return { ok: false, code: 'transient', error: 'Browser session start returned no session.', source_taint: 'external' };

      const navigated = await call(`/v1/sessions/${session}/navigate`, { url });
      if (!navigated.ok) return { ok: false, code: 'transient', error: `The page did not load (HTTP ${navigated.status})`, source_taint: 'external' };
      if (!(await navigationSucceeded(navigated))) return { ok: false, code: 'transient', error: 'The page did not load (the browser reported the navigation failed).', source_taint: 'external' };

      let stopped: BrowseActResult['stopped'] = 'cap_reached';
      let blocked: string | undefined;
      for (let step = 0; step < max_actions; step += 1) {
        const observed = await call(`/v1/sessions/${session}/observe`, { instruction: task, options: { model, timeout: 30000 } });
        if (!observed.ok) return { ok: false, code: 'transient', error: `Observe failed (HTTP ${observed.status})`, source_taint: 'external' };
        const observeBody = (await observed.json()) as { success?: boolean; data?: { result?: BrowserAction[] } };
        const action = observeBody.data?.result?.[0];
        if (!observeBody.success || !action) { stopped = step === 0 ? 'no_action_found' : 'task_done'; break; }
        if (commits(action, declared === true)) {
          if (proposeSubmit) {
            // Capture the exact binding from the page NOW; the executor re-reads and compares before acting.
            const bind = await call(`/v1/sessions/${session}/extract`, {
              instruction: 'Extract the facts this action would commit, as flat key/value JSON: total price, items, recipient, destination, dates - whatever this page shows that the action commits. Empty object if none.',
              options: { model, timeout: 30000 },
            });
            const binding = bind.ok ? pageBinding(await bind.json()) : null;
            if (binding === null) return { ok: false, code: 'rejected', error: 'The page facts could not be verified, so no approval was proposed. Ask me to look again.', source_taint: 'external' };
            const proposal = await proposeSubmit({ url, action, binding, steps: taken });
            record('browser_submit_proposed', `Approval needed: ${action.description}`, { url, proposal });
            return { ok: true, data: { url, actions_taken: taken, stopped: 'approval_pending', blocked_action: action.description, proposal_id: proposal, data: null }, source_taint: 'external' };
          }
          stopped = 'irreversible_blocked'; blocked = action.description; break;
        }
        const acted = await call(`/v1/sessions/${session}/act`, { input: action, options: { model, timeout: 30000 } });
        if (!acted.ok) return { ok: false, code: 'transient', error: `Act failed (HTTP ${acted.status})`, source_taint: 'external' };
        const actBody = (await acted.json()) as { success?: boolean };
        if (!actBody.success) { stopped = 'no_action_found'; break; }
        taken.push(action.description);
        record('browser_action', `Browse step ${step + 1}: ${action.description}`, { url, selector: action.selector, method: action.method ?? null });
        const moved = await recheckPages(fetcher, apiKey, session, ctx);
        if (!moved.ok) return { ok: false, code: moved.code, error: moved.error, source_taint: 'external' };
      }

      const extracted = await call(`/v1/sessions/${session}/extract`, { instruction: 'Summarise what this page now shows, relative to the task.', options: { model, timeout: 30000 } });
      if (!extracted.ok) return { ok: false, code: 'transient', error: `Extraction failed (HTTP ${extracted.status})`, source_taint: 'external' };
      const extractBody = (await extracted.json()) as { success?: boolean; data?: { result?: unknown } };
      const data: BrowseActResult = {
        url, actions_taken: taken, stopped,
        ...(blocked !== undefined ? { blocked_action: blocked } : {}),
        data: extractBody.data?.result ?? null,
      };
      return { ok: true, data, source_taint: 'external' };
    } catch {
      return { ok: false, code: 'transient', error: 'The browser request failed. No provider diagnostic was returned.', source_taint: 'external' };
    } finally {
      await end();
    }
  },
});

export type BrowserSubmitOutcome =
  | Readonly<{ status: 'rejected'; message: string }>
  | Readonly<{ status: 'acknowledged_unverified'; message: string }>
  | Readonly<{ status: 'uncertain'; message: string }>
  | Readonly<{ status: 'verified_with_receipt'; message: string; receipt: Readonly<{
      id: string; observed_at: string; source: 'provider' | 'controlled_fixture';
      action_digest: string; binding_digest: string;
    }> }>;

// B-tool-3 executor: runs ONLY after the owner's explicit approval, in a fresh session.
// Re-resolves the action on the live page, re-reads the binding, and acts only when the
// page still shows exactly what was approved. Any drift aborts.
export const executeBrowserSubmit = async (
  apiKey: string | undefined,
  projectId: string | undefined,
  modelApiKey: string | undefined,
  proposal: BrowserSubmitProposal,
  fetcher: typeof fetch = fetch,
): Promise<BrowserSubmitOutcome> => {
  const rejected = (message: string): BrowserSubmitOutcome => ({ status: 'rejected', message });
  const uncertain = (message: string): BrowserSubmitOutcome => ({ status: 'uncertain', message });
  let actAttempted = false;
  if (proposal.continuation) return rejected('This prepared browser task requires its configured continuation host. Nothing was submitted.');
  if (!apiKey || !projectId) return rejected('Browsing is not set up on this Waldo yet, so nothing happened.');
  const headers = { 'x-bb-api-key': apiKey, 'x-bb-project-id': projectId, 'content-type': 'application/json', ...(modelApiKey ? { 'x-model-api-key': modelApiKey } : {}) };
  const call = (path: string, body: object) => fetcher(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const model = modelApiKey ? { modelName: MODEL, apiKey: modelApiKey } : MODEL;
  let session: string | null = null;
  const end = () => (session ? fetcher(`${BASE}/v1/sessions/${session}/end`, { method: 'POST', headers, body: '{}' }).catch(() => undefined) : Promise.resolve());
  try {
    const started = await call('/v1/sessions/start', { modelName: MODEL, verbose: 0 });
    if (!started.ok) return rejected(`The browser session could not start (HTTP ${started.status}), so nothing happened.`);
    const startBody = (await started.json()) as { success?: boolean; data?: { sessionId?: string } };
    session = startBody.data?.sessionId ?? null;
    if (!startBody.success || !session) return rejected('The browser session could not start, so nothing happened.');

    const navigated = await call(`/v1/sessions/${session}/navigate`, { url: proposal.url });
    if (!navigated.ok) return rejected(`The page did not load (HTTP ${navigated.status}), so nothing happened.`);

    const observed = await call(`/v1/sessions/${session}/observe`, { instruction: proposal.action.description, options: { model, timeout: 30000 } });
    if (!observed.ok) return rejected(`The action could not be found again (HTTP ${observed.status}), so nothing happened.`);
    const observeBody = (await observed.json()) as { success?: boolean; data?: { result?: BrowserAction[] } };
    // An approval is for a particular observed action, never whichever action is first
    // on a changed page. Re-observe to locate it, but refuse a changed target/method.
    const found = observeBody.data?.result?.find((a) =>
      a.description === proposal.action.description && a.selector === proposal.action.selector &&
      a.method === proposal.action.method && JSON.stringify(a.arguments ?? []) === JSON.stringify(proposal.action.arguments ?? []));
    if (!observeBody.success || !found) return rejected('That action is no longer on the page, so nothing happened. Ask me to look again.');

    const extracted = await call(`/v1/sessions/${session}/extract`, {
      instruction: 'Extract the facts this action would commit, as flat key/value JSON: total price, items, recipient, destination, dates - whatever this page shows that the action commits. Empty object if none.',
      options: { model, timeout: 30000 },
    });
    if (!extracted.ok) return rejected(`The page state could not be re-read (HTTP ${extracted.status}), so nothing happened.`);
    const current = pageBinding(await extracted.json());
    const approved = pageBinding({ success: true, data: { result: proposal.binding } });
    if (current === null || approved === null) return rejected('The page facts could not be verified, so nothing happened. Ask me to look again.');
    // Values can be recipients, item codes or case-sensitive paths. Compare the
    // complete set exactly; key order alone carries no meaning.
    const keys = new Set([...Object.keys(approved), ...Object.keys(current)]);
    const drift = [...keys].filter((key) => approved[key] !== current[key]);
    if (drift.length > 0) {
      const changed = drift.map((key) => `${key}: approved "${approved[key] ?? 'nothing'}" but page now shows "${current[key] ?? 'nothing'}"`).join('; ');
      return rejected(`I did NOT do it - the page changed since you approved: ${changed}. Ask me to set it up again if you still want it.`);
    }

    actAttempted = true;
    const acted = await call(`/v1/sessions/${session}/act`, { input: found, options: { model, timeout: 30000 } });
    if (!acted.ok) return uncertain(`The final action failed (HTTP ${acted.status}). It may or may not have happened - check the page before retrying.`);
    const actBody = (await acted.json()) as { success?: boolean };
    if (actBody.success !== true) return uncertain('The final action was not acknowledged by the browser. It may or may not have happened - check the page before retrying.');
    return { status: 'acknowledged_unverified', message: 'The browser accepted the action, but the final outcome is not verified. Do not retry the action until the result has been checked on the page.' };
  } catch {
    return actAttempted
      ? uncertain('The browser response was lost. The outcome is unknown - check the page before retrying.')
      : rejected('The browser could not verify the page, so nothing happened. Ask me to look again.');
  } finally {
    await end();
  }
};
