import { armMemoryReview, reviewOf, type MemoryReview } from '../memory/review-timers';
import { ClosedRunError, type RunEffectScope } from '../channels/run-effect-scope';
import { INWARD_RECEIPTS_HEADER } from '../conversation/inward-receipts';
import type { LifeView } from '../memory/life-view';
import { MODEL_CONTEXT_SPECS, type EndRunArgs, type ModelName, type ReasoningEffort, type RunTimer } from '@waldo/contracts';
import { fitsPromptBudget, jobPromptChars } from '../prompt/fit-prompt';
import { OversizeError } from '../llm/call-ceiling';
import { runMomentText, runStandingText, whatsAhead, type InventoryLine } from '../prompt/run-context';
import { mailWaitFact } from './mail-wait';
import { BEAT_PREFIX, FACTS_MERGE_MS, LOOP_DUE_PREFIX, localDay, loopDueId, placeBeat, rezoneBaseline, seedBaseline, syncLoopDueWakes, zonedMinute, type BaselineTimes, type DueLoop, type LoopJob, type LoopJobs } from './loop-jobs';
import { LOOP_RECORD_PREFIX, type InboxFact, type InboxPort, type OutboxPort, type ToldTodayPort } from './loop-ports';
import { outcomeOfEnd, type RunOutcome } from './outcome';
import { CHECK_UP_PREFIX, checkUpMaySpeak, syncCheckUpWakes, type CheckUpBook } from '../channels/check-ups';
import type { RunLease } from './run-lease';
import type { RunBook } from '../channels/background-runs';
import { lazyDosingFence, type DosingCheck } from '../delivery-gate/dosing-fence';
import { withCrisisLine, type CrisisPort } from '../delivery-gate/crisis-line';
import type { RoundInput } from '../conversation/tool-rounds';
import type { LoopCheckpoints } from './loop-checkpoint';
import type { LineBook } from './loop-run';
import { PEOPLE_PASS_DELAY_MS, PEOPLE_PASS_ID, PEOPLE_PASS_NOTE, runReadOutside, type NotePassInput } from '../memory/owner-note';

// One alarm pass of the brain's timed runs. Each due job is one plain loop run over the same context every run
// gets (prompt/run-context.ts); the model's outcome decides what happens. Code keeps only fences: one run at a time (the
// lease), the owner's own quiet hours (a message queued for when they end, never dropped; the run itself goes ahead), and a
// loop breaker on timers.

export const INBOX_PAGE = 50;
// The job-prompt seam (owner-turn) cuts the middle of any job text over jobPromptChars. A run sizes its page under that for
// the model that runs it, so new facts are paged, never cut; a runner that names no model gets the smallest on the roster.
export const RUN_CONTEXT_CAP = Math.min(...(Object.keys(MODEL_CONTEXT_SPECS) as ModelName[]).map(jobPromptChars));
// A loop run's trace starts with this, and a task the run starts carries that trace as its origin (tasks/brain.ts).
export const LOOP_TRACE_PREFIX = 'loop_';
// A timer the model sets runs no sooner than this: the breaker that keeps a run from re-waking itself in a tight loop.
export const MIN_TIMER_MS = 5 * 60_000;
// The note pass gets its own deadline after the run, so a run that used its time still leaves its note.
const NOTE_PASS_MS = 2 * 60_000;
const BRIEF_PREFIX = 'baseline:brief:';
export const BRIEF_OFF_REASON = 'the owner turned the daily Brief off';
export const CHECK_UPS_OFF_REASON = 'the owner turned check-ups off for this event';
export const UNREACHED = 'No surface reaches the owner right now: no app, chat or message channel is linked. Read, learn and act as usual; anything you say, and any reminder or standing order of theirs that comes due, is kept, and you will see it again once a surface returns, to send or let go.';
const UNREACHED_REASON = 'no surface reaches the owner';
const BRIEF_OFF_NOTE = 'The owner turned the daily Brief off: read and learn as usual; any message this run decides is held, not sent.';
const BRIEF_OFF_IN_RUN = 'The owner turned the daily Brief off: say nothing on the Brief\'s account; speak only for what else is due.';
const CARRY_ON = 'You are carrying on an earlier run of yours whose card the owner has now decided. Its tool calls and their results follow, the card\'s call answered with what the owner decided and what came of it. Finish that work from there; do not do again what it already did.';

