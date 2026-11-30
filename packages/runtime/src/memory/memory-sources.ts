import type { InboxFact } from '@waldo/contracts';
import { localIso } from '../channels/reminders';
import { MAIL_WEIGHT_MAX_MINUTES } from '@waldo/contracts';
import type { MailWeightBook } from '../inbox/mail-weight';
import type { InboxPort } from '../inbox/store';
import type { JobBook, JobRow } from '../tasks/jobs';
import { taskBrief } from '../tasks/jobs';
import { enqueueMachine, type MachineEnqueued, type MachineHandler } from '../tasks/machine';
import { applyClaimOps, applySourceRevisions, knownPeople, knownPeopleBlock, OUTSIDE_REF, SOURCE_MEMORY_INSTRUCTION, SOURCE_PEOPLE_RULE, SOURCE_REVISE_RULE, sourceClaimOps, sourceUpdatesInput, withoutHealthClaims, type ClaimStore } from './claims';
import { MEMORY_PASS_CHUNK_ATTEMPTS, MEMORY_PASS_CHUNKS_PER_NIGHT, MEMORY_PASS_PROPOSAL } from './memory-pass';
import { outsideView } from './outside-view';
import { fromAddress } from './people';

// The nightly read of what arrived in mail and calendar, as a worker's job, beside the pass over the conversation. The facts
// are outside content, so this job is its own: it adds (claims.sourceClaimOps), each grounded against the one fact it quotes
// and written as a note learned from outside content, and it revises or ends Waldo's own entries on what a fact shows
// (claims.applySourceRevisions); the owner's entries are never changed here. The job holds only the facts' sequence numbers; their words are
// read from the inbox at each attempt and again at the apply, each time without a fact that carries a topic a forget still
// holds, so a forget between the two still holds. The mark is an inbox sequence number and moves only once the facts are
// applied. A first run starts at what arrived in the last day. The first-connect backfill is passed over: the first
// constellation reads it, and its facts are known by the trace they share with the backfill's onboarding page facts.
// With weighMail on, the worker also estimates, in minutes, the work each mail asks of the owner (Weight's mail input,
// inbox/mail-weight.ts), for mail the loop left unweighed; those estimates are written as Waldo's, never over a row that
// already holds one.
export const MEMORY_SOURCES_THROUGH_KEY = 'memory_sources_through_v1';
const RUNS_KEY = 'memory_sources_runs_v1';
const DEADLINE_MS = 30 * 60_000;
const MAX_ROUNDS = 12;
const DAY_MS = 24 * 60 * 60_000;
const PAGE = 200;
// The characters of fact lines one job reads; whole facts only, so a first fact over it still goes alone.
const CHUNK_CHARS = 40_000;
// A chunk scans at most this many facts, so a long stretch of other kinds (device, weather) moves the mark in bounded steps.
const SCAN_MAX = 2_000;
const FACT = 'fact:';

type Kv = Pick<SyncKvStorage, 'get' | 'put'>;
type Runs = Readonly<{ night: string; started: number; through: number; attempts: number }>;
type Source = InboxFact & Readonly<{ body: Extract<InboxFact['body'], { kind: 'mail' | 'calendar' }> }>;
const isSource = (fact: ReturnType<InboxPort['get']>): fact is Source => !!fact && fact.body !== null && (fact.body.kind === 'mail' || fact.body.kind === 'calendar');

// One fact as the worker reads it, stamped with the owner's local time; a mail carries its number for weigh.
const line = (fact: Source, timezone: string): string => {
  const at = `[${localIso(fact.occurred_at || fact.received_at, timezone)}]`, body = fact.body;
  if (body.kind === 'mail') return `#${fact.seq} ${at} Mail from ${body.from}: ${body.subject}${body.first_lines ? ` — ${body.first_lines}` : ''}`;
  const was = body.previous_starts_at ? ` (was ${body.previous_starts_at})` : '';
  return `${at} Calendar ${body.change}: ${body.title}${body.starts_at ? ` at ${body.starts_at}` : ''}${was}`;
};
// What a note learned from one fact is stored as having come from: the sender and day of a mail, the day of a calendar change.
// The sender is outside text shown in a bracketed tag, so it keeps no bracket or control character.
const factRef = (fact: Source, timezone: string): string => {
  const day = localIso(fact.occurred_at || fact.received_at, timezone).slice(0, 10);
  if (fact.body.kind === 'calendar') return `${OUTSIDE_REF}calendar change, ${day}`;
  const from = fact.body.from.replace(/[[\]\p{Cc}]+/gu, ' ').replace(/ +/g, ' ').trim().slice(0, 120);
  return `${OUTSIDE_REF}${from ? `mail from ${from}` : 'mail'}, ${day}`;
};

