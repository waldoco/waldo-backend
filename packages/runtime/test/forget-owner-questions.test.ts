import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { answerQuestion, askQuestion, ownerQuestions, type ResumePort } from '../src/output/questions';
import { toldToday } from '../src/output/told-today';
import { activityPage } from '../src/output/activity-log';

const T = Date.UTC(2026, 10, 29, 9, 0, 0);
const inDo = (name: string, work: (state: DurableObjectState) => Promise<void> | void) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(name)), async (_i, state) => work(state));

describe('question cards resume the same run', () => {
  it('the first answer is stored, told and resumes the waiter once; later answers from any surface do not', async () => {
    await inDo('q-first', async state => {
      const questions = ownerQuestions(state.storage.sql), told = toldToday(state.storage.sql);
      const resume = vi.fn<ResumePort>(async () => undefined);
      const deps = { questions, told, resume, transaction: <T,>(work: () => T) => state.storage.transactionSync(work) };
      askQuestion({ questions, told }, { id: 'q1', at: T, question: 'Which calendar?', options: [{ id: 'w', label: 'Work' }, { id: 'h', label: 'Home' }], waiter: { kind: 'task', jobId: 'job-1' }, surface: 'app' });
      expect(await answerQuestion(deps, { id: 'q1', answer: { optionId: 'w' }, at: T + 1, surface: 'whatsapp' })).toBe('resumed');
      expect(await answerQuestion(deps, { id: 'q1', answer: { text: 'home' }, at: T + 2, surface: 'app' })).toBe('already_answered');
      expect(resume).toHaveBeenCalledTimes(1);
      expect(resume).toHaveBeenCalledWith({ kind: 'task', jobId: 'job-1' }, { questionId: 'q1', question: 'Which calendar?', answer: 'Work' });
      expect(told.since(T).map(r => [r.id, r.kind, r.refersTo])).toEqual([['question:q1', 'said', null], ['answer:q1', 'reply', 'question:q1']]);
    });
  });
  it('refuses free text on an options-only question, an unknown option, an expired or withdrawn question', async () => {
    await inDo('q-refuse', async state => {
      const questions = ownerQuestions(state.storage.sql), told = toldToday(state.storage.sql), resume = vi.fn<ResumePort>(async () => undefined);
      const deps = { questions, told, resume, transaction: <T,>(work: () => T) => state.storage.transactionSync(work) };
      questions.ask({ id: 'only', at: T, question: 'A or B?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], optionsOnly: true, waiter: { kind: 'run', runId: 'r' } });
      questions.ask({ id: 'soon', at: T, expiresAt: T + 10, question: 'Now?', waiter: { kind: 'run', runId: 'r' } });
      questions.ask({ id: 'gone', at: T, question: 'Still?', waiter: { kind: 'run', runId: 'r' } });
      questions.withdraw('gone');
      expect(await answerQuestion(deps, { id: 'only', answer: { text: 'C' }, at: T + 1, surface: 'app' })).toBe('option_only');
      expect(await answerQuestion(deps, { id: 'only', answer: { optionId: 'c' }, at: T + 1, surface: 'app' })).toBe('not_found');
      expect(await answerQuestion(deps, { id: 'soon', answer: { text: 'yes' }, at: T + 10, surface: 'app' })).toBe('expired');
      expect(await answerQuestion(deps, { id: 'gone', answer: { text: 'yes' }, at: T + 1, surface: 'app' })).toBe('withdrawn');
      expect(await answerQuestion(deps, { id: 'nope', answer: { text: 'yes' }, at: T + 1, surface: 'app' })).toBe('not_found');
      expect(resume).not.toHaveBeenCalled();
      expect(() => questions.ask({ id: 'bad', at: T, question: 'x', options: [{ id: 'a', label: 'A' }], optionsOnly: true, waiter: { kind: 'run', runId: 'r' } })).toThrow();
    });
  });
  it('a forget deletes owner_questions rows carrying the forgotten text in the question, options or answer', async () => {
    await inDo('q-forget', state => {
      const questions = ownerQuestions(state.storage.sql);
      questions.ask({ id: 'a', at: T, question: 'Should I tell Priya Marsh?', waiter: { kind: 'run', runId: 'r' } });
      questions.ask({ id: 'b', at: T, question: 'Who?', options: [{ id: 'p', label: 'Priya Marsh' }, { id: 'l', label: 'Leon' }], waiter: { kind: 'run', runId: 'r' } });
      questions.ask({ id: 'c', at: T, question: 'Keep?', waiter: { kind: 'run', runId: 'r' } });
      expect(questions.forget(['priya marsh'])).toBe(2);
      expect(JSON.stringify(state.storage.sql.exec('SELECT * FROM owner_questions').toArray())).not.toContain('Priya');
    });
  });
});

describe('activity log page', () => {
  it('lists Waldo\'s rows newest first with reasons, live undo only, and feedback folded in; pages back', async () => {
    await inDo('activity', state => {
      const told = toldToday(state.storage.sql);
      told.recordWaldo({ id: 's', at: T, surface: 'whatsapp', kind: 'said', text: 'Brief', providerIds: ['wamid.1'] });
      told.recordWaldo({ id: 'd', at: T + 1, surface: null, kind: 'did', text: 'Moved focus block', reason: 'the 3pm clashed', undoRef: 'u-d', undoUntil: T + 1000 });
      told.recordWaldo({ id: 'x', at: T + 2, surface: null, kind: 'did', text: 'Archived mail', undoRef: 'u-x', undoUntil: T + 5 });
      told.recordWaldo({ id: 'n', at: T + 3, surface: null, kind: 'declined', text: 'reply to recruiter', reason: 'you said to leave recruiters' });
      told.recordOwner({ id: 'r', at: T + 4, surface: 'whatsapp', kind: 'reaction', text: '👍', refersTo: { providerId: 'wamid.1' } });
      const page = activityPage(told.since(T), T + 10);
      expect(page.items.map(i => [i.id, i.kind, i.undo?.token ?? null, i.feedback.reactions])).toEqual([['n', 'declined', null, []], ['x', 'did', null, []], ['d', 'did', 'u-d', []], ['s', 'said', null, ['👍']]]);
      expect(page.next_cursor).toBeNull();
    });
  });
  it('pages by (time, seq): rows written at the same instant are neither skipped nor repeated at a page boundary', async () => {
    await inDo('activity-cursor', state => {
      const told = toldToday(state.storage.sql);
      for (let i = 0; i < 60; i += 1) told.recordWaldo({ id: `same:${i}`, at: T, surface: 'app', kind: 'said', text: `m${i}` });
      const first = activityPage(told.since(T), T + 1);
      expect(first.items).toHaveLength(50);
      const second = activityPage(told.since(T), T + 1, first.next_cursor!);
      expect(second.next_cursor).toBeNull();
      expect(new Set([...first.items, ...second.items].map(i => i.id)).size).toBe(60);
      expect(() => activityPage(told.since(T), T + 1, 'garbage')).toThrow('cursor');
    });
  });
});