export type OneLoopDeps = Readonly<{
  jobs: LoopJobs; lease: RunLease; inbox: InboxPort; told: ToldTodayPort; outbox: OutboxPort; life: LifeView;
  // The model the run goes to, which sizes its page of new facts.
  model?: ModelName;
  now: () => number; zone: () => string; baseline?: () => BaselineTimes;
  // The owner's check-ups: each calendar event ending soon wakes a run half an hour after it ends (check-ups.ts
  // syncCheckUpWakes); the owner's settings decide only whether that run may speak.
  checkUps?: Readonly<{ book: CheckUpBook }>;
  // The owner's open loops, whose due times wake runs (loop-jobs.ts syncLoopDueWakes).
  openLoops?: () => readonly DueLoop[];
  localNow: (at: number) => string;
  notes: () => string;
  // MEMORY_FILES: the memory files section (memory/memory-files-context), standing first in the run and in place of the notes;
  // '' when the host put it in the cached system text; undefined while the switch is off.
  files?: () => string | undefined;
  standingFacts: () => Promise<readonly string[]>;
  inventory: () => readonly InventoryLine[] | Promise<readonly InventoryLine[]>;
  // The owner's activity list (the app's Patrol): each run is one row with when it started and ended and how it settled.
  runs?: Pick<RunBook, 'start' | 'finish'>;
  // More of what's ahead the host knows without a read (reminders set, cards waiting on the owner), one pointer per line.
  ahead?: () => readonly string[] | Promise<readonly string[]>;
  // The owner's own settings, fences in code on when Waldo speaks: follow-ups on (their no to unasked messages), read before
  // anything a run decided goes out, and their quiet hours (the epoch ms they end, or null when it is not quiet now), read
  // before anything goes out. Both hold only the message, never the run.
  consent: () => boolean;
  quietUntil: () => number | null;
  // The owner's daily_brief switch: off, the day's Brief still runs, so Waldo reads and learns, and only its message is held.
  briefOff?: () => boolean;
  // Changes the run made with no card (UNDOABLE_INWARD) are never left untold: lines a run made and did not say wait in the
  // untold book and ride the next message.
  madeLines?: (trace: string) => readonly string[];
  untold?: LineBook;
  // Whether any surface (the app, a chat or a message channel) reaches the owner now. Unreached, the run still runs and is told
  // so, and what it would say is kept in `unsent`; the first run once a surface returns is shown it, to send or let go.
  reached?: () => boolean;
  unsent?: LineBook;
  // One log line as each run starts: what started it (its job's kind) and what held it, if anything. A log line only.
  started?(line: LoopRunStart): void;
  // The run's end_run call, or null when it closed without one.
  run: (trace: string, text: string, scope: RunEffectScope) => Promise<EndRunArgs | null>;
  record: (row: OutcomeRow) => void;
  newId: () => string;
  runMs?: number;
  // A run the run or the ingress classifier judged to be about self-harm or a medical emergency gets one fixed safety line
  // with the owner's country number appended at delivery; locale is the phone's, used when the zone names no country.
  crisis?: CrisisPort;
  // The owner's own stored medicine labels, which may be repeated as they said them (dosing-fence.ts). They are read only when a
  // message holds an otherwise unexplained amount, and a failed read keeps it blocked.
  medicineLabels?: () => Promise<readonly string[]>;
  locale?: () => string | null;
  // Starts the memory upkeep a life_review row names when it comes due: the nightly pass or the weekly review
  // (memory/review-timers.ts); absent, none is armed.
  // The weekly review starts with the run's inventory of what exists, as every run does.
  lifeReview?: (which: MemoryReview, inventory?: readonly InventoryLine[]) => Promise<void>;
  // Runs that ended with a card waiting, kept so the run after the owner decides carries on from them (tasks/loop-checkpoint.ts).
  checkpoints?: Pick<LoopCheckpoints, 'save' | 'take' | 'drop'>;
  // The effort a loop run asks for when Waldo has set none, shown to the run beside the one it set; absent, the run is told
  // only that it runs at the model's default.
  defaultEffort?: () => ReasoningEffort | undefined;
  // The note pass (memory/owner-note.ts): after the run, still under its lease, the model brings the profile up to date from
  // what the run was shown and did. It never throws: a pass that fails logs itself and the run stands as settled.
  notePass?: (input: NotePassInput, scope: RunEffectScope) => Promise<void>;
}>;
export type LoopRunStart = Readonly<{ event: 'loop_run_start'; trace: string; trigger: 'facts' | 'timer' | 'baseline' | 'beat'; held: 'owner' | 'wake' | 'breaker' | null; until?: string }>;
// trigger and fact_kinds say what started the run and what it was shown, for the run's cost line (owner-do run_cost).
export type OutcomeRow = Readonly<{ trace: string; job: string; at: number; outcome: RunOutcome['outcome'] | 'held_quiet' | 'held_consent' | 'held_unreached' | 'fenced' | 'failed'; reason: string | null; facts: number; ingress_traces?: readonly string[]; fact_ids?: readonly string[]; trigger?: LoopRunStart['trigger']; fact_kinds?: Readonly<Partial<Record<InboxFact['kind'], number>>> }>;

