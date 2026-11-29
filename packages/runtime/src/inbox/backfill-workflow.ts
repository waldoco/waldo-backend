import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { InboxFactInput } from '@waldo/contracts';
import { runBackfill, type BackfillDeps, type BackfillParams, type CalendarBackfillItem } from './backfill';
import type { MailItem } from '../connectors/google';
import { withSwitches } from '../switches';

// The backfill as a Cloudflare Workflow (binding BACKFILL, class BackfillWorkflow in lazy-entry.ts). The Workflow holds no Google
// credentials and writes no memory: every page is read and every fact appended by the owner's Durable Object, which
// already holds the account's access (OwnerDO.backfillMailPage, backfillCalendarPage, appendFacts, added by lane B).
// Started by the brain with create({ id: await backfillInstanceId(params), params }); a second start with the same id is
// refused by Workflows, so one owner, account and kind is backfilled once.
type Page<T> = Readonly<{ items: readonly T[]; next: string | null }>;
type OwnerBackfillStub = Readonly<{
  backfillMailPage?(account: string, query: string, limit: number, pageToken?: string): Promise<Page<MailItem & Readonly<{ labels?: readonly string[] }>>>;
  backfillCalendarPage?(account: string, from: number, to: number, pageToken?: string): Promise<Page<CalendarBackfillItem>>;
  appendFacts?(facts: readonly InboxFactInput[]): Promise<number>;
}>;
export type BackfillEnv = Readonly<{ OWNER_DO?: Readonly<{ idFromName(name: string): unknown; get(id: unknown): unknown }> }>;

export const backfillDepsFromEnv = (env: BackfillEnv, params: BackfillParams): BackfillDeps => {
  if (!env.OWNER_DO) throw new Error('owner objects unavailable');
  const stub = env.OWNER_DO.get(env.OWNER_DO.idFromName(params.do_name)) as OwnerBackfillStub;
  const need = <T>(method: T | undefined, name: string): T => { if (!method) throw new Error(`owner object lacks ${name}`); return method; };
  return {
    mailPage: (query, limit, pageToken) => need(stub.backfillMailPage, 'backfillMailPage').call(stub, params.account, query, limit, pageToken),
    calendarPage: (from, to, pageToken) => need(stub.backfillCalendarPage, 'backfillCalendarPage').call(stub, params.account, from, to, pageToken),
    deliver: (_doName, facts) => need(stub.appendFacts, 'appendFacts').call(stub, facts),
  };
};

// The class itself is lazy-entry.ts's BackfillWorkflow, which loads this module on first run (startup imports stay minimal).
export const runBackfillWorkflow = (env: BackfillEnv, event: WorkflowEvent<BackfillParams>, step: WorkflowStep) =>
  runBackfill(event.payload, step, backfillDepsFromEnv(withSwitches(env), event.payload));
