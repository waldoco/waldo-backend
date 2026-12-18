import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ClosedRunError } from '../src/channels/run-effect-scope';
import { Scheduler } from '../src/scheduler/multiplexer';
import { productionDeps } from '../src/seams/deps';
import { BEAT_NOTE, BEAT_PREFIX, DEFAULT_FACTS_SPACING_MINUTES, loopJobs, seedBaseline, zonedMinute } from '../src/tasks/loop-jobs';
import { ensureSchema } from '../src/tracer/schema';
import { memoryInbox, memoryOutbox, memoryToldToday } from '../src/tasks/loop-ports';
import { ANTHROPIC_CLAUDE_SONNET_5_5_MODEL, toolNameSchema } from '@waldo/contracts';
import { fitsPromptBudget, jobPromptChars } from '../src/prompt/fit-prompt';
import { INBOX_PAGE, RUN_CONTEXT_CAP, UNREACHED, quietEndsAt, runLoopTimer, seedLoop, type OneLoopDeps, type OutcomeRow } from '../src/tasks/one-loop';
import { untoldBook } from '../src/tasks/loop-run';
import { outcomeOfEnd } from '../src/tasks/outcome';
import type { EndRunArgs } from '@waldo/contracts';
import { OversizeError } from '../src/llm/call-ceiling';
import { runLease } from '../src/tasks/run-lease';
import { followsUp, nothingToSend, sends } from './helpers/run-end';
import { peoplePassSettled } from './helpers/people-pass';

const inObject = <T>(name: string, work: (sql: SqlStorage, storage: DurableObjectStorage) => Promise<T> | T) =>
  runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName(name)), (_i, state) => { ensureSchema(state.storage); return work(state.storage.sql, state.storage); });
const schedulerAt = (sql: SqlStorage, storage: DurableObjectStorage, now: () => number) => new Scheduler(sql, storage, { ...productionDeps(), now });
const ZONE = 'Asia/Kolkata';
const T0 = zonedMinute('2026-11-30', 7 * 60, ZONE);

const harness = (sql: SqlStorage, storage: DurableObjectStorage, reply: (text: string) => EndRunArgs | null | Promise<EndRunArgs | null>, over: Partial<OneLoopDeps> = {}) => {
  const clock = { now: T0 };
  const rows: OutcomeRow[] = [], prompts: string[] = [];
  const outbox = memoryOutbox(), inbox = memoryInbox(), told = memoryToldToday();
  let id = 0;
  const scheduler = schedulerAt(sql, storage, () => clock.now);
  const deps: OneLoopDeps = {
    jobs: loopJobs(sql, scheduler, () => clock.now), lease: runLease(sql, () => clock.now), inbox, told, outbox, life: { summary: () => 'Life model: nothing yet.', goals: () => '- ship the rebuild' },
    now: () => clock.now, zone: () => ZONE, localNow: () => '2026-11-30T07:30', notes: () => '',
    standingFacts: async () => ['Not night.'], inventory: () => [{ what: 'mail', count: null, read_with: 'search_mail' }],
    consent: () => true, quietUntil: () => null, run: async (_t, text, scope) => { prompts.push(`${scope.standing ?? ''}\n\n${text}`); return reply(text); }, record: row => { rows.push(row); }, newId: () => String(++id),
    ...over,
  };
  // One alarm pass as the owner object runs it: seed the baseline, then the Scheduler fires each due loop_run row.
  const pass = async (with_: OneLoopDeps = deps) => {
    await seedLoop(with_);
    await scheduler.dispatchDue({ loop_run: async entry => { await runLoopTimer(with_, entry.payload_refs.id!); } });
  };
  return { deps, clock, rows, prompts, outbox, inbox, told, scheduler, pass };
};

describe('the end a run chose', () => {
  it('maps each end_run outcome, and a run with no end_run is silent, never speech', () => {
    expect(outcomeOfEnd(sends('Hi there'))).toEqual({ outcome: { outcome: 'speak' }, words: 'Hi there', timers: [] });
    expect(outcomeOfEnd(followsUp('after work', '2026-11-30T18:00')).outcome).toEqual({ outcome: 'defer', until: '2026-11-30T18:00', note: 'after work' });
    expect(outcomeOfEnd(followsUp('reminder set for noon')).outcome).toEqual({ outcome: 'act' });
    expect(outcomeOfEnd(nothingToSend('already done')).outcome).toEqual({ outcome: 'silent', reason: 'already done' });
    expect(outcomeOfEnd(null).outcome).toMatchObject({ outcome: 'silent' });
  });
  it('reads a flag line written into the message as the safety field, and takes it off the words', () => {
    expect(outcomeOfEnd(sends('I am here.\n{"safety":"self_harm"}'))).toEqual({ outcome: { outcome: 'speak', safety: 'self_harm' }, words: 'I am here.', timers: [] });
  });
});

describe('run lease', () => {
  it('lets one run hold it, and an owner message fences a wake at its next admit', async () => {
    await inObject('lease-1', sql => {
      let now = 1_000;
      const lease = runLease(sql, () => now);
      expect(lease.acquire('wake', 'w1')).toEqual({ ok: true, runId: 'w1' });
      const scope = lease.scope('w1', now + 60_000);
      scope.admit();
      expect(lease.acquire('wake', 'w2')).toEqual({ ok: false, held: 'wake', fenced: false });
      expect(lease.acquire('owner', 'o1')).toEqual({ ok: false, held: 'wake', fenced: true });
      expect(() => scope.admit()).toThrow(ClosedRunError);
      lease.release('w1');
      expect(lease.acquire('owner', 'o1').ok).toBe(true);
      now += 6 * 60_000;
      expect(lease.acquire('wake', 'w3').ok).toBe(true);
    });
  });
});

describe('loop jobs in the schedule table', () => {
  it('seeds the baseline once per day, keeps a skip, and a done run is never moved again', async () => {
    await inObject('jobs-1', async (sql, storage) => {
      let now = T0;
      const jobs = loopJobs(sql, schedulerAt(sql, storage, () => now), () => now);
      await seedBaseline(jobs, now, ZONE);
      expect(await jobs.skip('baseline:close:2026-11-30', 'owner is travelling', 'model')).toBe(true);
      await seedBaseline(jobs, now, ZONE);
      expect(jobs.get('baseline:close:2026-11-30')).toMatchObject({ status: 'skipped', due_at: null });
      expect(jobs.get('baseline:brief:2026-11-30')!.due_at).toBe(zonedMinute('2026-11-30', 450, ZONE));
      expect(sql.exec<{ kind: string }>("SELECT kind FROM schedule WHERE id = 'baseline:brief:2026-11-30'").one().kind).toBe('loop_run');
      expect(jobs.complete('baseline:brief:2026-11-30')).toBe(true);
      now += 60_000;
      expect(await jobs.move('baseline:brief:2026-11-30', now, 'model')).toBe(false);
    });
  });
});

