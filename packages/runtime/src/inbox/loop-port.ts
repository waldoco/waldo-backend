import type { InboxFact } from '@waldo/contracts';
import type { InboxPort, UnreadableFact } from './store';

// Adapter from the inbox store to the port lane B's loop consumes (tasks/loop-ports.ts on B's branch): since(cursor, limit)
// returning facts in arrival order with a string cursor, each fact with a summary in words. Summaries are pointers, never a
// health reading; external marks content from outside the owner (mail, inbound email).
export type LoopInboxFact = Readonly<{ id: string; at: number; kind: 'mail' | 'calendar' | 'health' | 'owner_message' | 'device' | 'other'; source: string; summary: string; read_with?: string; external?: boolean; trace_id?: string }>;

const loopFact = (fact: InboxFact | UnreadableFact): LoopInboxFact => {
  const id = String(fact.seq), at = fact.occurred_at || fact.received_at;
  const body = fact.body;
  if (body === null) return { id, at, kind: 'other', source: 'inbox', summary: 'A stored event this build cannot read.' };
  switch (body.kind) {
    case 'reaction': return { id, at, kind: 'other', source: body.surface, summary: `Owner ${body.removed ? 'removed' : 'reacted'} ${body.emoji} on Waldo's message ${body.target_id}` };
    case 'mail_state': return { id, at, kind: 'mail', source: body.account, summary: `Owner ${body.change === 'read' ? 'read' : body.change === 'archived' ? 'archived' : 'starred'} a mail`, read_with: `read_mail_thread ${body.thread_id}` };
    case 'mail': return { id, at, kind: 'mail', source: body.account, summary: `Mail from ${body.from}: ${body.subject}${body.first_lines ? ` — ${body.first_lines}` : ''} [${body.labels.join(', ')}]`, read_with: `read_mail_thread ${body.thread_id}`, external: true };
    case 'calendar': return { id, at, kind: 'calendar', source: body.account, summary: `Calendar ${body.change}: ${body.title}${body.starts_at ? ` at ${body.starts_at}` : ''}`, read_with: `get_calendar ${body.event_id}` };
    case 'health_landed': return { id, at, kind: 'health', source: body.source, summary: `New ${body.source} readings for ${body.day}: ${body.signals.join(', ')}`, read_with: 'get_health' };
    case 'device': return { id, at, kind: 'device', source: 'phone', summary: `Phone: ${body.event.replaceAll('_', ' ')}${body.detail ? ` (${body.detail})` : ''}` };
    case 'app_open': return { id, at, kind: 'device', source: 'app', summary: `Owner opened the app${body.screen ? ` on ${body.screen}` : ''}` };
    case 'location': return { id, at, kind: 'device', source: 'location', summary: `Location: ${body.change.replaceAll('_', ' ')} ${body.place}` };
    case 'weather': return { id, at, kind: 'other', source: 'weather', summary: `Weather at ${body.place} for ${body.for_hour}: ${body.summary}` };
    case 'contact': return { id, at, kind: 'other', source: `contacts_${body.origin ?? 'phone'}`, summary: `Contact ${body.change}: ${body.display_name}` };
    case 'timer': return { id, at, kind: 'other', source: 'timer', summary: `Timer: ${body.note}` };
    case 'task': return { id, at, kind: 'other', source: 'task', summary: `Background task ${body.state}: ${JSON.stringify(body.title)}`, read_with: `check_task ${body.job_id}` };
    case 'onboarding': return { id, at, kind: 'other', source: `onboarding_${body.source}`, summary: `Onboarding ${body.source}: ${body.event}${body.outcome ? ` (${body.outcome})` : ''}${body.count !== undefined ? `, ${body.count} items` : ''}${body.note ? ` — ${body.note}` : ''}` };
  }
};

export const loopInboxPort = (inbox: InboxPort) => ({
  since(cursor: string | null, limit: number): Readonly<{ facts: readonly LoopInboxFact[]; next: string | null }> {
    const from = cursor === null ? 0 : Number(cursor);
    if (!Number.isSafeInteger(from) || from < 0) throw new RangeError('invalid inbox cursor');
    const page = inbox.listSince(from, Math.min(Math.max(1, limit), 200));
    return { facts: page.facts.map(fact => fact.trace_id ? { ...loopFact(fact), trace_id: fact.trace_id } : loopFact(fact)), next: page.next === null ? null : String(page.next) };
  },
});
