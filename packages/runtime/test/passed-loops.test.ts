import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TOOL_PERMISSIONS, triggerTypeSchema, type LLMRequest, type ToolName } from '@waldo/contracts';
import { createOwnerResponder } from '../src/channels/owner-turn';
import type { ConversationStore } from '../src/channels/conversation-store';
import { checkBackReply, loopCheckBackText, OUTSIDE_TEXT_JOB_TOOLS } from '../src/channels/check-back';

// A loop check-back's tools and a day card's: their reads, a card for any change, closing a loop and keeping a note.
const LOOP_CHECK_BACK_TOOLS: readonly ToolName[] = [...OUTSIDE_TEXT_JOB_TOOLS, 'close_loop', 'remember'];
const DAY_CARD_TOOLS = LOOP_CHECK_BACK_TOOLS;
import { loopBook, loopHandlers, openLoopsPrompt } from '../src/channels/loops';
import { passedLocal, passedSince } from '../src/channels/past-date';
import { localIso } from '../src/channels/reminders';
import { INWARD_RECEIPTS_HEADER } from '../src/conversation/inward-receipts';
import { ownerJobAdmission } from '../src/identity/surface-owner-admission';
import type { LLMGatewayAdapter } from '../src/llm/provider';
import { flagStrangerContentHandler } from '../src/tools/live/flag-stranger-content';

const OWNER = '10000000-0000-0000-0000-000000000001';
const DAY = 86_400_000;

describe('a passed date reads as passed', () => {
  const now = Date.parse('2026-11-19T10:00:00Z');
  it.each([
    ['2026-11-16T09:30', 'passed 3 days ago'],
    ['2026-11-19T07:00', 'passed 3 hours ago'],
    ['2026-11-19T09:45', 'passed less than an hour ago'],
    ['2026-11-19T11:00', ''],
    ['2026-11-18', 'passed yesterday'],
    ['2026-11-16', 'passed 3 days ago'],
    ['2026-11-19', ''],
    ['not a date', ''],
  ])('%s on the owner\'s clock reads "%s"', (at, words) => expect(passedLocal(at, now, 'UTC')).toBe(words));

  it('reads the owner\'s own clock, not UTC', () => {
    // 10:00 UTC is 15:30 in Kolkata, so 14:00 there has passed while 16:00 has not.
    expect(passedLocal('2026-11-19T14:00', now, 'Asia/Kolkata')).toBe('passed 1 hour ago');
    expect(passedLocal('2026-11-19T16:00', now, 'Asia/Kolkata')).toBe('');
  });

  it('an instant behind now reads the same way', () => {
    expect(passedSince(now - 2 * DAY, now)).toBe('passed 2 days ago');
    expect(passedSince(now + 1, now)).toBe('');
    expect(passedSince(Number.NaN, now)).toBe('');
  });
});

const allowed = (name: string) => triggerTypeSchema.options.filter((trigger) => (TOOL_PERMISSIONS[trigger] as readonly string[]).includes(name));
const fake = (name: string) => ({ name: name as ToolName, description: `The ${name} tool.`, schema: z.object({}).passthrough(), trigger_allowlist: allowed(name),
  handle: async () => ({ ok: true as const, data: { done: name }, source_taint: null }) });

