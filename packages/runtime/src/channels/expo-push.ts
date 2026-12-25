import { withRequestTimeout } from '../identity/request-timeout';
import { numericHealthIn } from '../scribe/sanitiser';
import { APPROVAL_PUSH_CATEGORY, CHECK_UP_PUSH_CATEGORY, CHECK_UP_PUSH_CHANNEL, pushNotificationSchema, type PushNotification } from '../../../contracts/src/ui/notification';

// Expo's push service, which delivers through APNs and FCM. The directory releases only tokens registered under expo.
const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
// Each push has a fixed line per trigger and the ids the app opens, never health or email content. An approval push names
// the approval it opens, which the caller adds; the text never says what it suggests or why. An update push may name the
// day card it revised.
export const PUSHES = {
  brief: { body: 'Your Daily Brief is ready', data: { trigger: 'brief', variant: 'morning', card_ref: 'card:brief' } },
  approval: { body: 'Waldo has a suggestion for your day', data: { trigger: 'approval' } },
  prep: { body: 'Waldo has a note before your next meeting', data: { trigger: 'pre_activity_spot' } },
  update: { body: 'Waldo has an update to your day', data: { trigger: 'update' } },
  event: { body: 'Waldo has a new notice for you', data: { trigger: 'event' } },
  // A copy of an app message WhatsApp's closed window keeps: it opens Main chat as an event does, and, already admitted as the
  // message it copies, it is no interruption of its own (the owner's limits apply to events only).
  copy: { body: 'Waldo has a new message for you', data: { trigger: 'event' } },
  // Any other message Waldo writes to the app chat outside a turn (a reminder, a card, a report, a notice): the message was
  // admitted when it was sent, so its push counts on the proactive ceiling and holds in quiet hours like the rest.
  message: { body: 'Waldo has a new message for you', data: { trigger: 'event' } },
  // Waldo's answer to a message the owner sent in the app. The owner just wrote, so quiet hours do not hold it and it has a
  // ceiling of its own; the app decides whether to show it while it is open.
  reply: { body: 'Waldo replied', data: { trigger: 'event' } },
  // A check-up's message, silent (no sound, Android's low-importance channel, iOS's passive level). One that asks how an event
  // went carries the check-up category, so the owner can answer from the notification.
  check_up: { body: 'Waldo checked up on your day', data: { trigger: 'check_up' } },
  check_up_ask: { body: 'Waldo checked up on your day', data: { trigger: 'check_up' } },
} as const satisfies Record<string, Readonly<{ body: string; data: Omit<PushNotification, 'approval_id'> }>>;
export type PushKind = keyof typeof PUSHES;

// A meeting's title as a push may show it on the lock screen. The owner chose to see titles there, but a stranger's invite
// writes its own: a title with anything shaped like a host (a link with or without its scheme, an email address) or a health
// value is not shown at all, and the caller sends its fixed line. A destination rule, held where the body is written.
// The checks read a folded copy, so a lookalike cannot slip past them: NFKC turns fullwidth and leader dots, a fullwidth "@"
// and fullwidth digits into their plain forms, the ideographic stops become ".", and a defanged "[.]" or " .co" reads as the
// dot it stands for. Invisible format characters (zero-width, bidi controls) are dropped from the title shown as well.
export const PUSH_TITLE_CHARS = 60;
const HOST = /[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.\p{L}{2,24}(?![\p{L}\p{N}])|:\/\/|@/u;
const folded = (text: string) => text.normalize('NFKC').replace(/\u3002/g, '.').replace(/[[({]\.[\])}]/g, '.').replace(/\s+\.(?=\p{L})/gu, '.');
export const pushTitle = (title: unknown): string | null => {
  const plain = typeof title === 'string' ? title.replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim() : '';
  const probe = folded(plain);
  if (!plain || HOST.test(probe) || numericHealthIn(probe)) return null;
  return plain.length <= PUSH_TITLE_CHARS ? plain : `${plain.slice(0, PUSH_TITLE_CHARS - 1).trim()}…`;
};
// No push keeps a daily count: each message Waldo sends pushes once, and whether to send it at all is the model's judgment,
// under the owner's own limits (OwnerPushDeps.held) and quiet hours. Replies close together say the same "Waldo replied", so
// they coalesce into one push. Unasked pushes keep only an hourly loop breaker, which no hour of real messages reaches.
export const REPLY_PUSH_COALESCE_MS = 30_000;
export const UNASKED_PUSHES_PER_HOUR = 30;
const REPLY_LAST_KEY = 'app_push_reply_last_v2';
const UNASKED_HOUR_KEY = 'app_push_unasked_hour_v2';
const HOUR_MS = 60 * 60_000;
// Expo's ticket for each push it accepted, until its receipt is read: Expo has the receipt about 15 minutes after the send
// and keeps it for a day. A ticket names its device so a receipt that says the token is dead retires that registration.
const TICKETS_KEY = 'app_push_tickets_v1';
const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
export const RECEIPT_AFTER_MS = 15 * 60_000;
const RECEIPT_KEPT_MS = 24 * 60 * 60_000;
const MAX_TICKETS = 100;
type Ticket = Readonly<{ id: string; installation_id: string; device_epoch: number; at: number }>;
const MAX_TARGETS = 10;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export type PushTarget = Readonly<{ installation_id: string; device_epoch: number; token: string }>;
export type OwnerPushDeps = Readonly<{
  // Expo's access token for the project. Without it push is not configured and nothing is sent.
  accessToken: string | undefined;
  kv: Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void }>;
  // The owner's active Expo devices with their tokens, read for this send and never kept.
  targets(): Promise<unknown>;
  // Drops a registration Expo says its device no longer holds, fenced on the epoch that was read.
  retire(target: Pick<PushTarget, 'installation_id' | 'device_epoch'>): Promise<unknown>;
  send: typeof fetch;
  // Unused since the daily counts went; kept optional until OwnerDO stops passing it.
  today?(): string;
  quiet(): boolean;
  log(code: string, count: number): void;
  // The owner's own limits on a push of this kind, past quiet hours: why it is held, or null. A push it lets through is
  // charged to them by spent, when it is counted.
  held?(kind: PushKind): string | null;
  spent?(kind: PushKind): void;
  now?(): number;
}>;