// When the owner's quiet hours (wall-clock HH:MM in their zone) end, if it is quiet now; null otherwise.
export const quietEndsAt = (start: string | null, end: string | null, now: number, zone: string): number | null => {
  if (!start || !end || start === end) return null;
  const day = localDay(now, zone), minute = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  const quiet = start < end ? clock >= start && clock < end : clock >= start || clock < end;
  if (!quiet) return null;
  const today = zonedMinute(day, minute(end), zone);
  return today > now ? today : zonedMinute(localDay(zonedMinute(day, 36 * 60, zone), zone), minute(end), zone);
};

const epochOf = (local: string, zone: string) => zonedMinute(local.slice(0, 10), Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16)), zone);

const applyTimers = async (deps: OneLoopDeps, timers: readonly RunTimer[], jobId: string) => {
  const floor = deps.now() + MIN_TIMER_MS;
  for (const [index, timer] of timers.entries()) {
    if (timer.op === 'skip') { await deps.jobs.skip(timer.id, timer.reason, 'model'); continue; }
    if (timer.op === 'rhythm') { deps.jobs.setRhythm({ day_minutes: timer.day_minutes, night_minutes: timer.night_minutes }); continue; }
    if (timer.op === 'facts_spacing') { deps.jobs.setFactsSpacing(timer.minutes); continue; }
    if (timer.op === 'effort') { deps.jobs.setEffort(timer.level); continue; }
    if (timer.op === 'mail_wait') { deps.jobs.setMailWait({ labels: timer.labels, senders: timer.senders, owner_mail_actions: timer.owner_mail_actions === true }); continue; }
    const at = Math.max(floor, epochOf(timer.at, deps.zone()));
    if (timer.op === 'move') await deps.jobs.move(timer.id, at, 'model');
    else await deps.jobs.arm({ id: `follow_up:${jobId}:${index}`, kind: 'follow_up', due_at: at, note: timer.note, set_by: 'model', ...(timer.effort ? { effort: timer.effort } : {}) });
  }
};

// The spacing the model set, so it can see it before changing it.
const spacingFact = (minutes: number) => minutes === 0
  ? 'Facts spacing: 0 minutes. The next new fact wakes a run within about two minutes (timers op "facts_spacing").'
  : `Facts spacing: ${minutes} minutes. A new fact that comes within ${minutes} minutes of a run's start waits until then and is read with the others that came meanwhile; the first after a quiet spell wakes a run within about two minutes (timers op "facts_spacing").`;

