import { LOOP_RECORD_PREFIX } from '../tasks/loop-ports';
import { localIso } from '../channels/reminders';
import { answersMessage, IGNORED_AFTER_MS, type OwnerAct, type ToldRow } from './told-today';

// What came after each message Waldo sent first. The told-today record holds the owner's reactions, edits and card replies; what
// they write in a chat, decide on a card and open the app for reach the inbox as facts, so both are read here.
export const PATTERN_DAYS = 7;

// The owner's acts since a time: when, and which of the three. Never their words.
export const ownerActs = (sql: Pick<SqlStorage, 'exec'>, since: number): readonly OwnerAct[] =>
  sql.exec<{ at: number; kind: string }>(`SELECT occurred_at AS at, kind FROM inbox_facts WHERE occurred_at >= ? AND (kind IN ('chat', 'app_open')
    OR (kind = 'approval' AND json_extract(body, '$.state') IN ('approved', 'edit_requested', 'skipped'))) ORDER BY occurred_at, seq`, since).toArray()
    .map(({ at, kind }) => ({ at, kind: kind === 'chat' ? 'wrote' : kind === 'approval' ? 'decided' : 'opened' }));

// answered: the owner wrote, reacted, edited, undid or decided a card. opened: they only opened the app. nothing: neither shows.
// waiting: it is the newest message and its time is not up. unseen: nothing shows, and the owner could not have seen it (message-sight.ts).
export type MessageOutcome = Readonly<{ at: number; outcome: 'answered' | 'opened' | 'nothing' | 'waiting'; unseen: boolean }>;
const NONE: ReadonlySet<string> = new Set();

const STARTED = `outbox:${LOOP_RECORD_PREFIX}`;
// An act that names a message is about that one; any other counts for the newest message before it, within IGNORED_AFTER_MS, so
// one reply never answers a day of messages.
export const messageOutcomes = (rows: readonly ToldRow[], acts: readonly OwnerAct[], now: number, unseen = NONE): readonly MessageOutcome[] => {
  const sent = rows.filter(row => row.kind === 'said' && row.id.startsWith(STARTED)).sort((a, b) => a.at - b.at || a.seq - b.seq);
  const owner = rows.filter(row => row.actor === 'owner'), named = new Set(owner.map(row => row.refersTo));
  const answers = [...owner.filter(row => row.refersTo === null).map(row => row.at), ...acts.filter(answersMessage).map(act => act.at)];
  const opens = acts.filter(act => act.kind === 'opened').map(act => act.at);
  return sent.map((message, index) => {
    const next = sent[index + 1]?.at ?? Infinity, until = message.at + IGNORED_AFTER_MS;
    const followed = (at: number) => at > message.at && at <= until && at <= next;
    const outcome = named.has(message.id) || answers.some(followed) ? 'answered' : opens.some(followed) ? 'opened' : next === Infinity && now < until ? 'waiting' : 'nothing';
    return { at: message.at, outcome, unseen: outcome === 'nothing' && unseen.has(message.id) };
  });
};

const times = (count: number) => `${count} ${count === 1 ? 'time' : 'times'}`;
// The pattern as one of a run's standing facts: counts and times for the model to judge. Nothing in code acts on it.
export const replyPatternLine = (rows: readonly ToldRow[], acts: readonly OwnerAct[], now: number, timezone: string, unseen = NONE): string => {
  const sent = messageOutcomes(rows, acts, now, unseen), quiet = rows.filter(row => row.kind === 'declined' && row.id.startsWith(LOOP_RECORD_PREFIX)).length;
  if (!sent.length && !quiet) return '';
  const clock = (at: number) => localIso(at, timezone).slice(0, 16).replace('T', ' ');
  const of = (outcome: MessageOutcome['outcome']) => sent.filter(message => message.outcome === outcome);
  const answered = of('answered'), waiting = of('waiting').length, missed = sent.filter(message => message.unseen).length, settled = sent.filter(message => message.outcome !== 'waiting');
  const since = settled.slice(settled.map(message => message.outcome).lastIndexOf('answered') + 1);
  return [
    `The last ${PATTERN_DAYS} days: your own runs stayed quiet ${times(quiet)} and sent ${sent.length} ${sent.length === 1 ? 'message' : 'messages'}.`,
    ...(sent.length ? [
      `The owner wrote, reacted or decided a card after ${answered.length}${answered.length ? ` (sent ${answered.map(message => clock(message.at)).join(', ')})` : ''}, only opened the app after ${of('opened').length}, and nothing shows after ${of('nothing').length}${missed ? ` (${missed} of these they had not seen: only the app holds ${missed === 1 ? 'it' : 'them'}, no notification went out, and the app stayed closed)` : ''}${waiting ? `; the newest is under ${IGNORED_AFTER_MS / 3_600_000} hours old` : ''}.`,
      ...(since.length ? [`No answer to the last ${since.length}, since ${clock(since[0]!.at)}.`] : []),
      `${missed ? 'Silence after a message they had not seen says nothing about whether it was wanted, and another one sent the same way waits unseen too. ' : ''}Reading a message in WhatsApp or iMessage does not show here. Silence can mean it needed no reply, was not wanted or was not seen: judge which, and let it shape what you send, when, and how often you wake (rhythm, facts_spacing, mail_wait).`,
    ] : []),
  ].join(' ');
};