describe('facts the run did not read', () => {
  const factsRuns = (h: ReturnType<typeof harness>) => h.deps.jobs.upcoming().filter(job => job.kind === 'facts');
  it('a fact that arrives while a facts run works, and joins its row, gets a facts run of its own', async () => {
    await inObject('unread-1', async (sql, storage) => {
      let late = true;
      const h = harness(sql, storage, async () => {
        // As the owner object does: the fact lands and asks for a facts run, which the running row answers.
        if (late) { late = false; h.inbox.push({ id: 'f2', at: T0, kind: 'mail', source: 'gmail', summary: 'arrived mid-run' }); await h.deps.jobs.factsArrived(); }
        return nothingToSend();
      });
      h.inbox.push({ id: 'f1', at: T0, kind: 'mail', source: 'gmail', summary: 'first' });
      await h.deps.jobs.factsArrived();
      h.clock.now = zonedMinute('2026-11-30', 7 * 60 + 5, ZONE);
      await h.pass();
      expect(h.deps.lease.cursor()).toBe('f1');
      expect(factsRuns(h)).toHaveLength(1);
      h.clock.now = factsRuns(h)[0]!.due_at!;
      await h.pass();
      expect(h.prompts.at(-1)).toContain('arrived mid-run');
      expect(factsRuns(h)).toHaveLength(0);
    });
  });
  it('a backlog past the page gets the next facts run; a run that saw everything arms none', async () => {
    await inObject('unread-2', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend());
      for (let i = 1; i <= INBOX_PAGE + 3; i += 1) h.inbox.push({ id: `f${i}`, at: T0, kind: 'mail', source: 'gmail', summary: `mail ${i}` });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(factsRuns(h)).toHaveLength(1);
      expect(factsRuns(h)[0]!.due_at).toBe(h.clock.now + 2 * 60_000);
      h.clock.now = factsRuns(h)[0]!.due_at!;
      await h.pass();
      expect(h.deps.lease.cursor()).toBe(`f${INBOX_PAGE + 3}`);
      expect(factsRuns(h)).toHaveLength(0);
    });
  });
});

describe('one loop pass: the cursor moves to what the run read', () => {
  // Facts are numbered as the inbox numbers them; a run that reads past its page with whats_new_since reports each read
  // through its scope, and the cursor moves over every contiguous read that starts at or before it.
  const factsRuns = (h: ReturnType<typeof harness>) => h.deps.jobs.upcoming().filter(job => job.kind === 'facts');
  const backlog = (h: ReturnType<typeof harness>) => { for (let i = 1; i <= INBOX_PAGE + 3; i += 1) h.inbox.push({ id: String(i), at: T0, kind: 'mail', source: 'gmail', summary: `mail ${i}` }); };
  const reading = (reads: readonly (readonly [number, number])[]) => ({
    run: async (_t: string, _text: string, scope: Parameters<OneLoopDeps['run']>[2]) => { for (const [from, through] of reads) scope.readFacts?.(from, through); return nothingToSend('read it all'); },
  });
  it('a run that read the rest of the backlog moves the cursor to its end, and arms no facts run for facts it read', async () => {
    await inObject('frontier-1', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend(), reading([[INBOX_PAGE, INBOX_PAGE + 3]]));
      backlog(h);
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.deps.lease.cursor()).toBe(String(INBOX_PAGE + 3));
      expect(factsRuns(h)).toHaveLength(0);
    });
  });
  it('reads chained page by page move it the whole way', async () => {
    await inObject('frontier-2', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend(), reading([[INBOX_PAGE, INBOX_PAGE + 1], [INBOX_PAGE + 1, INBOX_PAGE + 3]]));
      backlog(h);
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.deps.lease.cursor()).toBe(String(INBOX_PAGE + 3));
    });
  });
  it('a read that starts past what was shown skips facts, so the cursor stays at the page end and the rest is read again', async () => {
    await inObject('frontier-3', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend(), reading([[INBOX_PAGE + 2, INBOX_PAGE + 3]]));
      backlog(h);
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.deps.lease.cursor()).toBe(String(INBOX_PAGE));
      expect(factsRuns(h)).toHaveLength(1);
    });
  });
  it('a run that fails keeps the old cursor whatever it read', async () => {
    await inObject('frontier-4', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend(), { run: async (_t, _text, scope) => { scope.readFacts?.(INBOX_PAGE, INBOX_PAGE + 3); throw new Error('synthetic failure'); } });
      backlog(h);
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass().catch(() => undefined);
      expect(h.deps.lease.cursor()).toBeNull();
    });
  });
});