// The effort runs ask for, so Waldo sees it before changing it.
const effortFact = (set: ReasoningEffort | null, fallback: ReasoningEffort | undefined) => set
  ? `Run effort: ${set}, as you set it (timers op "effort").`
  : fallback ? `Run effort: ${fallback}, the default (timers op "effort").` : 'Run effort: the model\'s default (timers op "effort").';

// Changes made with no card that no message has carried yet, a run fenced after making them among them: the run sees them,
// so it does not make one again, and they ride under its next message.
const untoldFact = (deps: OneLoopDeps): readonly string[] => {
  const owed = deps.untold?.read() ?? [];
  return owed.length ? [`Changes you made that the owner has not been told yet; they go under your next message:\n${owed.map(entry => `- ${entry.line}`).join('\n')}`] : [];
};
// Each kept line says when it was written or came due and who set it (owner-do keepUnreached, and runJob's hold below).
const unsentFact = (kept: readonly Readonly<{ line: string }>[]): readonly string[] => kept.length
  ? [`While no surface reached the owner these were kept, not sent. Each says when it was written or came due, and who set it. Anything the owner set or asked for is theirs: send it now if it still matters, and if you let one go, say in what you send now that you could not reach them when it came due. Your own messages: send what still matters now, or let them go:\n${kept.map(entry => `---\n${entry.line}`).join('\n')}\n---`] : [];

