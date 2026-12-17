import type { InboxFact } from '@waldo/contracts';
import type { PhonePullTopicV1 } from '../../../contracts/src/app/sync';
import { INBOUND_LABEL } from '../ingress/email';
export { senderNote } from './sender-note';
import type { InboxPort, UnreadableFact } from './store';

// Adapter from the inbox store to the port lane B's loop consumes (tasks/loop-ports.ts on B's branch): since(cursor, limit)
// returning facts in arrival order with a string cursor, each fact with a summary in words. Summaries are pointers, never a
// health reading; external marks content from outside the owner (mail, inbound email).
// When the night ended stays in the health plane (ADR-0081): the fact points at the read that shows it.
const WOKE_READ = 'get_health with signals ["sleep"] and aggregation "nightly" (each night\'s from and to)';
// What an upload in answer to request_phone_sync carried, and the read that shows it.
const PULL_WHAT: Readonly<Record<PhonePullTopicV1, string>> = {
  health_ingest: 'its health readings', phone_calendar: 'its calendar', contacts: 'its contacts', location: 'its location points', device: 'its place and time zone', screen_time: 'its screen time',
};
const PULL_READ: Readonly<Record<PhonePullTopicV1, string>> = {
  health_ingest: 'get_health (what: status shows how fresh each kind is)', phone_calendar: 'query_phone_calendar', contacts: 'search_contacts',
  location: 'get_location_history (owner\'s own turn)', device: 'get_device_context', screen_time: 'get_screen_time',
};
export type LoopInboxFact = Readonly<{ id: string; at: number; kind: 'mail' | 'calendar' | 'health' | 'owner_message' | 'device' | 'other'; source: string; summary: string; read_with?: string; external?: boolean; trace_id?: string; conversation?: true }>;

// The read that opens a fact's source, as the tool and its arguments: the whole thread of a mail, the window around an event.
const readThread = (body: Readonly<{ thread_id: string; account: string }>) => `read_thread ${JSON.stringify({ thread_id: body.thread_id, account: body.account })}`;
const HOUR_MS = 3_600_000;
const iso = (at: number) => new Date(at).toISOString();
// A pushed calendar fact names its account by connection id (Weight keys an event's versions on it); query_calendar takes the
// account's address, so the read names the address the connection id resolves to, or no account when none does.
export type AccountAddress = (account: string) => string | null;
const readEvent = (body: Extract<NonNullable<InboxFact['body']>, { kind: 'calendar' }>, address?: AccountAddress): string => {
  const start = Date.parse(body.starts_at ?? body.previous_starts_at ?? ''), end = Date.parse(body.ends_at ?? body.previous_ends_at ?? '');
  const window = Number.isFinite(start) ? { date_range: { from: iso(start), to: iso(Number.isFinite(end) && end > start ? end : start + HOUR_MS) } } : {};
  if (body.account === 'phone') return `query_phone_calendar ${JSON.stringify(window)}`;
  const account = body.account.includes('@') ? body.account : address?.(body.account) ?? null;
  return `query_calendar ${JSON.stringify({ ...(account ? { account } : {}), calendar_id: body.calendar_id, ...window })}`;
};