describe('one loop pass: a long backlog pages, never drops', () => {
  it('names a real paging tool with the cursor where the page ended', async () => {
    await inObject('page-1', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend('nothing to say'));
      for (let i = 1; i <= INBOX_PAGE + 3; i += 1) h.inbox.push({ id: `f${i}`, at: T0, kind: 'mail', source: 'gmail', summary: `mail ${i}` });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      const prompt = h.prompts[0]!;
      const named = /call (\w+) with cursor (\w+)/.exec(prompt);
      expect(named, 'the run says how to read the rest').not.toBeNull();
      expect(toolNameSchema.safeParse(named![1]).success, `${named![1]} is a tool in the catalogue`).toBe(true);
      expect(named![2]).toBe(`f${INBOX_PAGE}`);
      expect(h.deps.lease.cursor()).toBe(`f${INBOX_PAGE}`);
    });
  });
  it('shrinks a page over the job-prompt budget instead of letting the middle be cut', async () => {
    await inObject('page-2', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend('nothing to say'));
      const wide = 'x'.repeat(Math.ceil(RUN_CONTEXT_CAP / 20));
      for (let i = 1; i <= INBOX_PAGE; i += 1) h.inbox.push({ id: `f${i}`, at: T0, kind: 'mail', source: 'gmail', summary: `mail ${i} ${wide}` });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      const prompt = h.prompts[0]!;
      expect(fitsPromptBudget(prompt, RUN_CONTEXT_CAP)).toBe(true);
      const shown = [...prompt.matchAll(/mail (\d+) x/g)].map(match => Number(match[1]));
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.length).toBeLessThan(INBOX_PAGE);
      // Every fact is either in this run or after the cursor it names, and the lease moves only past what was shown.
      expect(shown).toEqual(Array.from({ length: shown.length }, (_, i) => i + 1));
      expect(prompt).toContain(`cursor f${shown.length}`);
      expect(h.deps.lease.cursor()).toBe(`f${shown.length}`);
      expect(h.rows[0]!.facts).toBe(shown.length);
    });

    await inObject('page-oversize', async (sql, storage) => {
      // A call over its model's window comes back oversize: the run tries again on half the page, and the cursor moves only
      // past what the run that answered was shown. What the attempt that failed read past its page stays unread.
      const facts = (text: string) => [...text.matchAll(/mail (\d+) /g)].length;
      const prompts: string[] = [];
      const h = harness(sql, storage, () => nothingToSend(), {
        run: async (_t, text, scope) => {
          prompts.push(text);
          if (facts(text) <= 12) return nothingToSend('nothing to say');
          if (prompts.length === 1) scope.readFacts?.(INBOX_PAGE, INBOX_PAGE + 3);
          throw new OversizeError();
        },
      });
      for (let i = 1; i <= INBOX_PAGE + 3; i += 1) h.inbox.push({ id: String(i), at: T0, kind: 'mail', source: 'gmail', summary: `mail ${i} short` });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(prompts.map(facts)).toEqual([50, 25, 12]);
      expect(h.rows).toHaveLength(1);
      expect(h.rows[0]).toMatchObject({ outcome: 'silent', facts: 12 });
      expect(h.deps.lease.cursor()).toBe('12');
      expect(prompts.at(-1)).toContain('cursor 12');
    });

    await inObject('page-model', async (sql, storage) => {
      // The page is sized from the model that runs it, so a large window sees more of the same facts.
      const model = ANTHROPIC_CLAUDE_SONNET_5_5_MODEL;
      expect(jobPromptChars(model)).toBeGreaterThan(RUN_CONTEXT_CAP * 2);
      const h = harness(sql, storage, () => nothingToSend('nothing to say'), { model });
      const wide = 'x'.repeat(Math.ceil(RUN_CONTEXT_CAP / 20));
      for (let i = 1; i <= INBOX_PAGE; i += 1) h.inbox.push({ id: `f${i}`, at: T0, kind: 'mail', source: 'gmail', summary: `mail ${i} ${wide}` });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      const prompt = h.prompts[0]!;
      expect(fitsPromptBudget(prompt, jobPromptChars(model))).toBe(true);
      expect(fitsPromptBudget(prompt, RUN_CONTEXT_CAP)).toBe(false);
      expect(h.rows[0]!.facts).toBe(INBOX_PAGE);
    });
  });
});

