// Reserved sole owner of the raw Durable Object alarm slot (ADR-0065: a DO has one
// alarm slot; scattered setAlarm calls silently overwrite each other, so all alarm
// registration flows through this single seam). This is the only `.setAlarm(` in the
// repo — guard-setalarm exempts this exact file and blocks the call everywhere else.
// setAlarm is awaited so the caller observes alarm registration completion, not fire-and-forget.
export async function armAlarm(storage: Pick<DurableObjectStorage, 'setAlarm'>, scheduledTimeMs: number): Promise<void> {
  await storage.setAlarm(scheduledTimeMs);
}

export const APP_INBOX_DUE_KEY = 'app_inbox_due_v1';

// Admission publishes its payload and wake atomically before acknowledging the send.
export async function persistAppInboxWake(txn: DurableObjectTransaction, due: number): Promise<void> {
  await txn.put(APP_INBOX_DUE_KEY, due);
  const existing = await txn.getAlarm();
  await armAlarm(txn, existing === null ? due : Math.min(existing, due));
}

// Unsent app uploads expire here: the app lane drops each at its expiry (app-uploads). It is apart from the inbox's own
// wake, so an upload nobody sends never reads as an owner message waiting (owner-first).
export const APP_UPLOADS_DUE_KEY = 'app_uploads_due_v1';

export const WHATSAPP_PENDING_DUE_KEY = 'whatsapp_pending_due_v1';
export const WHATSAPP_INBOX_DUE_KEY = 'whatsapp_owner_inbox_due_v1';

// The jobs lane's next work: a task attempt to start or restart, a report to apply, a retried turn or a progress note.
export const TASK_JOBS_DUE_KEY = 'task_jobs_due_v1';

// Chats a drain made due a compaction, which runs in a later alarm pass than the one that ran the owner's turns.
export const COMPACTION_DUE_KEY = 'compaction_due_v1';

// The owner alarm handler's own retry after a failed pass; the pass that is that retry consumes it.
export const ALARM_RETRY_DUE_KEY = 'owner_alarm_retry_due_v1';
// The lane whose failure that retry is for. A retry recorded with no lane, as before lanes were kept, is the whole pass's.
export const ALARM_FAILED_LANE_KEY = 'owner_alarm_failed_lane_v1';
// When the next granted change of unknown outcome is due to be read back again (approvals.ts); the schedule lane settles it.
export const GRANT_SETTLE_DUE_KEY = 'grant_settle_due_v1';
// When the earliest held send is due to go (send-hold.ts); the schedule lane releases it.
export const SEND_HOLD_DUE_KEY = 'send_hold_due_v1';

// Every wake the owner object keeps, one persisted due key per lane. The arbiter arms the earliest of them, so a lane that
// arms a wake writes its key first and no re-arm can drop it. guard-wake-due-keys fails on a due key written in the
// runtime but missing here, and on a lane that arms the alarm without naming one.
export const WAKE_DUE_KEYS = [
  'imessage_owner_inbox_due_v1', 'imessage_final_outbox_due_v1', APP_INBOX_DUE_KEY, APP_UPLOADS_DUE_KEY,
  'telegram_final_outbox_due_v1', 'telegram_owner_inbox_due_v1', 'telegram_link_due_v1',
  'browser_owner_task_due_v1', 'common_browser_due_v1', 'common_browser_lease_due_v1', WHATSAPP_PENDING_DUE_KEY, WHATSAPP_INBOX_DUE_KEY,
  'mac_results_due_v1', 'agent_mail_due_v1', 'agent_mail_rule_due_v1', TASK_JOBS_DUE_KEY, COMPACTION_DUE_KEY, ALARM_RETRY_DUE_KEY, GRANT_SETTLE_DUE_KEY, SEND_HOLD_DUE_KEY,
] as const;