// The first fact that arrived in the last day: arrival order is sequence order, so a binary search over received_at.
const firstSince = (inbox: Pick<InboxPort, 'get' | 'latest'>, since: number): number => {
  let low = 1, high = inbox.latest() + 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2), fact = inbox.get(mid);
    if (fact && fact.received_at >= since) high = mid; else low = mid + 1;
  }
  return low - 1;
};

const seqsOf = (row: JobRow): readonly number[] => (taskBrief(row).machine?.refs ?? []).flatMap(ref => ref.startsWith(FACT) ? [Number(ref.slice(FACT.length))] : []).filter(Number.isSafeInteger);
const kept = (inbox: Pick<InboxPort, 'get'>, seqs: readonly number[], held: (text: string) => boolean, timezone: string) =>
  seqs.flatMap(seq => { const fact = inbox.get(seq); return isSource(fact) ? [{ seq, fact, text: line(fact, timezone) }] : []; }).filter(each => !held(each.text));

export type MemorySourcesStartDeps = Readonly<{ book: JobBook; kv: Kv; inbox: Pick<InboxPort, 'listSince' | 'get' | 'latest' | 'tracedBy'>; now: number; night: string; timezone: string; surface: string; held: readonly string[]; heldText(text: string): boolean; people: boolean; weighMail?: boolean }>;
export type MemorySourcesStart = MachineEnqueued | Readonly<{ code: 'quiet' | 'night_capped' }> | Readonly<{ code: 'skipped'; facts: number }>;

const WEIGH_RULE = `For each mail (#N), estimate the minutes of the owner's work it asks, 0 to ${MAIL_WEIGHT_MAX_MINUTES}: who sent it, any deadline, how fast they usually answer such mail, what they push back on. 0 for mail that asks nothing. List them in weigh as { fact: N, minutes, reason, due_at? }, reason in a few words.`;
type Weigh = Readonly<{ fact: number; minutes: number; reason: string; due_at?: number }>;
// The worker's estimates that name a mail this job read, with whole minutes in range and a reason; anything else is dropped.
const weighsOf = (proposal: Record<string, unknown>, mails: ReadonlyMap<number, Source>): readonly Weigh[] =>
  (Array.isArray(proposal.weigh) ? proposal.weigh as unknown[] : []).flatMap(entry => {
    const { fact, minutes, reason, due_at } = (entry ?? {}) as Record<string, unknown>;
    const due = typeof due_at === 'string' ? Date.parse(due_at) : Number.NaN;
    return typeof fact === 'number' && mails.has(fact) && Number.isInteger(minutes) && (minutes as number) >= 0 && (minutes as number) <= MAIL_WEIGHT_MAX_MINUTES
      && typeof reason === 'string' && reason.trim() ? [{ fact, minutes: minutes as number, reason: reason.trim().slice(0, 200), ...(Number.isFinite(due) ? { due_at: due } : {}) }] : [];
  });

