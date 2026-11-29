import type { ToldSurface, ToldTodayStore } from './told-today';

// Questions Waldo asks mid-run (ruling 20): the run records the question and what it is waiting in, the owner answers on any
// surface, and the first answer resumes that same run. A task worker's run waits as a task job in awaiting_owner and resumes from
// its checkpoint; a brain run continues with the answer as its next event. This module keeps the question and its one answer;
// resuming is the caller's (ResumePort), called once, after the answer is stored, outside this transaction.
type Sql = Pick<SqlStorage, 'exec'>;

export type QuestionWaiter = Readonly<{ kind: 'task'; jobId: string } | { kind: 'run'; runId: string }>;
export type QuestionOption = Readonly<{ id: string; label: string }>;
export type QuestionRow = Readonly<{ id: string; askedAt: number; expiresAt: number | null; question: string; options: readonly QuestionOption[];
  optionsOnly: boolean; waiter: QuestionWaiter; state: 'open' | 'answered' | 'expired' | 'withdrawn'; answer: string | null; answeredAt: number | null; surface: string | null }>;
export type QuestionAnswer = Readonly<{ optionId: string } | { text: string }>;
export type AnswerOutcome = Readonly<
  | { state: 'resumed'; waiter: QuestionWaiter; answer: string; question: string }
  | { state: 'already_answered' | 'expired' | 'withdrawn' | 'not_found' | 'option_only' }
>;
// Session B wires this: hand the answer to the waiting run exactly once.
export type ResumePort = (waiter: QuestionWaiter, answer: Readonly<{ questionId: string; question: string; answer: string }>) => Promise<void>;

const DDL = `CREATE TABLE IF NOT EXISTS owner_questions (
  id TEXT PRIMARY KEY, asked_at INTEGER NOT NULL, expires_at INTEGER, question TEXT NOT NULL, options_json TEXT NOT NULL DEFAULT '[]',
  options_only INTEGER NOT NULL CHECK (options_only IN (0, 1)), waiter_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'expired', 'withdrawn')), answer TEXT, answered_at INTEGER, surface TEXT,
  CHECK ((state = 'answered') = (answer IS NOT NULL AND answered_at IS NOT NULL)))`;
type Raw = { id: string; asked_at: number; expires_at: number | null; question: string; options_json: string; options_only: number; waiter_json: string;
  state: QuestionRow['state']; answer: string | null; answered_at: number | null; surface: string | null };
const toRow = (raw: Raw): QuestionRow => ({ id: raw.id, askedAt: raw.asked_at, expiresAt: raw.expires_at, question: raw.question,
  options: JSON.parse(raw.options_json) as QuestionOption[], optionsOnly: raw.options_only === 1, waiter: JSON.parse(raw.waiter_json) as QuestionWaiter,
  state: raw.state, answer: raw.answer, answeredAt: raw.answered_at, surface: raw.surface });
export const QUESTIONS_KEPT_MS = 8 * 24 * 60 * 60_000;

