import { inboxDedupeKey, type InboxFactInput } from '@waldo/contracts';
import { NOT_A_MAIL_FACT, type MailItem } from '../connectors/google';
import { onboardingFact } from './onboarding';

// The first-connect backfill (rebuild decision 11, owner ruling 29 Nov): mail for 30 days and calendar for 15 days before
// the account was connected plus what lies ahead, as inbox facts; a task worker on the backfill role reads full mail text
// and keeps only spots with pointers. Each page also writes an onboarding page fact, and the end a 'finished' fact,
// as inbox facts the brain reads like any other. Long-running and fixed, so it runs as a Cloudflare Workflow: each page is
// one durable step (a step result is at most 1 MiB; a page of 50 mail pointers is a few KB), so a restart resumes at the
// page it stopped on. The instance id is derived from owner, account and kind, so a second start for the same account is
// refused by Workflows (instance.already_exists) rather than run twice. Facts carry their provider dedupe key, so a step
// replayed after a crash adds nothing. Results go to the brain only as facts (proposals); the Workflow writes no memory.
// Health history is not fetched here: the app uploads what the phone holds through the health plane, within retention.
// Mail reads 30 days back (owner ruling 29 Nov); calendar 15 days back and a year ahead ("everything ahead", bounded).
export const BACKFILL_DAYS = { mail: 30, calendar: 15 } as const;
export const BACKFILL_CALENDAR_AHEAD_DAYS = 365;
export const BACKFILL_MAIL_PAGE = 50;
export const BACKFILL_MAX_PAGES = 200;

export type BackfillParams = Readonly<{ do_name: string; account: string; kind: 'mail' | 'calendar'; connected_at: number; trace_id: string }>;