export const startMemorySources = (deps: MemorySourcesStartDeps): MemorySourcesStart => {
  const stored = deps.kv.get<number>(MEMORY_SOURCES_THROUGH_KEY);
  const mark = stored ?? firstSince(deps.inbox, deps.now - DAY_MS);
  if (stored === undefined) deps.kv.put(MEMORY_SOURCES_THROUGH_KEY, mark);
  // Whole facts after the mark, mail and calendar only, until the chunk's size; a held fact is passed over, never read.
  const chunk: number[] = [];
  let cursor = mark, scanned = 0, size = 0, full = false;
  while (!full && scanned < SCAN_MAX) {
    const page = deps.inbox.listSince(cursor, PAGE);
    if (!page.facts.length) break;
    for (const fact of page.facts) {
      scanned += 1;
      const backfill = fact.trace_id !== null && deps.inbox.tracedBy('onboarding', fact.trace_id);
      if (isSource(fact) && !backfill) {
        const text = line(fact, deps.timezone);
        if (chunk.length && size + text.length + 1 > CHUNK_CHARS) { full = true; break; }
        if (!deps.heldText(text)) { chunk.push(fact.seq); size += text.length + 1; }
      }
      cursor = fact.seq;
    }
    if (page.next === null) break;
  }
  if (!chunk.length) {
    if (cursor > mark) deps.kv.put(MEMORY_SOURCES_THROUGH_KEY, cursor);
    return { code: 'quiet' };
  }
  const runs = deps.kv.get<Runs>(RUNS_KEY);
  const started = runs?.night === deps.night ? runs.started : 0;
  if (started >= MEMORY_PASS_CHUNKS_PER_NIGHT) return { code: 'night_capped' };
  const attempts = runs?.through === mark ? runs.attempts : 0;
  if (attempts >= MEMORY_PASS_CHUNK_ATTEMPTS) {
    const past = chunk.at(-1)!;
    deps.kv.put(MEMORY_SOURCES_THROUGH_KEY, past);
    deps.kv.put(RUNS_KEY, { night: deps.night, started, through: past, attempts: 0 } satisfies Runs);
    return { code: 'skipped', facts: chunk.length };
  }
  const goal = [SOURCE_MEMORY_INSTRUCTION, SOURCE_REVISE_RULE, ...(deps.people ? [SOURCE_PEOPLE_RULE] : []), ...(deps.weighMail ? [WEIGH_RULE] : []),
    'The changes and Waldo\'s memory are in the memory section of this brief; read more of the memory with read_memory.'].join('\n');
  const made = enqueueMachine(deps.book, {
    job: 'memory_sources', scope: 'owner', key: `machine:memory_sources:${mark}:${attempts}`, surface: deps.surface, effort: 'deep',
    text: { title: 'Learning from today\'s mail and calendar', goal, done_when: `Finish with one ${MEMORY_PASS_PROPOSAL} proposal whose args hold add, the claims to add (empty when nothing should stay), revise and retire for Waldo's own entries a change moved on or ended${deps.weighMail ? ', and weigh, your minutes for each mail' : ''}.` },
    items: chunk.map(seq => ({ ref: `${FACT}${seq}`, detail: 'a mail or calendar change' })),
    now: deps.now, deadlineAt: deps.now + DEADLINE_MS, maxRounds: MAX_ROUNDS,
  }, deps.held);
  if (made.code === 'enqueued') deps.kv.put(RUNS_KEY, { night: deps.night, started: started + 1, through: mark, attempts: attempts + 1 } satisfies Runs);
  return made;
};

export type MemorySourcesViewDeps = Readonly<{ inbox: Pick<InboxPort, 'get'>; held(): (text: string) => boolean; timezone: string; visible(): ClaimStore; health: boolean; people: boolean }>;
// What the worker reads at each attempt: the facts its job names, minus those a forget holds, beside the memory an
// outside-content pass may see.
export const memorySourcesBrief = (deps: MemorySourcesViewDeps, row: JobRow): string => {
  const facts = kept(deps.inbox, seqsOf(row), deps.held(), deps.timezone);
  const memory = deps.visible();
  const input = sourceUpdatesInput(outsideView(memory), facts.map(each => each.text).join('\n'), deps.health);
  return deps.people ? `${input}\n\n${knownPeopleBlock(memory)}` : input;
};

