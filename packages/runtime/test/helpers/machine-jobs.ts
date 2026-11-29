import type { TaskResult } from '@waldo/contracts';
import { isMachine, jobBook } from '../../src/tasks/jobs';
import { FINAL_OUTBOX_KEY, type FinalRecord } from '../../src/channels/telegram-final-outbox';

// What a reader job's worker reports when it found something: the jobs lane then applies it.
export const CHECKED: TaskResult = { status: 'done', summary: 'Checked the loops.', findings: [{ text: 'Nothing has moved on these yet.' }], proposals: [], left: [] };

// In an owner object: every queued machine job (an update sweep, a look-up) reports `result` the way its worker would, so the owner's next alarm pass
// applies it. Answers the ids it reported.
export const reportMachineJobs = (sql: SqlStorage, result: TaskResult = CHECKED): string[] => {
  const book = jobBook(sql, { now: Date.now, newId: () => crypto.randomUUID().slice(0, 12), newToken: () => crypto.randomUUID() });
  return book.open().filter(row => row.status === 'queued' && isMachine(row)).map(row => {
    book.report(book.startAttempt(row.id)!, result, { rounds: 1, costUsd: 0 });
    return row.id;
  });
};

// The owner's next two alarm passes: the jobs lane applies what the workers reported, then the outbox sends what the apply
// queued, once it falls due.
export const applyAndSend = async (owner: { alarm(): Promise<void> }, kv: DurableObjectStorage['kv']): Promise<void> => {
  await owner.alarm();
  kv.put(FINAL_OUTBOX_KEY, (kv.get<FinalRecord[]>(FINAL_OUTBOX_KEY) ?? []).map(record => ({ ...record, dueAt: Math.min(record.dueAt, Date.now() - 1) })));
  await owner.alarm();
};