// Every key a run writes is the job's own, so a pass that dies after speaking and is claimed again sends nothing twice and
// sets no timer twice: the outbox dedupes the message, and arm() keeps the first row of an id.
export const runJob = async (deps: OneLoopDeps, job: LoopJob): Promise<OutcomeRow['outcome']> => {
  const trace = `${LOOP_TRACE_PREFIX}${deps.newId()}`;
  const at = deps.now(), zone = deps.zone();
  const trigger: LoopRunStart['trigger'] = job.id.startsWith(BEAT_PREFIX) ? 'beat' : job.kind === 'facts' || job.kind === 'baseline' ? job.kind : 'timer';
  const early = (outcome: OutcomeRow['outcome'], reason: string): OutcomeRow => ({ trace, job: job.id, at, outcome, reason, facts: 0, trigger });
  // A run already holds the lease, or the loop breaker is tripped: this one waits a minute and is tried again.
  const got = deps.lease.acquire('wake', trace);
  const waits = !got.ok ? deps.now() + 60_000 : null;
  deps.started?.({ event: 'loop_run_start', trace, trigger,
    held: !got.ok ? got.held : null, ...(waits === null ? {} : { until: new Date(waits).toISOString() }) });
  if (waits !== null) { await deps.jobs.postpone(job.id, waits); return 'fenced'; }
  // Every other row whose time has come joins this run (memory upkeep is a worker's, not a run): one moment is one run, which
  // reads each note and settles each row, instead of a run per row each blind to what the one before it just said. A facts run
  // still waiting out its spacing joins too: this run reads those facts.
  const dueNow = deps.jobs.dueBy(at), waitingFacts = deps.jobs.armedWith('facts:').filter(id => !dueNow.some(row => row.id === id)).map(id => deps.jobs.get(id)!);
  const joined = [...dueNow, ...waitingFacts].filter(other => other.id !== job.id && other.kind !== 'life_review');
  const dueRows = [job, ...joined];
  const page = await deps.inbox.since(deps.lease.cursor(), INBOX_PAGE);
  const files = deps.files?.();
  const inventory = await deps.inventory();
  const briefOff = deps.briefOff?.() === true;
  const briefHeld = briefOff && dueRows.every(due => due.id.startsWith(BRIEF_PREFIX));
  // A run whose every row is a check-up the owner's settings keep quiet still verifies and records; only its message is held.
  const checkUps = deps.checkUps;
  const checkUpsHeld = checkUps !== undefined && dueRows.every(due => due.id.startsWith(CHECK_UP_PREFIX) && !checkUpMaySpeak(checkUps.book, due.id));
  const briefNote = briefOff && !briefHeld && dueRows.some(due => due.id.startsWith(BRIEF_PREFIX)) ? ` ${BRIEF_OFF_IN_RUN}` : '';
  const why = [briefHeld ? `${job.note} ${BRIEF_OFF_NOTE}` : job.note, ...joined.map(other => other.note)].join('\nAlso due now, in this run: ') + briefNote;
  const reached = deps.reached?.() ?? true, kept = reached ? deps.unsent?.read() ?? [] : [];
  const base = {
    now: at, zone, localNow: deps.localNow(at), why,
    goals: deps.life.goals(), notes: deps.notes(), lifeSummary: deps.life.summary(), ...(files === undefined ? {} : { files }),
    told: [...await deps.told.today(zone, at), ...(deps.outbox.pending?.() ?? []).map(send => ({ at: send.at, surface: 'the outbox, not delivered yet', kind: 'said' as const,
      words: send.deliverAt === undefined ? send.words : `(waits for the end of the owner's quiet hours) ${send.words}` }))],
    timers: deps.jobs.upcoming().filter(other => !dueRows.some(due => due.id === other.id)), standingFacts: [...await deps.standingFacts(), spacingFact(deps.jobs.factsSpacing()), mailWaitFact(deps.jobs.mailWait(), deps.jobs.rhythm()), effortFact(deps.jobs.effort(), deps.defaultEffort?.()), ...untoldFact(deps), ...(reached ? unsentFact(kept) : [UNREACHED])], inventory,
    ahead: whatsAhead({ now: at, zone, inventory, ...(deps.openLoops ? { loops: deps.openLoops() } : {}), extra: await deps.ahead?.() ?? [] }),
  };
  const standing = runStandingText(base);
  const contextFor = (shown: typeof page.facts) => runMomentText({ ...base, facts: shown,
    nextCursor: shown.length < page.facts.length || page.next !== null ? (shown.at(-1)?.id ?? deps.lease.cursor() ?? '0') : null });
  // A run whose card the owner has decided since it ended is carried on: this run starts from its rounds.
  const resumed = deps.checkpoints?.take() ?? null;
  const contextOf = (shown: typeof page.facts) => resumed ? `${contextFor(shown)}\n\n${CARRY_ON}` : contextFor(shown);
  let shown = page.facts, text = contextOf(shown);
  const cap = deps.model === undefined ? RUN_CONTEXT_CAP : jobPromptChars(deps.model);
  while (shown.length > 0 && !fitsPromptBudget(`${standing}\n\n${text}`, cap)) { shown = shown.slice(0, Math.floor(shown.length / 2)); text = contextOf(shown); }
  let cursor = shown.at(-1)?.id ?? deps.lease.cursor();
  // A run that reads past its page (whats_new_since) moves the cursor over what it read, when the read starts at or before
  // where the cursor stands: a read that jumps ahead skipped facts, which stay unread. Released only with a completed run.
  const readFacts = (from: number, through: number) => {
    const stands = cursor === null ? 0 : Number(cursor);
    if (Number.isSafeInteger(stands) && from <= stands && through > stands) cursor = String(through);
  };
  const row = (outcome: OutcomeRow['outcome'], reason: string | null): OutcomeRow => ({ trace, job: job.id, at, outcome, reason, facts: shown.length, fact_ids: shown.map(fact => fact.id), ingress_traces: shown.flatMap(fact => fact.trace_id ? [fact.trace_id] : []),
    trigger, fact_kinds: shown.reduce<Partial<Record<InboxFact['kind'], number>>>((kinds, fact) => ({ ...kinds, [fact.kind]: (kinds[fact.kind] ?? 0) + 1 }), {}) });
  // A run that throws is recorded and thrown on: the Scheduler retries it, quarantines it if it keeps failing, and re-arms
  // the alarm. A fenced run is placed again shortly instead.
  const failed = async (error: unknown, made: readonly string[] = deps.madeLines?.(trace) ?? []): Promise<OutcomeRow['outcome']> => {
    deps.lease.release(trace);
    if (made.length) deps.untold?.add(made);
    if (error instanceof ClosedRunError) {
      // Fenced by the owner's message: the job runs again shortly and the facts it was shown are read again.
      await deps.jobs.postpone(job.id, deps.now() + 60_000);
      deps.record(row('fenced', null));
      return 'fenced';
    }
    deps.record(row('failed', error instanceof Error ? error.name : null));
    throw error;
  };
  const effort = deps.jobs.runEffort(dueRows.map(due => due.id));
  let end: EndRunArgs | null;
  let ran: RoundInput[] = [];
  let flagged = resumed?.flagged === true;
  // A call over its model's window is tried again on half the page; the facts left out, and any the failed attempt read past
  // its page, are the next run's.
  for (;;) {
    ran = [...(resumed?.turns ?? [])];
    const carry = { ...(resumed ? { resume: resumed } : {}), ranTool: (round: RoundInput) => { ran.push(round); }, flagged: () => { flagged = true; } };
    try { end = await deps.run(trace, text, { ...deps.lease.scope(trace, at + (deps.runMs ?? 4 * 60_000)), readFacts, ...carry, standing, ...(effort ? { effort } : {}) }); break; }
    catch (error) {
      if (!(error instanceof OversizeError) || shown.length === 0) return failed(error);
      shown = shown.slice(0, Math.floor(shown.length / 2));
      text = contextOf(shown);
      cursor = shown.at(-1)?.id ?? deps.lease.cursor();
    }
  }
  // The run it carried on is done with; this run keeps its own rounds while a card it, or that run, raised still waits.
  if (resumed) deps.checkpoints?.drop(resumed.runRef);
  deps.checkpoints?.save(trace, ran, resumed?.refs ?? [], flagged);
  const made = deps.madeLines?.(trace) ?? [];
  const { outcome, words, timers, replies } = outcomeOfEnd(end);
  await applyTimers(deps, timers, job.id);
  let settled: OutcomeRow = row(outcome.outcome, outcome.outcome === 'silent' ? outcome.reason : outcome.outcome === 'defer' ? outcome.note : null);
  let told = false;
  let dose: DosingCheck;
  if (outcome.outcome === 'defer') {
    await deps.jobs.arm({ id: `defer:${job.id}`, kind: 'defer', due_at: Math.max(deps.now() + MIN_TIMER_MS, epochOf(outcome.until, zone)), note: outcome.note, set_by: 'model' });
  } else if (outcome.outcome === 'speak') {
    if (!deps.consent()) settled = row('held_consent', 'follow-ups off');
    else if (briefHeld) settled = row('held_consent', BRIEF_OFF_REASON);
    else if (checkUpsHeld) settled = row('held_consent', CHECK_UPS_OFF_REASON);
    else if ((dose = await lazyDosingFence([], deps.medicineLabels)(words)).blocked) {
      // One rewrite: a rewrite that still carries a dose is dropped with the reason on record, never sent and never re-armed.
      if (!job.id.startsWith('fenced:')) await deps.jobs.arm({ id: `fenced:${job.id}`, kind: 'follow_up', due_at: deps.now() + MIN_TIMER_MS, note: `Your message was not sent. ${dose.reason} The sentence: ${dose.sentence} You had written: ${words}`, set_by: 'model' });
      settled = row('fenced', 'dosing');
    } else if (!(deps.reached?.() ?? true)) {
      deps.unsent?.add([`Written ${deps.localNow(at)} (${zone}), Waldo's own message:\n${words}`]);
      settled = row('held_unreached', UNREACHED_REASON);
    } else {
      const owed = deps.untold?.read() ?? [];
      const lines = [...owed.map(entry => entry.line), ...made];
      const said = withCrisisLine(words, outcome.safety ?? deps.crisis?.crisisOf(trace) ?? null, zone, deps.locale?.() ?? null);
      const message = lines.length ? `${said}\n\n${[INWARD_RECEIPTS_HEADER, ...lines.map(line => `- ${line}`)].join('\n')}` : said;
      // In the owner's quiet hours the message waits in the outbox until they end.
      const quietEnds = deps.quietUntil();
      try { await deps.outbox.speak({ words: message, idempotencyKey: `${LOOP_RECORD_PREFIX}${job.id}`, runId: trace, ...(quietEnds === null ? {} : { deliverAt: quietEnds }),
        ...(replies?.length ? { replies } : {}), ...(job.id.startsWith(CHECK_UP_PREFIX) ? { checkUp: true as const } : {}) }); }
      catch (error) { return failed(error, made); }
      told = true;
      const through = owed.at(-1)?.seq;
      if (through !== undefined) deps.untold?.settle(through);
    }
  }
  if (!told && made.length) deps.untold?.add(made);
  if (deps.notePass) await deps.notePass({ trace, context: text, rounds: ran, end, outside: runReadOutside(shown.some(fact => fact.external === true), ran) }, deps.lease.scope(trace, deps.now() + NOTE_PASS_MS));
  for (const due of dueRows) deps.jobs.complete(due.id, settled.reason ?? undefined);
  // A run that read the facts starts the spacing for the ones behind it; a fenced or failed run read nothing.
  deps.jobs.ran(at);
  if (kept.length) deps.unsent?.settle(kept.at(-1)!.seq);
  deps.lease.release(trace, cursor);
  deps.record(settled);
  // A fact that came in while the run worked joined this run's own row, and a page the run could not show waits past its
  // cursor: either would sit unread until some later fact, so a facts run is placed for them. Facts that came in meanwhile wait
  // out the spacing like any; a backlog the run could not show is read next, in the merge window.
  const backlog = shown.length < page.facts.length || page.next !== null;
  if ((await deps.inbox.since(deps.lease.cursor(), 1)).facts.length > 0) await deps.jobs.factsArrived(backlog ? FACTS_MERGE_MS : undefined, 'inbox');
  return settled.outcome;
};