export const readTargets = (value: unknown): readonly PushTarget[] => {
  if (!Array.isArray(value) || value.length > MAX_TARGETS) throw new Error('push targets unavailable');
  return value.map(row => {
    const target = row as Partial<PushTarget>;
    if (!target || typeof target.installation_id !== 'string' || !uuid.test(target.installation_id) || !Number.isSafeInteger(target.device_epoch)
      || target.device_epoch! < 1 || typeof target.token !== 'string' || !target.token || target.token.length > 4096) throw new Error('push targets unavailable');
    return { installation_id: target.installation_id, device_epoch: target.device_epoch!, token: target.token };
  });
};
export const unregistered = (ticket: unknown) => {
  const answer = ticket as { status?: unknown; details?: { error?: unknown } } | null;
  return answer?.status === 'error' && answer.details?.error === 'DeviceNotRegistered';
};

const SILENT = { priority: 'normal', channelId: CHECK_UP_PUSH_CHANNEL, interruptionLevel: 'passive' } as const;
const pushStyle = (kind: PushKind) => kind === 'check_up' ? SILENT : kind === 'check_up_ask' ? { ...SILENT, categoryId: CHECK_UP_PUSH_CATEGORY }
  : { sound: 'default', ...(kind === 'approval' ? { categoryId: APPROVAL_PUSH_CATEGORY } : {}) };