describe('one loop pass', () => {
  it('runs the Brief with every new fact, speaks, and moves the cursor', async () => {
    await inObject('pass-1', async (sql, storage) => {
      const h = harness(sql, storage, () => sends('Morning. Two things today.'));
      await peoplePassSettled(h.deps.jobs);
      h.inbox.push({ id: 'f1', at: T0, kind: 'mail', source: 'gmail', summary: 'Sam: offsite dates', read_with: 'read_mail' });
      h.inbox.push({ id: 'f2', at: T0, kind: 'health', source: 'health', summary: 'Last night\'s sleep landed' });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.rows.map(r => r.outcome)).toEqual(['speak']);
      expect(h.prompts[0]).toContain('Sam: offsite dates');
      expect(h.prompts[0]).toContain('Last night\'s sleep landed');
      expect(h.outbox.sent.map(s => s.words)).toEqual(['Morning. Two things today.']);
      expect(h.deps.lease.cursor()).toBe('f2');
      // Next come the heartbeat, two hours after this run, and the Check-in.
      expect(h.deps.jobs.upcoming().slice(0, 2).map(job => [job.id.replace(/:\d+$/, ''), job.due_at])).toEqual([['beat', h.clock.now + 2 * 3_600_000], ['baseline:check_in:2026-11-30', zonedMinute('2026-11-30', 13 * 60, ZONE)]]);
      expect(h.scheduler.nextWake()).toBe(h.clock.now + 2 * 3_600_000);
    });
  });
  it('a flagged message names the country the phone\'s locale gives when the zone names none', async () => {
    for (const [locale, india] of [['en-IN', true], [null, false]] as const) await inObject(`pass-locale-${locale}`, async (sql, storage) => {
      const h = harness(sql, storage, () => sends('I am here.\n{"safety":"self_harm"}'), { zone: () => 'Etc/GMT-5', locale: () => locale });
      h.inbox.push({ id: 'f1', at: T0, kind: 'mail', source: 'gmail', summary: 'A synthetic note', read_with: 'read_mail' });
      h.clock.now = zonedMinute('2026-11-30', 451, 'Etc/GMT-5');
      await h.pass();
      expect(h.outbox.sent.length).toBe(1);
      expect(h.outbox.sent[0]!.words.includes('Tele-MANAS'), String(locale)).toBe(india);
    });
  });
  it('defers, sets follow-ups and skips a baseline as the model says', async () => {
    await inObject('pass-2', async (sql, storage) => {
      const h = harness(sql, storage, () => followsUp('tell them after work', '2026-11-30T18:00', { timers: [{ op: 'skip', id: 'baseline:check_in:2026-11-30', reason: 'in a workshop' }, { op: 'add', at: '2026-11-30T07:31', note: 'check the flight' }] }));
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      const upcoming = h.deps.jobs.upcoming();
      expect(upcoming.find(j => j.kind === 'defer')!.due_at).toBe(zonedMinute('2026-11-30', 18 * 60, ZONE));
      expect(h.deps.jobs.get('baseline:check_in:2026-11-30')!.status).toBe('skipped');
      // The breaker: a follow-up set for one minute from now runs no sooner than five.
      expect(upcoming.find(j => j.kind === 'follow_up')!.due_at).toBe(h.clock.now + 5 * 60_000);
      expect(h.outbox.sent).toHaveLength(0);
    });
  });
  it('quiet hours: the run goes ahead, and its message waits in the outbox until they end', async () => {
    await inObject('pass-3', async (sql, storage) => {
      const quietEnd = zonedMinute('2026-11-30', 9 * 60, ZONE);
      const h = harness(sql, storage, () => sends('A thing'), { quietUntil: () => quietEnd });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.prompts).toHaveLength(1);
      expect(h.outbox.sent).toMatchObject([{ words: 'A thing', deliverAt: quietEnd }]);
      expect(h.rows[0]!.outcome).toBe('speak');
      expect(h.deps.jobs.get('baseline:brief:2026-11-30')).toMatchObject({ status: 'done' });
    });
  });
  it('speech that meets quiet hours begun during the run waits for their end', async () => {
    await inObject('pass-3b', async (sql, storage) => {
      const quietEnd = zonedMinute('2026-11-30', 9 * 60, ZONE);
      let quiet = false;
      const h = harness(sql, storage, () => { quiet = true; return sends('A thing'); }, { quietUntil: () => (quiet ? quietEnd : null) });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.outbox.sent).toMatchObject([{ words: 'A thing', deliverAt: quietEnd }]);
      expect(h.deps.jobs.get('defer:baseline:brief:2026-11-30')).toBeNull();
    });
  });
  it('follow-ups off: the run still happens and only its message is held, including speech decided while they turned off', async () => {
    await inObject('pass-3c', async (sql, storage) => {
      const off = harness(sql, storage, () => sends('x'), { consent: () => false });
      off.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await off.pass();
      expect(off.prompts).toHaveLength(1);
      expect(off.outbox.sent).toHaveLength(0);
      expect(off.rows[0]!.outcome).toBe('held_consent');
    });
    await inObject('pass-3d', async (sql, storage) => {
      let on = true;
      const h = harness(sql, storage, () => { on = false; return sends('x'); }, { consent: () => on });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.outbox.sent).toHaveLength(0);
      expect(h.rows[0]!.outcome).toBe('held_consent');
    });
  });
  it('every run logs one start line: its trigger from the job\'s kind, and what held it, if anything', async () => {
    await inObject('pass-start-lines', async (sql, storage) => {
      const starts: unknown[] = [];
      let quiet: number | null = null, consent = true;
      const h = harness(sql, storage, () => nothingToSend('nothing new'), {
        started: line => { starts.push(line); }, quietUntil: () => quiet, consent: () => consent,
      });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      const at = h.clock.now - 1_000;
      // Each row comes due alone: rows due together would join one run.
      for (const [id, kind] of [['baseline:brief:2026-11-30', 'baseline'], ['facts:1', 'facts'], ['follow_up:x:0', 'follow_up'], ['defer:y', 'defer']] as const) {
        await h.deps.jobs.arm({ id, kind, due_at: at, note: 'n', set_by: 'model' });
        await runLoopTimer(h.deps, id);
      }
      expect(starts).toEqual(['baseline', 'facts', 'timer', 'timer'].map(trigger => ({ event: 'loop_run_start', trace: expect.stringMatching(/^loop_/), trigger, held: null })));
      starts.length = 0;
      const held = async (id: string) => { await h.deps.jobs.arm({ id, kind: 'follow_up', due_at: at, note: 'n', set_by: 'model' }); await runLoopTimer(h.deps, id); };
      // Quiet hours and follow-ups off hold only what a run would say, so those runs start unheld.
      quiet = h.clock.now + 60_000; await held('follow_up:q:0');
      quiet = null; consent = false; await held('follow_up:c:0');
      expect(starts).toEqual([null, null].map(reason => expect.objectContaining({ trigger: 'timer', held: reason })));
    });
  });
  it('daily Brief off: the Brief still runs and is told the setting, and only its message is held; Check-in and Close speak as usual', async () => {
    await inObject('pass-brief-off', async (sql, storage) => {
      const h = harness(sql, storage, () => sends('Morning. The deck is due at noon.'), { briefOff: () => true });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]).toContain('The owner turned the daily Brief off');
      expect(h.outbox.sent).toHaveLength(0);
      expect(h.rows.at(-1)).toMatchObject({ outcome: 'held_consent', reason: 'the owner turned the daily Brief off' });
      expect(h.deps.jobs.get('baseline:brief:2026-11-30')).toMatchObject({ status: 'done' });
      h.clock.now = zonedMinute('2026-11-30', 13 * 60 + 1, ZONE);
      await h.pass();
      expect(h.prompts).toHaveLength(2);
      expect(h.outbox.sent).toHaveLength(1);
      expect(h.deps.jobs.get('baseline:check_in:2026-11-30')).toMatchObject({ status: 'done' });
    });
  });
  it.each([['sends it', sends('Morning. The deck is due at noon.'), 1], ['lets it go', nothingToSend('the deck already went out'), 0]] as const)('no surface reaches the owner: the run happens and is told so, its message is kept, and the first run once a surface returns sees it and %s', async (_case, then, sent) => {
    await inObject(`pass-unreached-${sent}`, async (sql, storage) => {
      let reached = false;
      const h = harness(sql, storage, () => reached ? then : sends('Morning. The deck is due at noon.'), { reached: () => reached, unsent: untoldBook(sql, 'wake_unreached') });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.prompts[0]).toContain(UNREACHED);
      expect(h.outbox.sent).toHaveLength(0);
      expect(h.rows.at(-1)).toMatchObject({ outcome: 'held_unreached' });
      reached = true;
      h.clock.now = zonedMinute('2026-11-30', 13 * 60 + 1, ZONE);
      await h.pass();
      expect(h.prompts[1]).not.toContain(UNREACHED);
      expect(h.prompts[1]).toContain('Morning. The deck is due at noon.');
      // When it was written, so the run can judge whether it is stale.
      expect(h.prompts[1]).toContain("Written 2026-11-30T07:30 (Asia/Kolkata), Waldo's own message:");
      expect(h.outbox.sent).toHaveLength(sent);
      h.outbox.deliverAll();
      // Shown once: the run after it is not shown it again.
      h.clock.now = zonedMinute('2026-11-30', 21 * 60 + 1, ZONE);
      await h.pass();
      expect(h.prompts[2]).not.toContain('Morning. The deck is due at noon.');
    });
  });
  it('a fenced run puts its job back and leaves the cursor for the next run', async () => {
    await inObject('pass-4', async (sql, storage) => {
      const h = harness(sql, storage, () => { throw new ClosedRunError(); });
      h.inbox.push({ id: 'f1', at: T0, kind: 'mail', source: 'gmail', summary: 'x' });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.rows[0]!.outcome).toBe('fenced');
      expect(h.deps.lease.cursor()).toBeNull();
      expect(h.deps.jobs.get('baseline:brief:2026-11-30')).toMatchObject({ status: 'armed', due_at: h.clock.now + 60_000 });
    });
  });
  it('a run that closes without end_run sends nothing', async () => {
    await inObject('pass-5', async (sql, storage) => {
      const h = harness(sql, storage, () => null);
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.outbox.sent).toHaveLength(0);
      expect(h.rows[0]!.outcome).toBe('silent');
    });
  });
});