// The Patrol's line for a run: what woke it and how it settled, in the host's own words, never the model's.
const runLabel = (job: LoopJob): string => {
  if (job.id.startsWith(BEAT_PREFIX)) return 'Heartbeat';
  if (job.id.startsWith(LOOP_DUE_PREFIX)) return 'Open loop due';
  if (job.id.startsWith(CHECK_UP_PREFIX)) return 'Check-up';
  const slot = /^baseline:(brief|check_in|close):/.exec(job.id)?.[1];
  if (slot) return ({ brief: 'Brief', check_in: 'Check-in', close: 'Close' } as const)[slot as 'brief' | 'check_in' | 'close'];
  return ({ facts: 'New facts', follow_up: 'Follow-up', defer: 'Look again', baseline: 'Run', life_review: 'Memory review' } as const)[job.kind];
};
const SETTLED: Readonly<Record<OutcomeRow['outcome'], string>> = {
  speak: 'told the owner', act: 'acted, nothing to say', silent: 'nothing to say', defer: 'looks again later',
  held_quiet: 'message held for quiet hours', held_consent: 'message held by the owner\'s setting',
  held_unreached: 'message kept until a surface reaches the owner',
  fenced: 'paused for the owner\'s message; it runs again shortly', failed: 'did not finish; it is tried again',
};

