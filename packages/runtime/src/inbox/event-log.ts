// The brain's continuous event log, per owner, in its Durable Object: one ordered row per hop from webhook to delivery,
// joined by trace id. Labels are closed lists; ref is a provider id or fact pointer, never content or a health value.
export const EVENT_STAGES = ['webhook', 'queued', 'delivered', 'fact', 'run_started', 'tool', 'decision', 'outbox', 'delivered_to_owner', 'failed'] as const;
export type EventStage = (typeof EVENT_STAGES)[number];
export type BrainEvent = Readonly<{ seq: number; at: number; trace_id: string | null; stage: EventStage; source: string; ref: string | null }>;
const SOURCE = /^[a-z_]{1,32}$/;
const REF = /^[A-Za-z0-9:._@-]{1,200}$/;

export const eventLog = (sql: SqlStorage, now: () => number = Date.now) => {
  sql.exec('CREATE TABLE IF NOT EXISTS brain_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, trace_id TEXT, stage TEXT NOT NULL, source TEXT NOT NULL, ref TEXT)');
  sql.exec('CREATE INDEX IF NOT EXISTS brain_events_trace ON brain_events (trace_id, seq)');
  return {
    record(event: Readonly<{ trace_id?: string | null; stage: EventStage; source: string; ref?: string | null }>): number | null {
      if (!EVENT_STAGES.includes(event.stage) || !SOURCE.test(event.source) || (event.ref != null && !REF.test(event.ref))) return null;
      return sql.exec<{ seq: number }>('INSERT INTO brain_events (at, trace_id, stage, source, ref) VALUES (?, ?, ?, ?, ?) RETURNING seq', now(), event.trace_id ?? null, event.stage, event.source, event.ref ?? null).one().seq;
    },
    since: (cursor: number, limit: number): readonly BrainEvent[] => sql.exec<BrainEvent>('SELECT seq, at, trace_id, stage, source, ref FROM brain_events WHERE seq > ? ORDER BY seq LIMIT ?', cursor, Math.min(Math.max(1, limit), 500)).toArray(),
    trace: (traceId: string): readonly BrainEvent[] => sql.exec<BrainEvent>('SELECT seq, at, trace_id, stage, source, ref FROM brain_events WHERE trace_id = ? ORDER BY seq', traceId).toArray(),
    // Rows older than keepMs go; the log is operational history, not memory.
    prune: (keepMs: number): void => { sql.exec('DELETE FROM brain_events WHERE at < ?', now() - keepMs); },
    erase: (): void => { sql.exec('DELETE FROM brain_events'); },
  };
};
export type EventLog = ReturnType<typeof eventLog>;