export const ownerQuestions = (sql: Sql) => {
  sql.exec(DDL);
  const get = (id: string): QuestionRow | undefined => sql.exec<Raw>('SELECT * FROM owner_questions WHERE id = ?', id).toArray().map(toRow)[0];
  return {
    get,
    ask(input: Readonly<{ id: string; at: number; expiresAt?: number; question: string; options?: readonly QuestionOption[]; optionsOnly?: boolean; waiter: QuestionWaiter }>): QuestionRow {
      const options = input.options ?? [];
      if (!input.question.trim()) throw new Error('a question needs words');
      if (input.optionsOnly && options.length < 2) throw new Error('an options-only question offers at least two');
      if (new Set(options.map(option => option.id)).size !== options.length) throw new Error('option ids must be distinct');
      const known = get(input.id);
      if (known) return known;
      sql.exec("INSERT INTO owner_questions (id, asked_at, expires_at, question, options_json, options_only, waiter_json, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'open')",
        input.id, input.at, input.expiresAt ?? null, input.question, JSON.stringify(options), input.optionsOnly ? 1 : 0, JSON.stringify(input.waiter));
      return get(input.id)!;
    },
    // Stores the first answer and returns what to resume; any later answer, from any surface, is told the first one stands.
    answer(id: string, given: QuestionAnswer, at: number, surface: string): AnswerOutcome {
      const row = get(id);
      if (!row) return { state: 'not_found' };
      if (row.state === 'answered') return { state: 'already_answered' };
      if (row.state === 'withdrawn') return { state: 'withdrawn' };
      if (row.state === 'expired' || (row.expiresAt !== null && at >= row.expiresAt)) {
        sql.exec("UPDATE owner_questions SET state = 'expired' WHERE id = ? AND state = 'open'", id);
        return { state: 'expired' };
      }
      let text: string;
      if ('optionId' in given) {
        const option = row.options.find(candidate => candidate.id === given.optionId);
        if (!option) return { state: 'not_found' };
        text = option.label;
      } else {
        if (row.optionsOnly) return { state: 'option_only' };
        text = given.text.trim();
        if (!text) return { state: 'not_found' };
      }
      sql.exec("UPDATE owner_questions SET state = 'answered', answer = ?, answered_at = ?, surface = ? WHERE id = ? AND state = 'open'", text, at, surface, id);
      return { state: 'resumed', waiter: row.waiter, answer: text, question: row.question };
    },
    withdraw(id: string): boolean {
      if (get(id)?.state !== 'open') return false;
      sql.exec("UPDATE owner_questions SET state = 'withdrawn' WHERE id = ?", id);
      return true;
    },
    open(now: number): readonly QuestionRow[] {
      return sql.exec<Raw>("SELECT * FROM owner_questions WHERE state = 'open' AND (expires_at IS NULL OR expires_at > ?) ORDER BY asked_at", now).toArray().map(toRow);
    },
    forget(texts: readonly string[]): number {
      let removed = 0;
      for (const needle of texts.map(text => text.trim().toLowerCase()).filter(Boolean)) {
        const where = "instr(lower(question), ?) > 0 OR instr(lower(coalesce(answer, '')), ?) > 0 OR instr(lower(options_json), ?) > 0";
        removed += sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM owner_questions WHERE ${where}`, needle, needle, needle).one().n;
        sql.exec(`DELETE FROM owner_questions WHERE ${where}`, needle, needle, needle);
      }
      return removed;
    },
    prune(now: number): void { sql.exec("DELETE FROM owner_questions WHERE state <> 'open' AND asked_at < ?", now - QUESTIONS_KEPT_MS); },
  };
};
export type OwnerQuestions = ReturnType<typeof ownerQuestions>;

// The answer path every surface calls (app card, a WhatsApp or iMessage reply the brain matched to the question). The answer is
// stored and told (as the owner's reply to the question's told row) in the caller's transaction, then the run is resumed once.
// ResumePort must be durable (enqueue the job's resume or the brain's next event), so a crash after the store still resumes.
export const askQuestion = (deps: Readonly<{ questions: OwnerQuestions; told: ToldTodayStore }>, input: Parameters<OwnerQuestions['ask']>[0] & Readonly<{ surface: ToldSurface | null }>): QuestionRow => {
  const row = deps.questions.ask(input);
  deps.told.recordWaldo({ id: `question:${row.id}`, at: row.askedAt, surface: input.surface, kind: 'said', text: row.question });
  return row;
};
export const answerQuestion = async (deps: Readonly<{ questions: OwnerQuestions; told: ToldTodayStore; resume: ResumePort; transaction<T>(work: () => T): T }>,
  input: Readonly<{ id: string; answer: QuestionAnswer; at: number; surface: ToldSurface }>): Promise<AnswerOutcome['state']> => {
  const outcome = deps.transaction(() => {
    const answered = deps.questions.answer(input.id, input.answer, input.at, input.surface);
    if (answered.state === 'resumed') {
      deps.told.recordOwner({ id: `answer:${input.id}`, at: input.at, surface: input.surface, kind: 'reply', text: answered.answer, refersTo: { toldId: `question:${input.id}` } });
    }
    return answered;
  });
  if (outcome.state === 'resumed') await deps.resume(outcome.waiter, { questionId: input.id, question: outcome.question, answer: outcome.answer });
  return outcome.state;
};
