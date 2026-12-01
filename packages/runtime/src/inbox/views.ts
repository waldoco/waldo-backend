import type { InboxFact } from '@waldo/contracts';
import type { InboxPort, UnreadableFact } from './store';
import { fromAddress } from '../memory/people';

// Deep reads the model can call mid-run (owner, 29 Nov: "tools deep enough"). Pure reads over the inbox; the catalogue
// registers them. Every one pages rather than truncating, and says what it could not read.
type Fact = InboxFact | UnreadableFact;
const PAGE = 200;

// Everything new since a cursor, across every source, optionally narrowed to some kinds. next is null at the end.
// through is the last fact scanned, shown or not (skipped by kind or unreadable included): everything after cursor up to it was read.
export const whatsNewSince = (inbox: InboxPort, cursor: number, kinds?: readonly string[], limit = 100): Readonly<{ facts: readonly Fact[]; next: number | null; unreadable: number; through: number }> => {
  const facts: Fact[] = [];
  let at = cursor, unreadable = 0;
  for (;;) {
    const page = inbox.listSince(at, PAGE);
    for (const fact of page.facts) {
      at = fact.seq;
      if (fact.body === null) { unreadable += 1; continue; }
      if (kinds && !kinds.includes(fact.body.kind)) continue;
      facts.push(fact);
      if (facts.length >= limit) return { facts, next: page.next === null && fact === page.facts.at(-1) ? null : at, unreadable, through: at };
    }
    if (page.next === null) return { facts, next: null, unreadable, through: at };
  }
};

const scanAll = (inbox: InboxPort, keep: (fact: InboxFact) => boolean, max: number): readonly InboxFact[] => {
  const out: InboxFact[] = [];
  for (let at = 0; ;) {
    const page = inbox.listSince(at, PAGE);
    for (const fact of page.facts) if (fact.body !== null && keep(fact as InboxFact)) out.push(fact as InboxFact);
    if (page.next === null) break;
    at = page.next;
  }
  return out.slice(-max);
};

// One joined view of a person, newest last: their contact entries (by address or their exact name), mail sent from one of
// their addresses (the sender's address, compared whole), and calendar events whose title names them as a whole word. A title
// is only a mention, so each event says matched_by name_in_title and the model judges whether it is this person.
const words = (text: string): string => ` ${text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()} `;
export const personView = (inbox: InboxPort, person: Readonly<{ emails: readonly string[]; names?: readonly string[] }>, max = 50) => {
  const emails = new Set(person.emails.map(email => email.trim().toLowerCase()).filter(Boolean));
  const names = (person.names ?? []).map(name => name.trim()).filter(Boolean);
  const exact = new Set(names.map(name => name.toLowerCase()));
  const named = (title: string) => names.some(name => words(title).includes(words(name)));
  const facts = scanAll(inbox, fact => {
    const body = fact.body;
    if (body.kind === 'contact') return (body.emails ?? []).some(email => emails.has(email.toLowerCase())) || exact.has(body.display_name.trim().toLowerCase());
    if (body.kind === 'mail') { const from = fromAddress(body.from); return from !== null && emails.has(from); }
    if (body.kind === 'calendar') return named(body.title);
    return false;
  }, max * 3);
  return {
    contacts: facts.filter(fact => fact.body.kind === 'contact'),
    mail: facts.filter(fact => fact.body.kind === 'mail').slice(-max),
    calendar: facts.filter(fact => fact.body.kind === 'calendar').slice(-max).map(fact => ({ fact, matched_by: 'name_in_title' as const })),
  };
};

// The owner's device day: place, weather, device and app events on one local day (zone-aware), oldest first.
export const deviceDay = (inbox: InboxPort, day: string, timeZone: string) => {
  const local = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const kinds = new Set(['device', 'app_open', 'location', 'weather']);
  const facts = scanAll(inbox, fact => kinds.has(fact.body.kind) && local(fact.occurred_at) === day, 500);
  return { day, time_zone: timeZone, places: facts.filter(f => f.body.kind === 'location'), weather: facts.filter(f => f.body.kind === 'weather'), device: facts.filter(f => f.body.kind === 'device'), app_opens: facts.filter(f => f.body.kind === 'app_open') };
};