// The executor for a `loop_run` schedule row. A row whose run already settled (done or skipped) does nothing, so a second
// firing of the same row is harmless.
export const runLoopTimer = async (deps: OneLoopDeps, id: string): Promise<OutcomeRow['outcome'] | null> => {
  const job = deps.jobs.get(id);
  if (job === null || job.status !== 'armed') return null;
  // A loop closed or re-dated since its wake was armed has no due moment left here; the wake is skipped, not run.
  if (id.startsWith(LOOP_DUE_PREFIX) && deps.openLoops && !deps.openLoops().some(loop => loop.due !== null && loopDueId({ id: loop.id, due: loop.due }) === id)) {
    await deps.jobs.skip(id, 'the loop was closed or re-dated', 'baseline');
    return null;
  }
  // Memory upkeep is a worker's, not a run of the brain: the row starts its job and arms the next one.
  if (job.kind === 'life_review') {
    const which = reviewOf(job.id) ?? 'week';
    // An inventory that cannot be built leaves the review to find its sources by tool; it still starts.
    const inventory = which === 'week' && deps.lifeReview ? await Promise.resolve().then(deps.inventory).catch(() => undefined) : undefined;
    if (deps.lifeReview) await deps.lifeReview(which, inventory);
    deps.jobs.complete(job.id);
    if (deps.lifeReview) await armMemoryReview(deps.jobs, which, deps.now(), deps.zone());
    return null;
  }
  // A facts run only mail woke has nothing left to read once a run has read the whole inbox (one that read the mail as it landed,
  // with whats_new_since): it ends unrun. Anything else that woke it (an answer, an edit) is not in the inbox, so it runs.
  if (job.kind === 'facts' && deps.jobs.wokeByInboxOnly(id) && (await deps.inbox.since(deps.lease.cursor(), 1)).facts.length === 0) {
    await deps.jobs.skip(id, 'a run already read its facts', 'baseline');
    return null;
  }
  // A beat that comes due beside another due run steps aside: that run looks in anyway, and the next beat moves out from it.
  // A beat Waldo placed itself always runs.
  if (id.startsWith(BEAT_PREFIX) && job.set_by !== 'model' && deps.jobs.upcoming().some(other => other.id !== id && other.due_at !== null && other.due_at <= deps.now())) {
    await placeBeat(deps.jobs, deps.now(), deps.zone(), deps.baseline?.());
    return null;
  }
  const run = deps.runs?.start(id.startsWith(BEAT_PREFIX) ? 'heartbeat' : 'loop', null);
  let outcome: OutcomeRow['outcome'];
  try { outcome = await runJob(deps, job); } catch (error) {
    if (run) deps.runs!.finish(run.id, 'failed', `${runLabel(job)}: did not finish; it is tried again`);
    throw error;
  }
  if (run) deps.runs!.finish(run.id, outcome === 'fenced' ? 'stopped' : 'completed', `${runLabel(job)}: ${SETTLED[outcome]}`);
  // Every run that settled moves the next heartbeat out by the rhythm; one placed again shortly (fenced, waiting) does not.
  if (outcome !== 'fenced') await placeBeat(deps.jobs, deps.now(), deps.zone(), deps.baseline?.());
  return outcome;
};

