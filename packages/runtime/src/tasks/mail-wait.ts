import type { InboxFactBody } from '@waldo/contracts';
import { INBOUND_LABEL } from '../ingress/email';
import { fromAddress, knownSenders } from '../memory/people';

type Sql = Pick<SqlStorage, 'exec'>;
// Which mail waits for Waldo's next run instead of waking one (end_run timers op "mail_wait"), as Waldo last set it: Gmail labels,
// senders (an address or "@domain") and whether the owner's own reads, archives and stars wait too. Nothing here drops a mail:
// a held one is in the inbox and the next run (a heartbeat, a timer, a baseline or another fact's wake) reads it with the rest.
export type MailWait = Readonly<{ labels: readonly string[]; senders: readonly string[]; owner_mail_actions: boolean }>;
export const NO_MAIL_WAIT: MailWait = { labels: [], senders: [], owner_mail_actions: false };
const TABLE = 'CREATE TABLE IF NOT EXISTS loop_mail_wait (slot INTEGER PRIMARY KEY CHECK (slot = 1), labels TEXT NOT NULL, senders TEXT NOT NULL, owner_mail_actions INTEGER NOT NULL, set_at INTEGER NOT NULL)';
const strings = (raw: string): string[] => { try { const value: unknown = JSON.parse(raw); return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []; } catch { return []; } };

export const mailWaitBook = (sql: Sql) => {
  sql.exec(TABLE);
  const get = (): MailWait => {
    const row = sql.exec<{ labels: string; senders: string; owner_mail_actions: number }>('SELECT labels, senders, owner_mail_actions FROM loop_mail_wait WHERE slot = 1').toArray()[0];
    return row ? { labels: strings(row.labels), senders: strings(row.senders), owner_mail_actions: row.owner_mail_actions === 1 } : NO_MAIL_WAIT;
  };
  return {
    get,
    set(rule: MailWait, at: number): void {
      sql.exec('INSERT INTO loop_mail_wait (slot, labels, senders, owner_mail_actions, set_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT (slot) DO UPDATE SET labels = excluded.labels, senders = excluded.senders, owner_mail_actions = excluded.owner_mail_actions, set_at = excluded.set_at',
        JSON.stringify(rule.labels), JSON.stringify(rule.senders.map(sender => sender.toLowerCase())), rule.owner_mail_actions ? 1 : 0, at);
    },
    // Whether a new fact waits for the next run. Only mail and the owner's mail actions can; mail to Waldo's own address never
    // does. A label holds a mail only when its sender is not one of the owner's people (known); a sender Waldo named is held as named.
    holds(body: InboxFactBody, known: (from: string) => boolean): boolean {
      const rule = get();
      if (body.kind === 'mail_state') return rule.owner_mail_actions;
      if (body.kind !== 'mail' || body.labels.includes(INBOUND_LABEL)) return false;
      const address = fromAddress(body.from);
      if (address && rule.senders.some(sender => sender.startsWith('@') ? address.endsWith(sender) : address === sender)) return true;
      const wanted = new Set(rule.labels.map(label => label.toUpperCase()));
      return body.labels.some(label => wanted.has(label.toUpperCase())) && !known(body.from);
    },
  };
};

// Whether a new fact wakes no run because Waldo set its kind of mail to wait; phoneBook gives the owner's phone contacts.
export const mailHeld = (sql: Sql, body: InboxFactBody, phoneBook: () => ReadonlySet<string>): boolean => mailWaitBook(sql).holds(body, knownSenders(sql, phoneBook));

// The rule as the run sees it with its standing facts, beside how often the heartbeat reads what it holds.
export const mailWaitFact = (rule: MailWait, rhythm: Readonly<{ day_minutes: number; night_minutes: number }>): string => {
  const parts = [...(rule.labels.length ? [`labels ${rule.labels.join(', ')} (not from the owner's people)`] : []), ...(rule.senders.length ? [`senders ${rule.senders.join(', ')}`] : []),
    ...(rule.owner_mail_actions ? ["the owner's own reads, archives and stars"] : [])];
  const when = ` Held mail is read at your next run; your heartbeat looks every ${rhythm.day_minutes} minutes in the owner's day and every ${rhythm.night_minutes} outside it.`;
  return parts.length ? `Mail that waits for your next run instead of waking one: ${parts.join('; ')} (timers op "mail_wait").${when}`
    : 'Every new mail can wake a run; none waits for your next run (timers op "mail_wait").';
};