// The lanes of an owner alarm pass, each with the wakes of the work it runs; 'schedule' owns the schedule's next entry.
// A failure inside a lane holds that lane until its retry while the others run; a failure outside every lane, or in a
// second lane while one is held, holds the whole pass ('pass'). The retry's own key is the held lane's.
export const ALARM_LANES = {
  inbox: ['telegram_owner_inbox_due_v1', 'telegram_link_due_v1'],
  transport: ['telegram_final_outbox_due_v1'],
  schedule: [GRANT_SETTLE_DUE_KEY, SEND_HOLD_DUE_KEY],
  browser: ['browser_owner_task_due_v1', 'common_browser_due_v1', 'common_browser_lease_due_v1'],
  app: [APP_INBOX_DUE_KEY, APP_UPLOADS_DUE_KEY],
  imessage: ['imessage_owner_inbox_due_v1', 'imessage_final_outbox_due_v1'],
  mac: ['mac_results_due_v1'],
  mail: ['agent_mail_due_v1', 'agent_mail_rule_due_v1'],
  whatsapp: [WHATSAPP_PENDING_DUE_KEY],
  whatsapp_turns: [WHATSAPP_INBOX_DUE_KEY],
  jobs: [TASK_JOBS_DUE_KEY],
  compaction: [COMPACTION_DUE_KEY],
} as const satisfies Readonly<Record<string, readonly (typeof WAKE_DUE_KEYS)[number][]>>;
export type AlarmLane = keyof typeof ALARM_LANES | 'pass';
// Lanes no hold delays: their work catches its own failures and defers its own wake, so no failure is ever recorded against
// them, and a hold elsewhere (another lane, or the whole pass) never pushes their wake back to its retry. WhatsApp turns are
// one: an owner waiting on a reply must not wait out another lane's backoff.
const UNHELD_LANES: ReadonlySet<AlarmLane | null | undefined> = new Set<AlarmLane>(['whatsapp_turns']);
const LANE_OF = new Map<string, AlarmLane>(Object.entries(ALARM_LANES).flatMap(([lane, keys]) => keys.map(key => [key, lane as AlarmLane])));

// The lane a failed pass left waiting, while its retry is still ahead. The one test of it: the handler's, on whether a pass
// is that retry, and the arbiter's, on whose wakes wait.
export function heldLane(retryDue: number | null | undefined, lane: AlarmLane | null | undefined, now: number): AlarmLane | null {
  return retryDue != null && retryDue > now ? lane ?? 'pass' : null;
}

// A lane a failed pass can name. The browser lane only hands its work to waitUntil, so it can't fail a pass; its wakes are
// still its own. WhatsApp turns catch their own failures (UNHELD_LANES).
type FailingLane = Exclude<AlarmLane, 'pass' | 'browser' | 'whatsapp_turns'>;
// What a lane of an alarm pass throws, so the handler holds that lane: keyed by the lane, never by the error's message.
export class AlarmLaneFailure extends Error {
  constructor(readonly lane: FailingLane, cause: unknown) { super(`alarm lane ${lane} failed`, { cause }); }
}
// Runs one lane of a pass unless it is the held one.
export async function runLane(lane: FailingLane, held: AlarmLane | null, work: () => Promise<unknown>): Promise<void> {
  if (held === lane || held === 'pass') return;
  try { await work(); } catch (error) { throw error instanceof AlarmLaneFailure ? error : new AlarmLaneFailure(lane, error); }
}

// Wake for a WhatsApp payload admitted but not finished. Keeps an earlier alarm; never touches the Telegram due keys.
export async function armWhatsappPendingWake(storage: DurableObjectStorage, due: number): Promise<void> {
  const existing = await storage.getAlarm();
  await armAlarm(storage, existing === null ? due : Math.min(existing, due));
}

// The jobs wake written in the caller's synchronous commit, beside the job row it is for. The key moves earlier, never later.
// A wake that commits with its row survives an alarm arm that never runs: every later arbitration arms from the key.
export function commitTaskJobsWake(kv: Pick<SyncKvStorage, 'get' | 'put'>, due: number): void {
  const held = kv.get<number | null>(TASK_JOBS_DUE_KEY);
  kv.put(TASK_JOBS_DUE_KEY, typeof held === 'number' ? Math.min(held, due) : due);
}

