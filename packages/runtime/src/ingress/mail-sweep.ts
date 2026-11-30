import { newTraceId, type IngressMessage } from './queue';

// The slow mail safety sweep under ONE_LOOP. Gmail pushes are the fast path; a push Google never sends (a lapsed watch, a
// dropped Pub/Sub delivery) would otherwise leave mail unread until the next one. Every MAIL_SWEEP_EVERY_MS this hands each
// connected account to the same gmail converter a push reaches. The read starts at the account's own cursor, so a sweep
// that finds nothing new appends nothing, and one that overlaps a push is absorbed by the inbox dedupe keys.
export const MAIL_SWEEP_EVERY_MS = 6 * 3_600_000;
export const MAIL_SWEEP_KEY = 'inbox_mail_sweep_at_v1';

export type MailSweepDeps = Readonly<{
  doName: string;
  accounts: readonly string[];
  lastSweptAt: number | null;
  now: number;
  append(messages: readonly IngressMessage[]): Promise<unknown>;
  markSwept(at: number): void;
}>;

export const mailSafetySweep = async (deps: MailSweepDeps): Promise<number> => {
  if (deps.lastSweptAt !== null && deps.now - deps.lastSweptAt < MAIL_SWEEP_EVERY_MS) return 0;
  const slot = Math.floor(deps.now / MAIL_SWEEP_EVERY_MS);
  // history_id '0' is a marker only: the converter reads from the account's stored cursor, never from the pushed id.
  const messages: IngressMessage[] = deps.accounts.map(account => ({ v: 1, trace_id: newTraceId(), do_name: deps.doName, source: 'gmail', dedupe_key: `gmail_sweep:${account}:${slot}`, received_at: deps.now, payload: { account, history_id: '0' } }));
  if (messages.length) await deps.append(messages);
  deps.markSwept(deps.now);
  return messages.length;
};