describe('one moment, one run', () => {
  // The staging shape of 6 Dec: the Brief and two open loops with a date-only due, which wake at the Brief's minute.
  const loops = [{ id: 'o548599e6', title: 'Reply to the venue', due: '2026-11-30' }, { id: 'o70675f92', title: 'Book the flight', due: '2026-11-30' }];
  it('rows due together join one run that reads every note, sends at most once, and settles them all', async () => {
    await inObject('moment-1', async (sql, storage) => {
      const h = harness(sql, storage, () => sends('Morning. The venue and the flight are both due today.'), { openLoops: () => loops });
      h.clock.now = zonedMinute('2026-11-30', 7 * 60 + 30, ZONE);
      await h.pass();
      expect(h.prompts).toHaveLength(1);
      expect(h.prompts[0]).toContain('The Brief, at its usual time');
      for (const loop of loops) expect(h.prompts[0]).toContain(`Open loop ${loop.id} is due now`);
      expect(h.outbox.sent).toHaveLength(1);
      for (const id of ['baseline:brief:2026-11-30', ...loops.map(loop => `loop_due:${loop.id}@${loop.due}`)]) expect(h.deps.jobs.get(id)?.status).toBe('done');
      // A second pass at the same minute finds nothing left to run.
      await h.pass();
      expect(h.prompts).toHaveLength(1);
    });
  });
  it('a row the run was not shown is not settled by it: a later row runs on its own', async () => {
    await inObject('moment-2', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend('nothing new'), { openLoops: () => [{ id: 'o1', title: 'Call the bank', due: '2026-11-30T09:00' }] });
      h.clock.now = zonedMinute('2026-11-30', 7 * 60 + 30, ZONE);
      await h.pass();
      expect(h.prompts).toHaveLength(1);
      expect(h.deps.jobs.get('loop_due:o1@2026-11-30T09:00')?.status).toBe('armed');
      h.clock.now = zonedMinute('2026-11-30', 9 * 60, ZONE);
      await h.pass();
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]).toContain('Open loop o1 is due now');
    });
  });
  it('a run after one that spoke sees that message in told-today while it still waits in the outbox', async () => {
    await inObject('moment-3', async (sql, storage) => {
      const h = harness(sql, storage, text => text.includes('The Brief') ? sends('Morning. Your 10:00 moved to 11:00.') : nothingToSend('already said'));
      h.clock.now = zonedMinute('2026-11-30', 7 * 60 + 30, ZONE);
      await h.pass();
      h.inbox.push({ id: 'f1', at: h.clock.now, kind: 'mail', source: 'gmail', summary: 'Sam: see you at 11' });
      h.clock.now = (await h.deps.jobs.factsArrived()).due_at!;
      await h.pass();
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]).toContain('Morning. Your 10:00 moved to 11:00.');
      expect(h.prompts[1]).not.toContain('- nothing yet today');
    });
  });
});

describe('owner fence from ingress', () => {
  it('fences only a wake, and leaves a free lease free', async () => {
    await inObject('fence-1', sql => {
      const lease = runLease(sql, () => 1_000);
      expect(lease.fenceForOwner()).toBe(false);
      expect(lease.acquire('wake', 'w').ok).toBe(true);
      const scope = lease.scope('w', 60_000);
      expect(lease.fenceForOwner()).toBe(true);
      expect(() => scope.admit()).toThrow(ClosedRunError);
      lease.release('w');
      expect(lease.acquire('wake', 'w2').ok).toBe(true);
    });
  });
});