// The jobs lane's due time, written in the caller's own transaction beside the job it is for. The arbiter arms the earliest
// due key, so a pass that stops before armTaskJobsWake still leaves the wake behind.
export function holdTaskJobsDue(kv: DurableObjectStorage['kv'], due: number): void {
  const held = kv.get<number | null>(TASK_JOBS_DUE_KEY);
  kv.put(TASK_JOBS_DUE_KEY, held === undefined || held === null ? due : Math.min(held, due));
}
// A jobs wake from outside the alarm pass (a worker's report, a new task): the key moves earlier, never later, and the alarm
// slot moves earlier only, so no other lane's wake is dropped.
export async function armTaskJobsWake(storage: DurableObjectStorage, due: number): Promise<void> {
  const held = await storage.get<number | null>(TASK_JOBS_DUE_KEY);
  const next = held === undefined || held === null ? due : Math.min(held, due);
  await storage.put(TASK_JOBS_DUE_KEY, next);
  const existing = await storage.getAlarm();
  await armAlarm(storage, Math.max(Date.now() + 250, existing === null ? next : Math.min(existing, next)));
}

// A read-back wake from outside the alarm pass: the key and the alarm slot move earlier only.
export async function armGrantSettleWake(storage: DurableObjectStorage, due: number): Promise<void> {
  const held = await storage.get<number | null>(GRANT_SETTLE_DUE_KEY);
  await storage.put(GRANT_SETTLE_DUE_KEY, held === undefined || held === null ? due : Math.min(held, due));
  const existing = await storage.getAlarm();
  await armAlarm(storage, Math.max(Date.now() + 250, existing === null ? due : Math.min(existing, due)));
}

// A held send's wake: the key moves earlier only, written before the first await so it commits with the held row; then
// the alarm slot moves earlier only.
export async function armSendHoldWake(storage: DurableObjectStorage, due: number): Promise<void> {
  const held = storage.kv.get<number | null>(SEND_HOLD_DUE_KEY);
  storage.kv.put(SEND_HOLD_DUE_KEY, typeof held === 'number' ? Math.min(held, due) : due);
  const existing = await storage.getAlarm();
  await armAlarm(storage, Math.max(Date.now() + 250, existing === null ? due : Math.min(existing, due)));
}

export async function armCompactionWake(storage: DurableObjectStorage, due: number): Promise<void> {
  const held = await storage.get<number | null>(COMPACTION_DUE_KEY);
  await storage.put(COMPACTION_DUE_KEY, held === undefined || held === null ? due : Math.min(held, due));
  const existing = await storage.getAlarm();
  await armAlarm(storage, Math.max(Date.now() + 250, existing === null ? due : Math.min(existing, due)));
}

// A failed owner alarm pass retries no later than this.
export const ALARM_RETRY_CAP_MS = 30 * 60_000;
// How long a failed alarm pass waits before the next attempt: the platform's own retry curve (2 s, doubling) plus a fixed
// share of up to a quarter more, taken from the object's id so owners that fail together retry apart, capped at capMs.
export function alarmRetryDelay(streak: number, objectId: string, capMs: number): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < objectId.length; i++) hash = Math.imul(hash ^ objectId.charCodeAt(i), 0x01000193) >>> 0;
  return Math.min(Math.floor(2_000 * 2 ** Math.min(streak - 1, 20) * (1 + hash / 2 ** 32 / 4)), capMs);
}

// The schedule's next entry for a re-arm that must not wake the schedule: an object with no schedule (a Telegram link's
// routing object), or an owner whose scheduled jobs must not run now. guard-wake-due-keys fails on a bare null in its place.
export const NO_SCHEDULE_WAKE = null;

type PassRearm = Readonly<{ scheduleDue: number | null; retryDelayMs: number }>;
// The re-arms of an alarm pass in flight, keyed by its object's storage. Inside the handler the arbiter only records them,
// and the pass applies the last one once its work completes. A delete there could cancel the platform's retry of a pass
// that then dies, and an arm made mid-pass would outlive a later re-arm that holds the schedule. A pass that completes
// while a lane waits always re-arms, so the retry it holds stays in the slot whatever the work re-armed.
const passRearms = new WeakMap<DurableObjectStorage, PassRearm | null>();
export async function alarmPass(storage: DurableObjectStorage, work: () => Promise<void>): Promise<void> {
  passRearms.set(storage, null);
  let last: PassRearm | null | undefined;
  try { await work(); last = passRearms.get(storage); } finally { passRearms.delete(storage); }
  const now = Date.now();
  if (last || heldLane(await storage.get<number>(ALARM_RETRY_DUE_KEY), null, now)) await arbitrate(storage, last?.scheduleDue ?? null, now, last?.retryDelayMs ?? REARM_FLOOR_MS, false);
}

