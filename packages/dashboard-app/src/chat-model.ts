import { readAppDay } from './day-cards-model';

// The console chat is the app's main chat (app.v1), reached through the console's own route. This module reads the
// app's message shape strictly enough to draw it, and keeps only the fields it draws.
export const CHAT_URL = '/console/dashboard/api/v1/chat';
export const CHAT_TEXT_MAX = 65_536;
const HEADERS = { Accept: 'application/json', 'x-waldo-console': '1' } as const;

export type ChatReceiptItem = { kind: string; target: string | null; outcome: 'accepted' | 'failed' | 'unconfirmed'; at: number };
export type ChatPart =
  | { type: 'quick_replies'; choices: { id: string; label: string }[] }
  | { type: 'approval'; approval_id: string; kind: string; review: string; question: string | null; expires_at: number; fallback_text: string }
  | { type: 'receipt'; items: ChatReceiptItem[]; more: number; fallback_text: string }
  | { type: 'operation'; state: RunState }
  | { type: 'artifact'; title: string };
export type ChatMessage = { id: string; role: 'user' | 'assistant'; text: string; parts: ChatPart[]; channel: string; parent_id: string | null; created_at: number | null };
export type ChatPage = { messages: ChatMessage[]; next_cursor: string | null };
export type RunState = 'admitted' | 'running' | 'completed' | 'interrupted' | 'revoked';
// The kinds of work a running turn's tools can be on (app contract APP_CHAT_ACTIVITY_KINDS).
export const CHAT_ACTIVITY_KINDS = ['mail', 'calendar', 'tasks', 'web', 'files', 'health', 'memory', 'reminders', 'artifacts', 'settings', 'skills', 'actions', 'working'] as const;
export type ChatActivityKind = typeof CHAT_ACTIVITY_KINDS[number];
export type ChatActivity = { kind: ChatActivityKind; since: number };
// draft: the reply written so far, while the turn runs (chat revision 2); activity: what its tools are on before that (revision 3).
export type ChatReceipt = { message_id: string; state: RunState; closed_reason: string | null; effects_unconfirmed: boolean; draft?: string; activity?: ChatActivity };

export class ChatSignInRequired extends Error { constructor() { super('Sign in to chat with Waldo.'); } }
// status 0 is the network; retryAfter is in seconds when the server named one.
export class ChatRequestError extends Error {
  constructor(readonly status: number, message: string, readonly code: string | null = null, readonly retryAfter: number | null = null) { super(message); }
}

const obj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const RUN_STATES: readonly RunState[] = ['admitted', 'running', 'completed', 'interrupted', 'revoked'];
const runState = (v: unknown): v is RunState => RUN_STATES.includes(v as RunState);
const epoch = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const activityOf = (v: unknown): ChatActivity | null => obj(v) && CHAT_ACTIVITY_KINDS.includes(v.kind as ChatActivityKind) && epoch(v.since) ? { kind: v.kind as ChatActivityKind, since: v.since } : null;

// A part this console cannot draw is dropped; the message's text always carries what it says.
const readPart = (raw: unknown): ChatPart | null => {
  if (!obj(raw)) return null;
  if (raw.type === 'quick_replies' && Array.isArray(raw.choices)) {
    const choices = raw.choices.filter((c): c is { id: string; label: string } => obj(c) && str(c.id) && str(c.label) && c.label.trim() !== '').map(c => ({ id: c.id, label: c.label }));
    return choices.length ? { type: 'quick_replies', choices } : null;
  }
  if (raw.type === 'approval' && str(raw.approval_id) && str(raw.kind) && str(raw.review) && epoch(raw.expires_at) && str(raw.fallback_text))
    return { type: 'approval', approval_id: raw.approval_id, kind: raw.kind, review: raw.review, question: str(raw.question) ? raw.question : null, expires_at: raw.expires_at, fallback_text: raw.fallback_text };
  if (raw.type === 'receipt' && Array.isArray(raw.items) && epoch(raw.more) && str(raw.fallback_text)) {
    const items = raw.items.filter((i): i is Record<string, unknown> => obj(i) && str(i.kind) && (i.target === null || str(i.target)) && ['accepted', 'failed', 'unconfirmed'].includes(String(i.outcome)) && epoch(i.at))
      .map(i => ({ kind: i.kind as string, target: i.target as string | null, outcome: i.outcome as ChatReceiptItem['outcome'], at: i.at as number }));
    return items.length ? { type: 'receipt', items, more: raw.more, fallback_text: raw.fallback_text } : null;
  }
  if (raw.type === 'operation' && runState(raw.state)) return { type: 'operation', state: raw.state };
  if (raw.type === 'artifact' && str(raw.title)) return { type: 'artifact', title: raw.title };
  return null;
};