describe('safe to run twice', () => {
  it('a row fired twice sends nothing twice and sets no timer twice', async () => {
    await inObject('twice-1', async (sql, storage) => {
      const reply = sends('Morning', { timers: [{ op: 'add', at: '2026-11-30T12:00', note: 'check in on the deck' }] });
      const h = harness(sql, storage, () => reply);
      await peoplePassSettled(h.deps.jobs);
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await seedLoop(h.deps);
      await runLoopTimer(h.deps, 'baseline:brief:2026-11-30');
      // A second firing of the same row (a pass that died before its settle was recorded) finds the run settled.
      expect(await runLoopTimer(h.deps, 'baseline:brief:2026-11-30')).toBeNull();
      // Even run again from scratch, the outbox key and the follow-up id are the job's own.
      sql.exec("UPDATE loop_timer_notes SET status = 'armed' WHERE id = 'baseline:brief:2026-11-30'");
      await runLoopTimer(h.deps, 'baseline:brief:2026-11-30');
      expect(new Set(h.outbox.sent.map(s => s.idempotencyKey)).size).toBe(1);
      expect(h.deps.jobs.upcoming().filter(j => j.kind === 'follow_up')).toHaveLength(1);
    });
  });
  it('a run that throws is retried by the scheduler and re-armed', async () => {
    await inObject('retry-1', async (sql, storage) => {
      let fail = true;
      const h = harness(sql, storage, () => { if (fail) throw new Error('provider down'); return sends('ok'); });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.rows[0]!.outcome).toBe('failed');
      const retry = sql.exec<{ attempts: number; due_at: number }>("SELECT attempts, due_at FROM schedule WHERE id = 'baseline:brief:2026-11-30'").one();
      expect(retry.attempts).toBe(1);
      expect(retry.due_at).toBeGreaterThan(h.clock.now);
      fail = false;
      h.clock.now = retry.due_at;
      await h.pass();
      expect(h.outbox.sent).toHaveLength(1);
    });
  });
  it('a run fenced after a change sees that change when it runs again, so it does not make it twice', async () => {
    await inObject('untold-rerun', async (sql, storage) => {
      const kept: { seq: number; line: string }[] = [];
      const untold = { read: () => kept, add: (lines: readonly string[]) => { for (const line of lines) kept.push({ seq: kept.length + 1, line }); }, settle: (through: number) => { kept.splice(0, kept.filter(k => k.seq <= through).length); } };
      let attempt = 0;
      const h = harness(sql, storage, () => { attempt += 1; if (attempt === 1) throw new ClosedRunError(); return sends('Deck reminder is set.'); },
        { madeLines: () => (attempt === 1 ? ['Reminder set for 2026-11-30 11:30: "Send the deck" (you can cancel it)'] : []), untold });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(h.rows[0]!.outcome).toBe('fenced');
      h.clock.now += 60_000;
      await h.pass();
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]).toContain('Reminder set for 2026-11-30 11:30: "Send the deck"');
      expect(h.prompts[0]).not.toContain('Send the deck');
    });
  });
  it('changes made with no card are told: carried into the next message, or kept when the run says nothing', async () => {
    await inObject('untold-1', async (sql, storage) => {
      const kept: { seq: number; line: string }[] = [];
      const untold = { read: () => kept, add: (lines: readonly string[]) => { for (const line of lines) kept.push({ seq: kept.length + 1, line }); }, settle: (through: number) => { kept.splice(0, kept.filter(k => k.seq <= through).length); } };
      let reply = nothingToSend('nothing worth saying');
      const h = harness(sql, storage, () => reply, { madeLines: () => ['Moved the gym block to 18:00'], untold });
      h.clock.now = zonedMinute('2026-11-30', 451, ZONE);
      await h.pass();
      expect(kept.map(k => k.line)).toEqual(['Moved the gym block to 18:00']);
      reply = sends('Heads up');
      h.clock.now = zonedMinute('2026-11-30', 13 * 60 + 1, ZONE);
      await h.pass({ ...h.deps, madeLines: () => [] });
      expect(h.outbox.sent.at(-1)!.words).toContain('Moved the gym block to 18:00');
      expect(kept).toHaveLength(0);
    });
  });
});

describe('time across zones and DST', () => {
  it('finds quiet hours that cross midnight and their end', () => {
    const at = zonedMinute('2026-11-30', 23 * 60, ZONE);
    expect(quietEndsAt('22:00', '07:00', at, ZONE)).toBe(zonedMinute('2026-12-01', 7 * 60, ZONE));
    expect(quietEndsAt('22:00', '07:00', zonedMinute('2026-11-30', 6 * 60, ZONE), ZONE)).toBe(zonedMinute('2026-11-30', 7 * 60, ZONE));
    expect(quietEndsAt('22:00', '07:00', zonedMinute('2026-11-30', 12 * 60, ZONE), ZONE)).toBeNull();
    expect(quietEndsAt(null, null, at, ZONE)).toBeNull();
  });
  it('places the baseline on the wall clock across both New York DST changes', () => {
    const NY = 'America/New_York';
    expect(new Date(zonedMinute('2026-03-08', 450, NY)).toISOString()).toBe('2026-03-08T11:30:00.000Z');
    expect(new Date(zonedMinute('2026-03-07', 450, NY)).toISOString()).toBe('2026-03-07T12:30:00.000Z');
    expect(new Date(zonedMinute('2026-11-01', 450, NY)).toISOString()).toBe('2026-11-01T12:30:00.000Z');
    expect(new Date(zonedMinute('2026-10-31', 450, NY)).toISOString()).toBe('2026-10-31T11:30:00.000Z');
  });
});

describe('loop breaker', () => {
  it('trips at 60 runs in an hour, refuses new runs, and clears an hour after the first', async () => {
    await inObject('breaker-1', sql => {
      let now = 1_000_000;
      const lease = runLease(sql, () => now);
      // The shape the delivery gate reads (delivery-gate/fences.ts LoopBreakerPort).
      const port: Readonly<{ tripped(now: number): Readonly<{ until: number }> | null }> = lease;
      for (let i = 0; i < 60; i++) { expect(lease.acquire('wake', `w${i}`).ok).toBe(true); lease.release(`w${i}`); now += 1_000; }
      expect(port.tripped(now)).toEqual({ until: 1_000_000 + 3_600_000 });
      expect(lease.acquire('wake', 'w60')).toEqual({ ok: false, held: 'breaker', fenced: false });
      now = 1_000_000 + 3_600_001;
      expect(port.tripped(now)).toBeNull();
      expect(lease.acquire('wake', 'w61').ok).toBe(true);
    });
  });
});


describe('merge window', () => {
  it('a burst of facts makes one wake', async () => {
    await inObject('merge-1', async (sql, storage) => {
      let now = 5_000;
      const jobs = loopJobs(sql, schedulerAt(sql, storage, () => now), () => now);
      const first = await jobs.factsArrived();
      for (let i = 0; i < 20; i++) { now += 1_000; expect((await jobs.factsArrived()).id).toBe(first.id); }
      expect(first.due_at).toBe(5_000 + 120_000);
      jobs.complete(first.id);
      now += 1;
      expect((await jobs.factsArrived()).id).not.toBe(first.id);
    });
  });
  it('a fact the owner is waiting on pulls the burst\'s wake forward, never back', async () => {
    await inObject('merge-urgent', async (sql, storage) => {
      let now = 5_000;
      const jobs = loopJobs(sql, schedulerAt(sql, storage, () => now), () => now);
      const first = await jobs.factsArrived();
      now += 10_000;
      const urgent = await jobs.factsArrived(0);
      expect(urgent.id).toBe(first.id);
      expect(urgent.due_at).toBe(now);
      // A later ordinary fact joins the same wake and does not push it back out.
      expect(await jobs.factsArrived()).toMatchObject({ id: first.id, due_at: now });
    });
  });
});