// The one arbiter: arms the earliest of the schedule's next entry and every listed lane's wake, never sooner than the
// retry delay. While a failed pass's lane waits for its retry, that lane's wakes arm no sooner than the retry, and the
// other lanes' arm as due; a whole-pass hold holds them all. Outside a pass, with only the held lane's work due, an earlier
// wake already in the slot stays (the platform's retry of a pass that died, or an admission's); otherwise the retry goes in.
// With nothing due, a re-arm outside the handler clears the alarm; a pass leaves it. The schedule's next entry is not a
// persisted key, so a caller passes it (Scheduler.rearm reads it) or the re-arm drops that wake.
export async function rearmSharedAlarm(storage: DurableObjectStorage, scheduleDue: number | null, now: number, retryDelayMs = REARM_FLOOR_MS): Promise<void> {
  if (passRearms.has(storage)) { passRearms.set(storage, { scheduleDue, retryDelayMs }); return; }
  await arbitrate(storage, scheduleDue, now, retryDelayMs, true);
}

// When each kept wake can run: its due time, or the retry's for a lane a failed pass holds. `free` says one runs as due.
async function wakeBounds(storage: DurableObjectStorage, scheduleDue: number | null, now: number): Promise<Readonly<{ bounds: number[]; free: boolean }>> {
  const retryDue = (await storage.get<number | null>(ALARM_RETRY_DUE_KEY)) ?? null;
  const held = heldLane(retryDue, await storage.get<AlarmLane>(ALARM_FAILED_LANE_KEY), now);
  const bounds: number[] = [];
  let free = false;
  const add = (lane: AlarmLane | null | undefined, due: number) => {
    if (!UNHELD_LANES.has(lane) && (held === 'pass' || (held !== null && lane === held))) bounds.push(Math.max(due, retryDue!));
    else { bounds.push(due); free = true; }
  };
  if (scheduleDue !== null) add('schedule', scheduleDue);
  for (const key of WAKE_DUE_KEYS) {
    const due = (await storage.get<number | null>(key)) ?? null;
    if (due !== null) add(key === ALARM_RETRY_DUE_KEY ? held : LANE_OF.get(key), due);
  }
  return { bounds, free };
}

// The soonest a re-arm sets the alarm. A wake written for now (an admission's now + 250 ms) is due by then.
const REARM_FLOOR_MS = 250;
// Whether no kept wake can run before the arbiter's floor. A pass that finds none has nothing to run: its re-arm would set
// the alarm for the same wake, no sooner.
export async function nothingDueBy(storage: DurableObjectStorage, scheduleDue: number | null, now: number): Promise<boolean> {
  const { bounds } = await wakeBounds(storage, scheduleDue, now);
  return !bounds.length || Math.min(...bounds) > now + REARM_FLOOR_MS;
}

async function arbitrate(storage: DurableObjectStorage, scheduleDue: number | null, now: number, retryDelayMs: number, outside: boolean): Promise<void> {
  const { bounds, free } = await wakeBounds(storage, scheduleDue, now);
  if (!bounds.length) { if (outside) await storage.deleteAlarm(); return; }
  const wake = Math.max(Math.min(...bounds), now + retryDelayMs);
  if (outside && !free) {
    const armed = await storage.getAlarm();
    if (armed !== null && armed <= wake) return;
  }
  await armAlarm(storage, wake);
}

// Commit transport data and its wake together. Preserve an earlier scheduled alarm.
export async function persistTransportWake(storage: DurableObjectStorage, records: unknown, due: number | null): Promise<void> {
  await storage.transaction(async txn => {
    await txn.put({ telegram_final_outbox_v1: records, telegram_final_outbox_due_v1: due });
    if (due !== null) {
      const existing = await txn.getAlarm();
      await armAlarm(txn, Math.max(Date.now() + 250, existing === null ? due : Math.min(existing, due)));
    }
  });
}

// Inbox admission ACK is permitted only after this transaction commits its wake.
export async function persistInboxWake(txn: DurableObjectTransaction, records: unknown, due: number | null): Promise<void> {
  await txn.put({ telegram_owner_inbox_v1: records, telegram_owner_inbox_due_v1: due });
  if (due !== null) {
    const existing = await txn.getAlarm();
    await armAlarm(txn, Math.max(Date.now() + 250, existing === null ? due : Math.min(existing, due)));
  }
}