export const readChatPage = (value: unknown): ChatPage => {
  if (!obj(value) || !Array.isArray(value.messages) || !(value.next_cursor === null || str(value.next_cursor))) throw new ChatRequestError(200, 'Waldo sent a conversation this console cannot read. Refresh to try again.');
  const messages = value.messages.map((m): ChatMessage => {
    if (!obj(m) || !str(m.id) || (m.role !== 'user' && m.role !== 'assistant') || !str(m.text) || !Array.isArray(m.parts) || !str(m.channel) || !(m.parent_id === null || str(m.parent_id)) || !(m.created_at === undefined || epoch(m.created_at)))
      throw new ChatRequestError(200, 'Waldo sent a conversation this console cannot read. Refresh to try again.');
    return { id: m.id, role: m.role, text: m.text, parts: m.parts.map(readPart).filter((p): p is ChatPart => p !== null), channel: m.channel, parent_id: m.parent_id, created_at: m.created_at ?? null };
  });
  // The app pages newest first; the console draws oldest first.
  return { messages: messages.reverse(), next_cursor: value.next_cursor };
};

export const readReceipt = (value: unknown): ChatReceipt => {
  if (!obj(value) || value.accepted !== true || !str(value.message_id) || !runState(value.state)) throw new ChatRequestError(200, 'Waldo sent a message status this console cannot read.');
  const activity = activityOf(value.activity);
  return { message_id: value.message_id, state: value.state, closed_reason: str(value.closed_reason) ? value.closed_reason : null, effects_unconfirmed: value.effects_unconfirmed === true, ...(str(value.draft) && value.draft ? { draft: value.draft } : {}), ...(activity ? { activity } : {}) };
};

const CHANGED = 'This chat changed in another window. Try again.';
const BY_CODE: Record<string, string> = {
  inbox_full: 'Waldo’s inbox is full for the moment. Try again shortly.', capacity: 'Waldo’s inbox is full for the moment. Try again shortly.',
  conflict: 'This message clashed with an earlier one. Send it again.', client_message_id_reused: 'This message clashed with an earlier one. Send it again.',
  thread_archived: 'This chat is archived. Unarchive it to keep talking here.',
  thread_deleted: 'This chat was deleted.',
  thread_not_found: 'This chat doesn’t exist.',
  thread_revision_conflict: CHANGED, title_revision_conflict: CHANGED, operation_conflict: CHANGED,
  thread_capacity: 'You’ve reached the most chats Waldo keeps. Delete one you no longer need first.',
  upload_unavailable: 'That attachment is no longer available to send. Attach it again.',
};

const failure = async (response: Response): Promise<ChatRequestError> => {
  let code: string | null = null;
  try { const body: unknown = await response.json(); if (obj(body) && str(body.code)) code = body.code; else if (obj(body) && str(body.error) && body.error !== 'unavailable') code = body.error; } catch { /* no body */ }
  const after = Number(response.headers.get('retry-after'));
  const retryAfter = Number.isFinite(after) && after > 0 ? after : null;
  // The server's code says why; the status only says how, so a code is read first (thread_capacity also arrives as 429).
  const message = (code !== null && Object.hasOwn(BY_CODE, code) ? BY_CODE[code] : null)
    ?? (response.status === 429 ? 'Waldo is getting a lot of messages from you right now. Try again in a minute.'
      : response.status === 413 ? 'That message is too long to send.'
        : response.status === 410 ? 'This chat was deleted.'
          : response.status === 403 ? 'This browser can’t send to Waldo. Reload the console and try again.'
            : 'Waldo couldn’t be reached. Try again.');
  return new ChatRequestError(response.status, message, code, retryAfter);
};

export const request = async (url: string, init: RequestInit = {}): Promise<unknown> => {
  let response: Response;
  try { response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...init, headers: { ...HEADERS, ...(init.headers ?? {}) } }); }
  catch (error) { if (error instanceof DOMException && error.name === 'AbortError') throw error; throw new ChatRequestError(0, 'Can’t reach Waldo. Check your connection.'); }
  if (response.status === 401) throw new ChatSignInRequired();
  if (!response.ok) throw await failure(response);
  try { return await response.json(); } catch { throw new ChatRequestError(response.status, 'Waldo sent a reply this console cannot read.'); }
};

// A conversation is main (null) or one of the owner's threads, each at its own base path.
const base = (thread: string | null) => thread === null ? CHAT_URL : `${CHAT_URL}/threads/${encodeURIComponent(thread)}`;
const pageQuery = (cursor: string | null, limit: number) => { const query = new URLSearchParams({ limit: String(limit) }); if (cursor) query.set('cursor', cursor); return query; };
const json = (body: object): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

// Today's cards as the app's day view gives them, for Today's messages: what each delivered to Main chat, whether Waldo revised it
// since (controls revision 9, whose latest is the newest revision), and whether the daily brief is on.
export const fetchAppDay = async (signal?: AbortSignal) => readAppDay(await request(`${CHAT_URL}/day`, { signal, headers: { 'x-waldo-app-contract': 'controls=9' } }));
export const fetchChatPage = async (cursor: string | null, limit: number, signal?: AbortSignal): Promise<ChatPage> =>
  readChatPage(await request(`${CHAT_URL}?${pageQuery(cursor, limit)}`, { signal }));