// Staging, 4-7 Dec: mail reached an owner every 15-40 minutes and each one woke a run of its own (149 of one owner's 223
// runs were a single new mail), and a run costs the same with one fact or ten.
describe('facts spacing: mail read together, not a run per mail', () => {
  const at = (minute: number) => zonedMinute('2026-11-30', 7 * 60 + minute, ZONE);
  const factsRuns = (h: ReturnType<typeof harness>) => h.deps.jobs.upcoming().filter(job => job.kind === 'facts');
  const mail = (h: ReturnType<typeof harness>, id: string) => h.inbox.push({ id, at: h.clock.now, kind: 'mail', source: 'gmail', summary: `mail ${id}` });

  it('mail soon after a run waits out the spacing from its start, and the mail behind it joins that one run', async () => {
    await inObject('spacing-run', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend());
      h.clock.now = at(1); mail(h, 'f1'); await h.deps.jobs.factsArrived();
      h.clock.now = at(3); await h.pass();
      expect(h.prompts).toHaveLength(1);
      h.clock.now = at(6); mail(h, 'f2'); await h.deps.jobs.factsArrived();
      expect(factsRuns(h)).toEqual([expect.objectContaining({ due_at: at(3) + DEFAULT_FACTS_SPACING_MINUTES * 60_000 })]);
      h.clock.now = at(11); mail(h, 'f3'); await h.deps.jobs.factsArrived();
      await h.pass();
      expect(h.prompts).toHaveLength(1);
      h.clock.now = at(3) + DEFAULT_FACTS_SPACING_MINUTES * 60_000; await h.pass();
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]).toContain('mail f2');
      expect(h.prompts[1]).toContain('mail f3');
      expect(factsRuns(h)).toHaveLength(0);
    });
  });
  it('the first mail after a quiet spell, and anything the owner is waiting on, wake in the merge window', async () => {
    await inObject('spacing-quiet', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend());
      h.clock.now = at(1); mail(h, 'f1'); await h.deps.jobs.factsArrived();
      expect(factsRuns(h)[0]!.due_at).toBe(at(3));
      h.clock.now = at(3); await h.pass();
      h.clock.now = at(5);
      expect((await h.deps.jobs.factsArrived(0)).due_at).toBe(at(5));
      h.clock.now = at(5); await h.pass();
      h.clock.now = at(5) + (DEFAULT_FACTS_SPACING_MINUTES + 1) * 60_000; mail(h, 'f2');
      expect((await h.deps.jobs.factsArrived()).due_at).toBe(h.clock.now + 2 * 60_000);
    });
  });
  it('Waldo sets the spacing itself at the end of a run', async () => {
    await inObject('spacing-model', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend('a day of steady newsletters', { timers: [{ op: 'facts_spacing', minutes: 40, reason: 'steady mail, nothing pending' }] }));
      h.clock.now = at(1); mail(h, 'f1'); await h.deps.jobs.factsArrived();
      h.clock.now = at(3); await h.pass();
      expect(h.prompts[0]).toContain('"op":"facts_spacing"');
      expect(h.prompts[0]).toContain(`Facts spacing: ${DEFAULT_FACTS_SPACING_MINUTES} minutes.`);
      h.clock.now = at(6); mail(h, 'f2');
      expect((await h.deps.jobs.factsArrived()).due_at).toBe(at(3) + 40 * 60_000);
    });
  });
  it('Waldo names the mail that waits for its next run at the end of a run, and the next run sees the rule', async () => {
    await inObject('mail-wait-model', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend('offers the owner never opens', { timers: [{ op: 'mail_wait', labels: ['CATEGORY_PROMOTIONS'], senders: ['news@shop.example'], reason: 'the owner never opens these' }] }));
      h.clock.now = at(1); mail(h, 'f1'); await h.deps.jobs.factsArrived();
      h.clock.now = at(3); await h.pass();
      expect(h.prompts[0]).toContain('"op":"mail_wait"');
      expect(h.prompts[0]).toContain('Every new mail can wake a run');
      expect(h.deps.jobs.mailWait()).toEqual({ labels: ['CATEGORY_PROMOTIONS'], senders: ['news@shop.example'], owner_mail_actions: false });
      await h.deps.jobs.arm({ id: 'follow_up:look', kind: 'follow_up', due_at: at(30), note: 'Look again.', set_by: 'model' });
      h.clock.now = at(30); await h.pass();
      expect(h.prompts[1]).toContain('Mail that waits for your next run instead of waking one: labels CATEGORY_PROMOTIONS');
    });
  });
  it('Waldo waiting on a reply sets the spacing to 0, and the reply wakes a run within the merge window', async () => {
    await inObject('spacing-zero', async (sql, storage) => {
      const h = harness(sql, storage, text => text.includes('mail f1')
        ? sends('I asked Sam whether Thursday works; I\'ll tell you when he answers.', { timers: [{ op: 'facts_spacing', minutes: 0, reason: 'waiting on Sam\'s answer' }] })
        : nothingToSend());
      h.clock.now = at(1); mail(h, 'f1'); await h.deps.jobs.factsArrived();
      h.clock.now = at(3); await h.pass();
      h.clock.now = at(5); h.inbox.push({ id: 'f2', at: h.clock.now, kind: 'mail', source: 'gmail', summary: 'Sam: Thursday works' });
      expect((await h.deps.jobs.factsArrived()).due_at).toBe(at(7));
      h.clock.now = at(7); await h.pass();
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]).toContain('Sam: Thursday works');
      expect(h.prompts[1]).toContain('Facts spacing: 0 minutes.');
    });
  });
  it('a run that comes due while mail waits out its spacing reads that mail and settles its facts run', async () => {
    await inObject('spacing-joins', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend());
      h.clock.now = at(1); mail(h, 'f1'); await h.deps.jobs.factsArrived();
      h.clock.now = at(3); await h.pass();
      h.clock.now = at(6); mail(h, 'f2'); await h.deps.jobs.factsArrived();
      await h.deps.jobs.arm({ id: 'follow_up:check', kind: 'follow_up', due_at: at(7), note: 'Look at the draft again.', set_by: 'model' });
      h.clock.now = at(7); await h.pass();
      expect(h.prompts).toHaveLength(2);
      expect(h.prompts[1]).toContain('mail f2');
      expect(factsRuns(h)).toHaveLength(0);
    });
  });
});