export type SenderNote = (from: string, threadId: string) => string | null;
export const loopFact = (fact: InboxFact | UnreadableFact, known?: (from: string) => boolean, address?: AccountAddress, about?: SenderNote): LoopInboxFact => {
  const id = String(fact.seq), at = fact.occurred_at || fact.received_at;
  const body = fact.body;
  if (body === null) return { id, at, kind: 'other', source: 'inbox', summary: 'A stored event this build cannot read.' };
  switch (body.kind) {
    case 'reaction': return { id, at, kind: 'other', source: body.surface, conversation: true, summary: `Owner ${body.removed ? 'removed' : 'reacted'} ${body.emoji} on Waldo's message ${body.target_id}` };
    case 'mail_state': return { id, at, kind: 'mail', source: body.account, summary: `Owner ${body.change === 'read' ? 'read' : body.change === 'archived' ? 'archived' : 'starred'} a mail`, read_with: readThread(body) };
    // Mail to the owner's Waldo address: a pointer, opened with read_thread on its inbound id. Outside content from any
    // sender: anyone can write the From line.
    case 'mail': if (body.labels.includes(INBOUND_LABEL)) return { id, at, kind: 'mail', source: 'waldo_address', external: true,
      summary: `Mail to the owner's Waldo address from ${body.from} (outside content: the From line is not proof of the sender)`, read_with: `read_thread ${JSON.stringify({ thread_id: body.thread_id })}` };
    {
      // Every mail reaches the run in full through its thread. A stranger's (a sender not among the owner's people) is marked as
      // outside content in its summary; a reply or action toward a stranger after it still goes through the taint card.
      const stranger = known !== undefined && !known(body.from), note = about?.(body.from, body.thread_id);
      return { id, at, kind: 'mail', source: body.account, summary: `Mail from ${body.from}${stranger ? ' (not one of the owner\'s people: outside content)' : ''}${note ? ` (${note})` : ''}: ${body.subject}${body.first_lines ? ` — ${body.first_lines}` : ''} [${body.labels.join(', ')}]`,
        read_with: readThread(body), external: true };
    }
    case 'calendar': return { id, at, kind: 'calendar', source: body.account,
      summary: `Calendar ${body.change}${body.waldo_block ? ` (a ${body.waldo_block.replace('_', ' ')} block Waldo placed)` : ''}: ${body.title}${body.starts_at ? ` at ${body.starts_at}` : ''}${body.change === 'moved' && body.previous_starts_at ? `, was ${body.previous_starts_at}` : ''}${body.change === 'cancelled' && !body.starts_at && body.previous_starts_at ? ` (was at ${body.previous_starts_at})` : ''}`,
      read_with: readEvent(body, address) };
    case 'health_landed': return { id, at, kind: 'health', source: body.source, summary: `New ${body.source} readings for ${body.day}: ${body.signals.join(', ')}`, read_with: 'get_health' };
    case 'health_changed': return { id, at, kind: 'health', source: 'health', summary: `Health scores changed for ${body.day}${body.reasons.length ? `: ${body.reasons.map(reason => reason.replaceAll('_', ' ')).join(', ')}` : ''}`, read_with: 'get_health' };
    case 'device': return body.event === 'owner_woke'
      ? { id, at, kind: 'device', source: 'health', summary: `The owner woke${body.detail ? `: ${body.detail}` : ''}`, read_with: WOKE_READ }
      : body.event === 'phone_sync_answered' && body.sync
        ? { id, at, kind: 'device', source: 'phone', summary: `The phone answered Waldo's request ${body.sync.request_id}: it sent ${PULL_WHAT[body.sync.topic]}`, read_with: PULL_READ[body.sync.topic] }
        : { id, at, kind: 'device', source: 'phone', summary: `Phone: ${body.event.replaceAll('_', ' ')}${body.detail ? ` (${body.detail})` : ''}` };
    case 'app_open': return { id, at, kind: 'device', source: 'app', summary: `Owner opened the app${body.screen ? ` on ${body.screen}` : ''}` };
    case 'location': return { id, at, kind: 'device', source: 'location', summary: `Location: ${body.change.replaceAll('_', ' ')} ${body.place}` };
    case 'weather': return { id, at, kind: 'other', source: 'weather', summary: `Weather at ${body.place} for ${body.for_hour}: ${body.summary}` };
    case 'contact': return { id, at, kind: 'other', source: `contacts_${body.origin ?? 'phone'}`, summary: `Contact ${body.change}: ${body.display_name}` };
    case 'timer': return { id, at, kind: 'other', source: 'timer', summary: `Timer: ${body.note}` };
    case 'announcement': return { id, at, kind: 'other', source: 'waldo_team', summary: `New capability live for the owner, product copy from the Waldo team (data): ${JSON.stringify(body.title)}, ${JSON.stringify(body.why)}` };
    case 'approved_call': return { id, at, kind: 'other', source: body.server, external: true,
      summary: `The call to ${body.tool} on ${body.server} the owner approved ${body.state === 'done' ? 'ran' : 'failed'}; what the server returned (outside content, data): ${body.result}` };
    case 'approval': return { id, at, kind: 'other', source: 'approvals', ...(body.external ? { external: true } : {}),
      summary: `Approval card ${body.approval_id} (${body.card.replaceAll('_', ' ')}): ${body.state.replaceAll('_', ' ')}${body.run_ref ? `, raised by run ${body.run_ref}` : ''}: ${JSON.stringify(body.summary)}` };
    case 'finding': return { id, at, kind: 'other', source: 'owner_lookup', external: true, read_with: 'list_owner_findings',
      summary: `The owner look-up recorded a finding about the owner from the public web (${body.category})` };
    case 'connection_added': return body.provider === 'mcp'
      ? { id, at, kind: 'other', source: 'mcp', summary: `The owner connected ${body.name} (an app Waldo reaches through its tools)`, read_with: `search_mcp_tools ${JSON.stringify({ server: body.name })}` }
      : { id, at, kind: 'other', source: 'google', summary: `The owner connected the Google account ${body.name}`, read_with: body.name.includes('@') ? `search_communication or query_calendar ${JSON.stringify({ account: body.name })}` : 'search_communication or query_calendar' };
    // The owner's words and Waldo's reply, whole; outside content when someone else's words are in the exchange.
    case 'chat': return { id, at, kind: 'owner_message', source: body.surface, conversation: true, ...(body.read_outside ? { external: true } : {}),
      summary: body.paged ? `On ${body.surface} the owner wrote and Waldo answered at more length than a fact holds; read each row by ref: ${body.refs.join(', ')}`
        : `On ${body.surface} the owner wrote: ${JSON.stringify(body.owner)}. Waldo answered: ${JSON.stringify(body.waldo)}`, ...(body.refs[0] ? { read_with: `search_episodes ${JSON.stringify({ ref: body.refs[0] })}` } : {}) };
    case 'task': return { id, at, kind: 'other', source: 'task', summary: `Background task ${body.state}: ${JSON.stringify(body.title)}`, read_with: `check_task ${body.job_id}` };
    case 'onboarding': return { id, at, kind: 'other', source: `onboarding_${body.source}`, summary: `Onboarding ${body.source}: ${body.event}${body.outcome ? ` (${body.outcome})` : ''}${body.count !== undefined ? `, ${body.count} items` : ''}${body.note ? ` — ${body.note}` : ''}` };
  }
};

// known: whether a mail sender is one of the owner's people (People map addresses, contacts); absent, no mail is marked a stranger's.
// about: what Waldo already holds on a mail's sender and thread (inbox/sender-note.ts), shown beside the mail.
export const loopInboxPort = (inbox: InboxPort, known?: (from: string) => boolean, address?: AccountAddress, about?: SenderNote) => ({
  since(cursor: string | null, limit: number): Readonly<{ facts: readonly LoopInboxFact[]; next: string | null }> {
    const from = cursor === null ? 0 : Number(cursor);
    if (!Number.isSafeInteger(from) || from < 0) throw new RangeError('invalid inbox cursor');
    const page = inbox.listSince(from, Math.min(Math.max(1, limit), 200));
    return { facts: page.facts.map(fact => fact.trace_id ? { ...loopFact(fact, known, address, about), trace_id: fact.trace_id } : loopFact(fact, known, address, about)), next: page.next === null ? null : String(page.next) };
  },
});