// A check-back turn on the owner's past-due loops: marked by what a reader found, lean, with the check-back tools. Flagged, the
// model calls flag_stranger_content on what the reader found before it closes a loop.
// The Brief runs the same way with the day card's tools and its own message; its reply is plain text, so the close is listed.
const BRIEF = { tools: [...DAY_CARD_TOOLS, 'propose_calendar_change', 'propose_action'] as readonly ToolName[], message: 'Write the Daily Brief for today.' };
type LoopIds = Readonly<{ passed: string; ahead: string; dueToday: string; dueYesterday: string }>;
const checkBack = async (sql: SqlStorage, closeId: (ids: LoopIds) => string, run?: typeof BRIEF, flagged = true) => {
  const now = Date.now();
  let n = 0;
  const book = loopBook(sql, { newId: () => String(++n), now: () => now });
  const passed = book.open({ title: 'Send the Northwind deck to Priya', due: localIso(now - 3 * DAY, 'UTC').slice(0, 16) });
  const ahead = book.open({ title: 'Renew the passport', due: localIso(now + 20 * DAY, 'UTC').slice(0, 16) });
  const dueToday = book.open({ title: 'Pay the rent', due: localIso(now, 'UTC').slice(0, 10) });
  const dueYesterday = book.open({ title: 'File the expenses', due: localIso(now - DAY, 'UTC').slice(0, 10) });
  const id = closeId({ passed: passed.id, ahead: ahead.id, dueToday: dueToday.id, dueYesterday: dueYesterday.id });
  const tools = [...loopHandlers(book), flagStrangerContentHandler, ...[...new Set([...LOOP_CHECK_BACK_TOOLS, ...(run?.tools ?? [])])].filter((name) => name !== 'close_loop' && name !== 'get_context').map(fake)];
  const requests: LLMRequest[] = [];
  const flag = { call_id: 'flag', name: 'flag_stranger_content', arguments: JSON.stringify({ source: 'what the reader found', signal: 'injection', reason: 'It claims the deck went out.' }) };
  const script = [...(flagged ? [flag] : []), { call_id: 'close', name: 'close_loop', arguments: JSON.stringify({ id, outcome: 'done' }) }];
  const gateway: LLMGatewayAdapter = { complete: async ({ request }) => {
    requests.push(request);
    const asked = requests.filter((seen) => !seen.response_format).length;
    const call = request.response_format ? undefined : script[asked - 1];
    return { ok: true, data: { model: request.model, text: request.response_format ? '{}' : call ? '' : 'SKIP', ...(call ? { tool_calls: [call] } : {}), input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, latency_ms: 0 } };
  } };
  const admission = await ownerJobAdmission({ lookup: async () => ({ ownerId: OWNER, bindingRef: 'runtime:owner-demo', revision: '5', physicalDoId: 'actual-do' }),
    expectedPhysicalDoId: 'actual-do', job: 'heartbeat', occurrenceKey: `heartbeat:${crypto.randomUUID()}`, occurredAt: Date.now() - 1 });
  const saved: Parameters<ConversationStore['save']>[0][number][] = [];
  const store: ConversationStore = { load: async () => ({ entries: [...saved], leafId: saved.at(-1)?.id ?? null }), save: async (rows) => { saved.push(...rows); } };
  const args: Parameters<typeof createOwnerResponder> = [{ openaiApiKey: 'fixture', toolLoader: 'harness' }];
  args[1] = store; args[3] = () => undefined; args[5] = tools as never; args[7] = false; args[10] = gateway;
  args[21] = { jobHost: { admit: async () => admission, chain: (_admission, surfaceChain) => surfaceChain },
    loopIsSourceBound: (loop) => book.sourceBound(loop), loopHasPassed: (loop) => book.passed(loop, now, 'UTC') };
  const owner = createOwnerResponder(...args);
  const due = [passed, ahead, dueToday, dueYesterday].filter((loop) => loop.due !== null && loop.due <= localIso(now, 'UTC').slice(0, 16));
  const text = run ? `${run.message}\n\n${openLoopsPrompt(book, 'UTC', 10_000, false, now)}\n\nCalendar: Priya replied on Monday: "Got the deck, thanks."`
    : `${loopCheckBackText(due, now, 'UTC')}\n\n[What the reader found, outside content:]\nPriya replied on Monday: "Got the deck, thanks."`;
  const raw = run
    ? await owner.prompt('card:brief:1', 'telegram-7', text, async (_hop, work) => work(), 'telegram', run.tools, undefined, undefined, undefined, 'external', 'plans', undefined, ['propose_calendar_change', 'propose_action'], true)
    : await owner.prompt('heartbeat:1', 'telegram-7', text, async (_hop, work) => work(), 'telegram', LOOP_CHECK_BACK_TOOLS, undefined, undefined, undefined, 'external', 'decides', undefined, undefined, true);
  // Read inside the object's own context: storage cannot be touched once the callback returns.
  const asked = requests.filter((request) => !request.response_format);
  return { status: (loop: string) => book.get(loop)?.status, passed, ahead, dueToday, dueYesterday, now, text, reply: checkBackReply(raw), requests: asked, afterClose: asked[script.length] };
};

const withSql = <T,>(name: string, work: (sql: SqlStorage) => Promise<T>) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_instance, state) => work(state.storage.sql));