export const fetchThreadPage = async (thread: string, cursor: string | null, limit: number): Promise<{ thread: ChatThread; page: ChatPage }> => {
  const value = await request(`${base(thread)}?${pageQuery(cursor, limit)}`);
  if (!obj(value)) throw new ChatRequestError(200, 'Waldo sent a chat this console cannot read.');
  return { thread: readThread(value.thread), page: readChatPage(value.history) };
};
// A thread message names the thread revision it was written against, so archiving or deleting the thread stops it. A message with an
// attachment names its upload, and its text is the attachment's caption, which may be empty.
export const sendChatMessage = async (clientId: string, text: string, thread: string | null = null, revision?: number, uploadId?: string): Promise<ChatReceipt> => {
  const value = await request(`${base(thread)}/messages`, json({ client_message_id: clientId, text, ...(uploadId ? { attachments: [{ upload_id: uploadId }] } : {}), ...(thread === null ? {} : { expected_revision: revision }) }));
  if (!obj(value) || value.accepted !== true || !str(value.message_id)) throw new ChatRequestError(202, 'Waldo took the message but its receipt was unreadable.');
  return { message_id: value.message_id, state: runState(value.state) ? value.state : 'admitted', closed_reason: null, effects_unconfirmed: false };
};
// The console reads chat revision 2, so a running reply's receipt carries the text written so far.
export const fetchReceipt = async (clientId: string, thread: string | null = null): Promise<ChatReceipt> => readReceipt(await request(`${base(thread)}/messages/${encodeURIComponent(clientId)}`, { headers: { 'x-waldo-app-contract': 'chat=3' } }));
export const cancelChatMessage = async (clientId: string, thread: string | null = null): Promise<ChatReceipt> => readReceipt(await request(`${base(thread)}/messages/${encodeURIComponent(clientId)}/cancel`, { method: 'POST' }));

// The owner's chats beside main. Titles and previews are owner or model text and render as plain text.
export type ChatThread = { thread_id: string; title: string | null; preview: string | null; revision: number; title_revision: number; state: 'active' | 'archived' | 'deleted'; created_at: number; last_activity_at: number };
const revision = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 1;
export const readThread = (value: unknown): ChatThread => {
  if (!obj(value) || !str(value.thread_id) || !/^thr_[0-9a-f-]{36}$/.test(value.thread_id) || !(value.title === null || str(value.title)) || !(value.preview === null || str(value.preview))
    || !revision(value.revision) || !revision(value.title_revision) || !['active', 'archived', 'deleted'].includes(String(value.state)) || !epoch(value.created_at) || !epoch(value.last_activity_at))
    throw new ChatRequestError(200, 'Waldo sent a chat this console cannot read.');
  return { thread_id: value.thread_id, title: value.title, preview: value.preview, revision: value.revision, title_revision: value.title_revision, state: value.state as ChatThread['state'], created_at: value.created_at, last_activity_at: value.last_activity_at };
};
export const fetchThreads = async (): Promise<ChatThread[]> => {
  const value = await request(`${CHAT_URL}/threads?state=all`);
  if (!obj(value) || !Array.isArray(value.threads)) throw new ChatRequestError(200, 'Waldo sent a chat list this console cannot read.');
  return value.threads.map(readThread);
};
// A repeated operation id returns the first result, so a retry after a lost answer never acts twice.
const operate = async (path: string, body: object): Promise<string> => {
  const value = await request(path, json({ operation_id: crypto.randomUUID(), ...body }));
  if (!obj(value) || value.state !== 'recorded' || !str(value.thread_id)) throw new ChatRequestError(200, 'Waldo recorded the change but its receipt was unreadable.');
  return value.thread_id;
};
export const createThread = (title?: string): Promise<string> => operate(`${CHAT_URL}/threads`, title ? { title } : {});
export const renameThread = (thread: ChatThread, title: string): Promise<string> => operate(`${base(thread.thread_id)}/rename`, { expected_title_revision: thread.title_revision, title });
export const archiveThread = (thread: ChatThread, archived: boolean): Promise<string> => operate(`${base(thread.thread_id)}/archive`, { expected_revision: thread.revision, archived });
export const deleteThread = (thread: ChatThread): Promise<string> => operate(`${base(thread.thread_id)}/delete`, { expected_revision: thread.revision });

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
export const newClientId = (): string => `console-${[...crypto.getRandomValues(new Uint8Array(20))].map(byte => ALPHABET[byte % ALPHABET.length]).join('')}`;

// The text a reply shows once its typed parts are drawn: the receipt part repeats its fallback line at the end of
// `text`, and a reply whose only text is its approval cards' fallbacks says nothing the cards don't.
export const visibleText = (message: ChatMessage): string => {
  let text = message.text;
  for (const part of message.parts) if (part.type === 'receipt' && text.trimEnd().endsWith(part.fallback_text.trim())) text = text.trimEnd().slice(0, -part.fallback_text.trim().length);
  const approvals = message.parts.filter((p): p is Extract<ChatPart, { type: 'approval' }> => p.type === 'approval');
  if (approvals.length && text.trim() === approvals.map(a => a.fallback_text).join('\n\n').trim()) return '';
  return text.trim();
};