export const syncLoopDue = async (deps: Pick<OneLoopDeps, 'jobs' | 'now' | 'zone' | 'baseline' | 'openLoops' | 'checkUps'>): Promise<void> => {
  if (deps.openLoops) await syncLoopDueWakes(deps.jobs, deps.openLoops(), deps.now(), deps.zone(), deps.baseline?.());
  if (deps.checkUps) await syncCheckUpWakes(deps.jobs, deps.checkUps.book, deps.now(), deps.zone());
};

// Seeds the day's baseline, the heartbeat, the memory reviews, the one-time people pass and the open loops' due wakes; called on every alarm pass with the switch on,
// and idempotent.
export const seedLoop = async (deps: Pick<OneLoopDeps, 'jobs' | 'now' | 'zone' | 'baseline' | 'lifeReview' | 'openLoops' | 'checkUps'>): Promise<void> => {
  const zone = deps.zone(), was = deps.jobs.seededZone();
  if (was !== null && was !== zone) await rezoneBaseline(deps.jobs, deps.now(), was, zone);
  deps.jobs.setSeededZone(zone);
  await seedBaseline(deps.jobs, deps.now(), zone, deps.baseline?.());
  await placeBeat(deps.jobs, deps.now(), deps.zone(), deps.baseline?.(), true);
  if (deps.lifeReview) for (const which of ['night', 'week'] as const) await armMemoryReview(deps.jobs, which, deps.now(), deps.zone());
  await deps.jobs.arm({ id: PEOPLE_PASS_ID, kind: 'follow_up', due_at: deps.now() + PEOPLE_PASS_DELAY_MS, note: PEOPLE_PASS_NOTE, set_by: 'baseline' });
  await syncLoopDue(deps);
};