// At most 100 characters (the Workflows limit), stable for one owner, account and kind.
export const backfillInstanceId = async (params: Pick<BackfillParams, 'do_name' | 'account' | 'kind'>): Promise<string> => {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${params.do_name}\n${params.account.toLowerCase()}`)));
  return `backfill-${params.kind}-v1-${[...digest.slice(0, 16)].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
};

// Starts the backfill for a newly connected account, keyed by the account's address (the page reads select the account by it).
// Every kind ends in a 'finished' fact, so onboarding's first report never waits on one that will not come: a kind the grant
// does not read finishes skipped at once, and so does every kind when there is nothing to start with (no Workflows binding,
// no address). A start Workflows refuses with instance.already_exists has already happened. Any other refusal is retried
// with backoff, at most BACKFILL_START_RETRIES times; after that the kind finishes skipped, and the failure is logged.
// ('skipped' is the closed contract's word for a source that will not be read.)
export const BACKFILL_START_RETRIES = 3;
const RETRY_WAIT_MS = [2_000, 8_000, 30_000] as const;
export type BackfillWorkflowBinding = Readonly<{ create(options: Readonly<{ id: string; params: BackfillParams }>): Promise<unknown> }>;
type StartLog = Readonly<{ trace: string; hop: 'backfill_start'; ms: 0; ok: boolean; detail: string; code?: string; error?: string }>;
export const startBackfills = async (deps: Readonly<{ workflow: BackfillWorkflowBinding | undefined; append(facts: readonly InboxFactInput[]): Promise<unknown>;
  log(entry: StartLog): void; wait?(ms: number): Promise<void> }>,
  grant: Readonly<{ do_name: string; account: string | null; kinds: readonly BackfillParams['kind'][]; connected_at: number; trace_id: string }>): Promise<void> => {
  const account = grant.account?.toLowerCase() ?? null, wait = deps.wait ?? (ms => new Promise<void>(done => setTimeout(done, ms)));
  const skip = (kinds: readonly BackfillParams['kind'][]) => kinds.length ? deps.append(kinds.map(kind => onboardingFact(kind, account ?? 'unknown', grant.connected_at, { event: 'finished', outcome: 'skipped' }, grant.trace_id))) : undefined;
  const workflow = deps.workflow;
  if (!workflow || !account) {
    deps.log({ trace: grant.trace_id, hop: 'backfill_start', ms: 0, ok: false, code: !workflow ? 'no_binding' : 'no_address', detail: 'nothing to start; both sources skipped' });
    await skip(['mail', 'calendar']);
    return;
  }
  await skip((['mail', 'calendar'] as const).filter(kind => !grant.kinds.includes(kind)));
  await Promise.all(grant.kinds.map(async kind => {
    const params: BackfillParams = { do_name: grant.do_name, account, kind, connected_at: grant.connected_at, trace_id: grant.trace_id };
    const id = await backfillInstanceId(params);
    for (let attempt = 0; ; attempt += 1) {
      try {
        await workflow.create({ id, params });
        deps.log({ trace: grant.trace_id, hop: 'backfill_start', ms: 0, ok: true, detail: `${kind} started` });
        return;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (text.includes('instance.already_exists')) { deps.log({ trace: grant.trace_id, hop: 'backfill_start', ms: 0, ok: true, detail: `${kind} already started` }); return; }
        if (attempt >= BACKFILL_START_RETRIES) {
          deps.log({ trace: grant.trace_id, hop: 'backfill_start', ms: 0, ok: false, code: 'start_failed', detail: `${kind} failed after ${attempt + 1} attempts; skipped`, error: text });
          await skip([kind]);
          return;
        }
        await wait(RETRY_WAIT_MS[attempt]!);
      }
    }
  }));
};

// The slice of WorkflowStep this uses, so tests drive it without the Workflows runtime.
export type BackfillStep = Readonly<{ do<T>(name: string, run: () => Promise<T>): Promise<T> }>;
type Page<T> = Readonly<{ items: readonly T[]; next: string | null }>;
export type BackfillDeps = Readonly<{
  mailPage(query: string, limit: number, pageToken?: string): Promise<Page<MailItem & Readonly<{ labels?: readonly string[] }>>>;
  calendarPage(from: number, to: number, pageToken?: string): Promise<Page<CalendarBackfillItem>>;
  // Hands facts to the owner's Durable Object, which appends them (InboxPort.append); returns how many were new.
  deliver(doName: string, facts: readonly InboxFactInput[]): Promise<number>;
}>;
export type CalendarBackfillItem = Readonly<{ calendar_id: string; event_id: string; etag: string; title: string; starts_at: string | null; ends_at: string | null; cancelled: boolean }>;

const at = (iso: string): number => { const ms = Date.parse(iso); return Number.isFinite(ms) && ms > 0 ? ms : 0; };

const mailFact = (params: BackfillParams, item: MailItem & Readonly<{ labels?: readonly string[] }>): InboxFactInput => ({
  dedupe_key: inboxDedupeKey.mail(params.account, item.id), occurred_at: at(item.at), trace_id: params.trace_id,
  body: { kind: 'mail', account: params.account.toLowerCase(), message_id: item.id, thread_id: item.thread_id || item.id, history_id: '0', from: item.from.slice(0, 320), subject: item.subject.slice(0, 998), labels: [...(item.labels ?? [])].slice(0, 64), first_lines: item.snippet },
});
const calendarFact = (params: BackfillParams, item: CalendarBackfillItem): InboxFactInput => ({
  dedupe_key: inboxDedupeKey.calendar(params.account, item.calendar_id, item.event_id, item.etag), occurred_at: item.starts_at ? at(item.starts_at) : params.connected_at, trace_id: params.trace_id,
  body: { kind: 'calendar', account: params.account.toLowerCase(), calendar_id: item.calendar_id, event_id: item.event_id, change: item.cancelled ? 'cancelled' : 'created',
    title: item.title.slice(0, 8_192), starts_at: item.starts_at, ends_at: item.ends_at }, // fence: schema (only a title past the fact's bound)
});

// One onboarding page fact per page, keyed on account and page so a replay is a duplicate.
const progress = (params: BackfillParams, page: number, count: number): InboxFactInput =>
  onboardingFact(params.kind, `${params.account.toLowerCase()}:${page}`, params.connected_at, { event: 'page', count }, params.trace_id);

export type BackfillOutcome = Readonly<{ pages: number; delivered: number; complete: boolean }>;

const GMAIL_SEARCH_LABEL: Readonly<Record<string, string>> = { SPAM: 'spam', TRASH: 'trash', DRAFT: 'drafts', SENT: 'sent' };
// Backfill and bulk reads run on the role BACKFILL_MODEL_ROLE names; which model fills it is config, not code (open with the owner).
export const BACKFILL_MODEL_ROLE = 'backfill' as const;
export const runBackfill = async (params: BackfillParams, step: BackfillStep, deps: BackfillDeps): Promise<BackfillOutcome> => {
  const from = params.connected_at - BACKFILL_DAYS[params.kind] * 86_400_000;
  let token: string | undefined, pages = 0, delivered = 0;
  for (; pages < BACKFILL_MAX_PAGES; ) {
    const current = token;
    const result = await step.do(`${params.kind}-page-${pages}`, async () => {
      if (params.kind === 'mail') {
        const page = await deps.mailPage(`after:${Math.floor(from / 1000)} ${NOT_A_MAIL_FACT.map(label => `-in:${GMAIL_SEARCH_LABEL[label] ?? label.toLowerCase()}`).join(' ')}`, BACKFILL_MAIL_PAGE, current);
        const added = await deps.deliver(params.do_name, page.items.map(item => mailFact(params, item)));
        await deps.deliver(params.do_name, [progress(params, pages, page.items.length)]);
        return { next: page.next, added };
      }
      const page = await deps.calendarPage(from, params.connected_at + BACKFILL_CALENDAR_AHEAD_DAYS * 86_400_000, current);
      const added = await deps.deliver(params.do_name, page.items.map(item => calendarFact(params, item)));
      await deps.deliver(params.do_name, [progress(params, pages, page.items.length)]);
      return { next: page.next, added };
    });
    pages += 1;
    delivered += result.added;
    if (!result.next) {
      await step.do(`${params.kind}-finished`, () => deps.deliver(params.do_name, [onboardingFact(params.kind, `${params.account.toLowerCase()}`, params.connected_at, { event: 'finished', outcome: 'done', count: delivered }, params.trace_id)]));
      return { pages, delivered, complete: true };
    }
    token = result.next;
  }
  return { pages, delivered, complete: false };
};