// Sends one push to the owner's Expo devices, never in quiet hours (a reply excepted) and never past the owner's own limits. A
// push is counted against its backstop before it is sent, so an unknown outcome never lets a retry pass it. Failures are logged as a
// code and never thrown, so the work that triggered the push is not affected. The send and the read of its receipt are bounded.
// Answers whether Expo accepted it for at least one device.
export const ownerPush = (deps: OwnerPushDeps) => async (kind: PushKind, approvalId?: string, checkedBody?: string, cardRef?: string): Promise<boolean> => {
  const none = (code: string): false => { deps.log(code, 0); return false; };
  if (!deps.accessToken) return none('not_configured');
  const { data: fixed } = PUSHES[kind];
  const body = (kind === 'prep' || kind === 'update') && checkedBody ? checkedBody : PUSHES[kind].body;
  const data = pushNotificationSchema.safeParse({ ...fixed, ...(approvalId === undefined ? {} : { approval_id: approvalId }),
    ...(kind === 'update' && cardRef !== undefined ? { card_ref: cardRef } : {}) });
  if (!data.success) return none('invalid_payload');
  if (kind !== 'reply' && deps.quiet()) return none('quiet');
  const held = deps.held?.(kind);
  if (held) return none(`held_${held}`);
  const now = (deps.now ?? Date.now)();
  const last = deps.kv.get<number>(REPLY_LAST_KEY), recent = (deps.kv.get<number[]>(UNASKED_HOUR_KEY) ?? []).filter(at => now - at < HOUR_MS);
  if (kind === 'reply' && last !== undefined && now - last < REPLY_PUSH_COALESCE_MS) return none('coalesced');
  if (kind !== 'reply' && recent.length >= UNASKED_PUSHES_PER_HOUR) return none('loop_backstop');
  let devices: readonly PushTarget[];
  try { devices = readTargets(await deps.targets()); } catch { return none('targets_unavailable'); }
  if (!devices.length) return none('no_devices');
  if (kind === 'reply') deps.kv.put(REPLY_LAST_KEY, now); else deps.kv.put(UNASKED_HOUR_KEY, [...recent, now]);
  deps.spent?.(kind);
  let response: Response;
  try {
    response = await withRequestTimeout(signal => deps.send(EXPO_PUSH_URL, { method: 'POST', signal,
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${deps.accessToken}` },
      body: JSON.stringify(devices.map(device => ({ to: device.token, body, data: data.data, ...pushStyle(kind) }))) }));
  } catch { return none('send_failed'); }
  if (!response.ok) return none('send_refused');
  let answer: unknown;
  try { answer = ((await withRequestTimeout(() => response.json())) as { data?: unknown }).data; } catch { return none('receipt_unreadable'); }
  if (!Array.isArray(answer) || answer.length !== devices.length) return none('receipt_unreadable');
  const tickets: readonly unknown[] = answer;
  const accepted = tickets.filter(ticket => (ticket as { status?: unknown } | null)?.status === 'ok').length;
  deps.log(accepted === devices.length ? 'sent' : 'partial', accepted);
  // Expo answers in the order the messages were sent, so a ticket names its device by position.
  const at = now;
  const issued = devices.flatMap((device, index) => {
    const id = (tickets[index] as { status?: unknown; id?: unknown } | null);
    return id?.status === 'ok' && typeof id.id === 'string' && id.id ? [{ id: id.id, installation_id: device.installation_id, device_epoch: device.device_epoch, at }] : [];
  });
  if (issued.length) deps.kv.put(TICKETS_KEY, [...(deps.kv.get<Ticket[]>(TICKETS_KEY) ?? []), ...issued].slice(-MAX_TICKETS));
  const gone = devices.filter((_device, index) => unregistered(tickets[index]));
  if (!gone.length) return accepted > 0;
  const failed = (await Promise.allSettled(gone.map(device => deps.retire(device)))).filter(outcome => outcome.status === 'rejected').length;
  deps.log(failed ? 'retire_failed' : 'retired', failed || gone.length);
  return accepted > 0;
};

// Expo's receipt errors, as closed log codes; any other is 'receipt_error'.
const RECEIPT_ERRORS: Readonly<Record<string, string>> = { DeviceNotRegistered: 'receipt_device_not_registered', MessageTooBig: 'receipt_too_big',
  MessageRateExceeded: 'receipt_rate_exceeded', MismatchSenderId: 'receipt_sender_mismatch', InvalidCredentials: 'receipt_invalid_credentials' };
// Reads the receipts of the tickets old enough to have one. A push Expo accepted can still fail at Apple or Google: each such
// failure is logged by its reason, and a token the receipt says is dead retires its registration, fenced on its epoch. A
// receipt not ready yet is asked for again next time; a ticket past the day Expo keeps receipts is dropped as missing. A read
// that fails keeps every ticket for the next one. Never throws.
// A receipt read needs only the token, the store, the wire, the directory's retire and the log: an owner wake reads them
// without building the turn runtime.
export type ReceiptDeps = Pick<OwnerPushDeps, 'accessToken' | 'kv' | 'retire' | 'send' | 'log' | 'now'>;
export const pushReceipts = (deps: ReceiptDeps) => async (): Promise<void> => {
  const now = (deps.now ?? Date.now)(), held = deps.kv.get<Ticket[]>(TICKETS_KEY) ?? [];
  const missing = held.filter(ticket => now - ticket.at >= RECEIPT_KEPT_MS), live = held.filter(ticket => now - ticket.at < RECEIPT_KEPT_MS);
  const due = live.filter(ticket => now - ticket.at >= RECEIPT_AFTER_MS);
  if (missing.length) { deps.kv.put(TICKETS_KEY, live); deps.log('receipt_missing', missing.length); }
  if (!due.length || !deps.accessToken) return;
  let receipts: Record<string, { status?: unknown; details?: { error?: unknown } } | undefined>;
  try {
    const response = await withRequestTimeout(signal => deps.send(EXPO_RECEIPTS_URL, { method: 'POST', signal,
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${deps.accessToken}` },
      body: JSON.stringify({ ids: due.map(ticket => ticket.id) }) }));
    if (!response.ok) return deps.log('receipts_refused', 0);
    const data = ((await withRequestTimeout(() => response.json())) as { data?: unknown }).data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return deps.log('receipts_unreadable', 0);
    receipts = data as typeof receipts;
  } catch { return deps.log('receipts_unavailable', 0); }
  const read = due.filter(ticket => receipts[ticket.id]?.status === 'ok' || receipts[ticket.id]?.status === 'error');
  const failed = read.filter(ticket => receipts[ticket.id]!.status === 'error');
  const latest = deps.kv.get<Ticket[]>(TICKETS_KEY) ?? [];
  deps.kv.put(TICKETS_KEY, latest.filter(ticket => !read.some(done => done.id === ticket.id)));
  if (read.length > failed.length) deps.log('receipt_ok', read.length - failed.length);
  const codes = new Map<string, number>();
  for (const ticket of failed) { const code = RECEIPT_ERRORS[String(receipts[ticket.id]!.details?.error)] ?? 'receipt_error'; codes.set(code, (codes.get(code) ?? 0) + 1); }
  for (const [code, count] of codes) deps.log(code, count);
  const dead = failed.filter(ticket => receipts[ticket.id]!.details?.error === 'DeviceNotRegistered');
  if (!dead.length) return;
  const outcomes = await Promise.allSettled(dead.map(ticket => deps.retire({ installation_id: ticket.installation_id, device_epoch: ticket.device_epoch })));
  const stuck = outcomes.filter(outcome => outcome.status === 'rejected').length;
  deps.log(stuck ? 'retire_failed' : 'retired', stuck || dead.length);
};