describe('no run for facts already read', () => {
  const at = (minute: number) => zonedMinute('2026-11-30', 7 * 60 + minute, ZONE);
  const mail = (h: ReturnType<typeof harness>, id: string) => h.inbox.push({ id, at: h.clock.now, kind: 'mail', source: 'gmail', summary: `mail ${id}` });

  it('a facts run whose mail an earlier run already read ends without a model call', async () => {
    await inObject('read-already', async (sql, storage) => {
      // A timer Waldo set runs; mail lands while it works, and it reads that mail with whats_new_since.
      const h = harness(sql, storage, () => nothingToSend(), { run: async (_trace, text, scope) => {
        h.prompts.push(text);
        mail(h, '1'); await h.deps.jobs.factsArrived(undefined, 'inbox'); scope.readFacts?.(0, 1);
        return nothingToSend();
      } });
      h.clock.now = at(5);
      await h.deps.jobs.arm({ id: 'follow_up:own', kind: 'follow_up', due_at: at(5), note: 'Look at the draft again.', set_by: 'model' });
      await h.pass();
      expect(h.prompts).toHaveLength(1);
      const behind = h.deps.jobs.upcoming().filter(job => job.kind === 'facts');
      expect(behind).toHaveLength(1);
      h.clock.now = behind[0]!.due_at!; await h.pass();
      expect(h.prompts).toHaveLength(1);
      expect(h.deps.jobs.get(behind[0]!.id)).toMatchObject({ status: 'skipped' });
      expect(h.deps.jobs.upcoming().filter(job => job.kind === 'facts')).toHaveLength(0);
    });
  });
  it('a facts run that something besides mail woke always runs, the owner\'s answer or edit among them', async () => {
    await inObject('read-other', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend());
      h.clock.now = at(1); mail(h, '1'); await h.deps.jobs.factsArrived(undefined, 'inbox');
      h.clock.now = at(3); await h.pass();
      // The owner answered a question the run asked: the answer is in told-today, and nothing new is in the inbox.
      h.clock.now = at(20); const woke = await h.deps.jobs.factsArrived(0);
      await h.pass();
      expect(h.prompts).toHaveLength(2);
      expect(h.deps.jobs.get(woke.id)).toMatchObject({ status: 'done' });
    });
  });
  it('mail and an owner answer on the same facts run: it runs', async () => {
    await inObject('read-mixed', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend());
      h.clock.now = at(1); mail(h, '1'); await h.deps.jobs.factsArrived(undefined, 'inbox');
      h.clock.now = at(3); await h.pass();
      h.clock.now = at(5); mail(h, '2'); await h.deps.jobs.factsArrived(undefined, 'inbox');
      await h.deps.jobs.factsArrived(0);
      await h.pass();
      expect(h.prompts).toHaveLength(2);
    });
  });
  it('a heartbeat and a timer Waldo set run with nothing new in the inbox', async () => {
    await inObject('read-beat-timer', async (sql, storage) => {
      const h = harness(sql, storage, () => nothingToSend());
      h.clock.now = at(1);
      await h.deps.jobs.arm({ id: `${BEAT_PREFIX}${at(1)}`, kind: 'baseline', due_at: at(1), note: BEAT_NOTE, set_by: 'model' });
      await h.pass();
      expect(h.prompts).toHaveLength(1);
      h.clock.now = at(20);
      await h.deps.jobs.arm({ id: 'follow_up:own', kind: 'follow_up', due_at: at(20), note: 'Look at the draft again.', set_by: 'model' });
      await h.pass();
      expect(h.prompts).toHaveLength(2);
    });
  });
});

describe('the effort Waldo sets for its own runs', () => {
  const at = (minute: number) => zonedMinute('2026-11-30', 7 * 60 + minute, ZONE);
  const mail = (h: ReturnType<typeof harness>, id: string) => h.inbox.push({ id, at: h.clock.now, kind: 'mail', source: 'gmail', summary: `mail ${id}` });
  const effortHarness = (sql: SqlStorage, storage: DurableObjectStorage, ends: readonly EndRunArgs[], over: Partial<OneLoopDeps> = {}) => {
    const efforts: Array<string | null> = [];
    const h = harness(sql, storage, () => nothingToSend(), { ...over, run: async (_t, text, scope) => {
      h.prompts.push(`${scope.standing ?? ''}\n\n${text}`); efforts.push(scope.effort ?? null); return ends[efforts.length - 1] ?? nothingToSend();
    } });
    return { ...h, efforts };
  };
  const factsRun = async (h: ReturnType<typeof harness>, minute: number, id: string) => {
    h.clock.now = at(minute); mail(h, id); await h.deps.jobs.factsArrived(0); await h.pass();
  };

  it('with no effort set, runs ask for none of their own and are shown the default', async () => {
    await inObject('effort-unset', async (sql, storage) => {
      const h = effortHarness(sql, storage, [], { defaultEffort: () => 'medium' });
      await factsRun(h, 1, 'f1');
      expect(h.efforts).toEqual([null]);
      expect(h.prompts[0]).toContain('Run effort: medium, the default (timers op "effort").');
      expect(h.prompts[0]).toContain('"op":"effort"');
    });
  });
  it('an effort Waldo sets holds for every run after it until it sets another', async () => {
    await inObject('effort-standing', async (sql, storage) => {
      const h = effortHarness(sql, storage, [
        nothingToSend('quiet mail', { timers: [{ op: 'effort', level: 'low', reason: 'a quiet stretch of newsletters' }] }),
        nothingToSend(),
        nothingToSend('the board pack arrived', { timers: [{ op: 'effort', level: 'high', reason: 'board week' }] }),
      ], { defaultEffort: () => 'medium' });
      await factsRun(h, 1, 'f1');
      await factsRun(h, 20, 'f2');
      await factsRun(h, 40, 'f3');
      await factsRun(h, 60, 'f4');
      expect(h.efforts).toEqual([null, 'low', 'low', 'high']);
      expect(h.prompts[1]).toContain('Run effort: low, as you set it (timers op "effort").');
    });
  });
  it('a timer carrying its own effort runs at it once, and the run after it goes back to the standing effort', async () => {
    await inObject('effort-one-run', async (sql, storage) => {
      const h = effortHarness(sql, storage, [
        nothingToSend('prep later', { timers: [{ op: 'effort', level: 'low', reason: 'quiet' }, { op: 'add', at: '2026-11-30T07:30', note: 'Prepare the board brief.', effort: 'high' }] }),
      ]);
      await factsRun(h, 1, 'f1');
      h.clock.now = at(30); await h.pass();
      await factsRun(h, 50, 'f2');
      expect(h.efforts).toEqual([null, 'high', 'low']);
      expect(h.prompts[1]).toContain('Prepare the board brief.');
    });
  });
});