export type MemorySourcesApplierDeps = Readonly<{
  claims: ClaimStore; kv: Kv; inbox: Pick<InboxPort, 'get' | 'listSince'>; held(): (text: string) => boolean; timezone: string;
  now(): number; transaction<T>(work: () => T): T; health(): boolean; people(): boolean;
  // Weight's mail record, when the night weighs mail.
  weights?: MailWeightBook;
  // After each apply: more is true while facts wait behind the mark (the caller starts the next chunk), false once read.
  after(more: boolean): void;
  log(detail: string): void;
}>;

export const memorySourcesApplier = (deps: MemorySourcesApplierDeps): MachineHandler => ({
  decidesOnEmpty: true,
  apply: async (row, result, io) => {
    const proposal = result.proposals.filter(each => each.tool === MEMORY_PASS_PROPOSAL).at(-1)?.args;
    const valid = proposal !== null && typeof proposal === 'object' && !Array.isArray(proposal);
    const outcome = deps.transaction(() => {
      // Facts already behind the mark were applied by an earlier job over them.
      const mark = deps.kv.get<number>(MEMORY_SOURCES_THROUGH_KEY) ?? 0;
      const seqs = seqsOf(row).filter(seq => seq > mark);
      const facts = kept(deps.inbox, seqs, deps.held(), deps.timezone);
      let detail = 'no ops';
      if (valid && facts.length) {
        const added = sourceClaimOps(JSON.stringify(proposal));
        const ops = deps.health() ? added : withoutHealthClaims(added);
        const people = deps.people();
        // The new mail this job read: whom each came from, and when.
        const heard = people ? facts.flatMap(({ fact }) => {
          const address = fact.body.kind === 'mail' ? fromAddress(fact.body.from) : null;
          return address ? [{ address, at: new Date(fact.occurred_at || fact.received_at).toISOString() }] : [];
        }) : [];
        const scope = people ? { refs: new Set(knownPeople(deps.claims).map(person => person.id)), addresses: new Set(heard.map(mail => mail.address)) } : undefined;
        const shared = facts.map(each => each.text).join('\n');
        const grounding = { shared, outside: true, sharedParts: facts.map(each => ({ ref: factRef(each.fact, deps.timezone), text: each.text })) };
        const at = new Date(deps.now()).toISOString();
        detail = applyClaimOps(deps.claims, ops, at, 'outside content, the night\'s read of mail and calendar', undefined, grounding, false, undefined, undefined, undefined, scope);
        const changed = applySourceRevisions(deps.claims, proposal as Record<string, unknown>, at, grounding, deps.health());
        detail = `${detail} revised${changed.revised} retired${changed.retired}`;
        for (const mail of heard) deps.claims.people.heardFrom(mail.address, mail.at);
        const weights = deps.weights;
        if (weights) {
          const mails = new Map(facts.flatMap(({ seq, fact }) => fact.body.kind === 'mail' ? [[seq, fact] as const] : []));
          let weighed = 0;
          for (const entry of weighsOf(proposal as Record<string, unknown>, mails)) {
            const fact = mails.get(entry.fact)!, body = fact.body as Extract<Source['body'], { kind: 'mail' }>;
            if (weights.weighed(body.account, body.message_id)) continue;
            weights.weigh({ account: body.account, message_id: body.message_id, thread_id: body.thread_id, received_at: fact.occurred_at || fact.received_at,
              minutes: entry.minutes, reason: entry.reason, by: 'waldo', ...(entry.due_at === undefined ? {} : { due_at: entry.due_at }) }, deps.timezone);
            weighed += 1;
          }
          detail = `${detail} weighed${weighed}`;
        }
      }
      const last = seqs.at(-1);
      if (last !== undefined && last > mark) deps.kv.put(MEMORY_SOURCES_THROUGH_KEY, last);
      const runs = deps.kv.get<Runs>(RUNS_KEY);
      if (runs) deps.kv.put(RUNS_KEY, { ...runs, attempts: 0 } satisfies Runs);
      io.settle();
      return { detail, more: deps.inbox.listSince(deps.kv.get<number>(MEMORY_SOURCES_THROUGH_KEY) ?? 0, 1).facts.length > 0 };
    });
    deps.log(outcome.detail);
    deps.after(outcome.more);
    return 'skipped';
  },
});