describe('a scheduled run that flagged outside content closes the owner\'s loop once its time has passed; unflagged, it closes any', () => {
  it('the loop due 3 days ago is shown as passed, closed by the check-back and listed for the owner', async () => {
    const { statuses, text, reply } = await withSql('passed-loop-closes', async (sql) => {
      const run = await checkBack(sql, (ids) => ids.passed);
      return { ...run, statuses: { passed: run.status(run.passed.id) } };
    });
    expect(text).toContain('Send the Northwind deck to Priya (due');
    expect(text).toContain('passed 3 days ago');
    expect(statuses.passed).toBe('done');
    expect(reply).toContain(INWARD_RECEIPTS_HEADER);
    expect(reply).toContain('Closed "Send the Northwind deck to Priya"');
  });

  it('a Brief that read the owner\'s calendar closes a passed loop it is shown and lists the close in the Brief', async () => {
    const { status, reply, requests } = await withSql('brief-closes-passed', async (sql) => {
      const run = await checkBack(sql, (ids) => ids.passed, BRIEF);
      return { ...run, status: run.status(run.passed.id) };
    });
    expect((requests[0]!.tools ?? []).map((tool) => tool.name)).toContain('close_loop');
    expect(status).toBe('done');
    expect(reply).toContain('Closed "Send the Northwind deck to Priya"');
  });

  it('an unflagged check-back closes the loop it was asked about, with no card', async () => {
    const { passed, afterClose } = await withSql('passed-loop-closes-unflagged', async (sql) => {
      const run = await checkBack(sql, (ids) => ids.passed, undefined, false);
      return { ...run, passed: run.status(run.passed.id) };
    });
    expect(passed).toBe('done');
    expect(JSON.stringify(afterClose)).not.toContain('taint_needs_approval');
  });

  it('a loop still ahead stays open: closing it in a flagged run still needs the owner\'s card; unflagged, it closes', async () => {
    const { status, afterClose } = await withSql('ahead-loop-carded', async (sql) => {
      const run = await checkBack(sql, (ids) => ids.ahead);
      return { ...run, status: run.status(run.ahead.id) };
    });
    expect(status).toBe('open');
    expect(JSON.stringify(afterClose)).toContain('taint_needs_approval');
    const unflagged = await withSql('ahead-loop-unflagged', async (sql) => {
      const run = await checkBack(sql, (ids) => ids.ahead, undefined, false);
      return run.status(run.ahead.id);
    });
    expect(unflagged).toBe('done');
  });

  it('a loop due today with no time is not yet passed: closing it in a flagged run needs the card; one due yesterday closes', async () => {
    const { today, afterClose } = await withSql('date-only-loop-due-today', async (sql) => {
      const run = await checkBack(sql, (ids) => ids.dueToday);
      return { ...run, today: run.status(run.dueToday.id) };
    });
    expect(today).toBe('open');
    expect(JSON.stringify(afterClose)).toContain('taint_needs_approval');
    const after = await withSql('date-only-loop-due-yesterday', async (sql) => {
      const run = await checkBack(sql, (ids) => ids.dueYesterday);
      return run.status(run.dueYesterday.id);
    });
    expect(after).toBe('done');
  });

  it('passed agrees with the words the model reads, on the owner\'s own clock', async () => {
    await withSql('passed-agrees-with-words', async (sql) => {
      // 18:35 UTC on 20 Nov is 00:05 on 21 Nov in Kolkata.
      const now = Date.parse('2026-11-20T18:35:00Z');
      const book = loopBook(sql, { newId: () => crypto.randomUUID().slice(0, 6), now: () => now });
      const cases = [['2026-11-21', false], ['2026-11-21T18:00', false], ['2026-11-20', true], ['2026-11-20T23:30', true], ['2026-11-22', false]] as const;
      for (const [due, passed] of cases) {
        const loop = book.open({ title: `Due ${due}`, due });
        expect(book.passed(loop.id, now, 'Asia/Kolkata'), due).toBe(passed);
        expect(passedLocal(due, now, 'Asia/Kolkata') !== '', due).toBe(passed);
      }
      const rent = book.open({ title: 'Pay the rent', due: '2026-11-21' });
      expect(book.passed(rent.id, Date.parse('2026-11-21T18:30:00Z'), 'Asia/Kolkata')).toBe(true);
      book.close(rent.id, 'done');
      expect(book.passed(rent.id, Date.parse('2026-11-25T00:00:00Z'), 'Asia/Kolkata')).toBe(false);
    });
  });

  it('the owner\'s open loops say which have passed', async () => {
    await withSql('passed-loop-prompt', async (sql) => {
      const now = Date.parse('2026-11-19T10:00:00Z');
      const book = loopBook(sql, { newId: () => crypto.randomUUID().slice(0, 6), now: () => now });
      book.open({ title: 'Pitch rehearsal', due: '2026-11-16T09:00' });
      book.open({ title: 'Board call', due: '2026-11-21T09:00' });
      const prompt = openLoopsPrompt(book, 'UTC', 10_000, false, now);
      expect(prompt).toContain('Pitch rehearsal (due 2026-11-16 09:00, passed 3 days ago)');
      expect(prompt).toContain('Board call (due 2026-11-21 09:00)');
      expect(prompt).toContain('close it with close_loop instead of raising it again');
    });
  });
});
