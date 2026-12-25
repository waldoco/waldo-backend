import { IMessageFinalOutbox } from '../channels/imessage/final-outbox';
import { IMESSAGE_COPY_PREFIX, WHATSAPP_COPY_PREFIX } from '../channels/proactive-surface';
import { IGNORED_AFTER_MS, NOTIFIES_ITSELF, TOLD_KEPT_MS, type OwnerAct, type ToldRow } from './told-today';

// Whether the owner could have seen a message, so its silence is not read as theirs. A message in a chat raises that chat's own
// notification. One that only the app holds is unseen until a chat delivers its copy, a push for it is accepted, or the app
// reads Main chat, which it does only while it is open in front of the owner. Ids and times only, kept as long as told rows are.
// since: when this record began; nothing is said about a message older than it.
type Kept = Readonly<{ since: number; opens: readonly number[]; pushed: readonly (readonly [name: string, at: number])[] }>;
const KEY = 'message_sight_v1';
const DELIVERED: ReadonlySet<string | undefined> = new Set(['delivered', 'local_recorded']);
const silent = (row: ToldRow) => row.kind === 'said' && !!row.surface && !NOTIFIES_ITSELF[row.surface];
const nameOf = (id: string) => id.replace(/^(?:outbox|app):/, '');

export const messageSight = (storage: DurableObjectStorage, now: () => number) => {
  const { kv } = storage;
  const kept = (): Kept => {
    const held = kv.get<Kept>(KEY);
    if (held) return held;
    const first: Kept = { since: now(), opens: [], pushed: [] };
    kv.put(KEY, first);
    return first;
  };
  const live = (at: number) => now() - at < TOLD_KEPT_MS;
  return {
    // A push for this message was accepted; `name` is its outbox record's id or the app row it became.
    pushed(name: string): void {
      const held = kept();
      kv.put(KEY, { ...held, pushed: [...held.pushed.filter(([, at]) => live(at)), [name, now()]] } satisfies Kept);
    },
    // The open app read Main chat. It reads again every half minute, so only the first read after a new message is kept.
    opened(rows: readonly ToldRow[]): void {
      const held = kept(), last = held.opens.at(-1) ?? 0;
      if (rows.some(row => silent(row) && row.at > last)) kv.put(KEY, { ...held, opens: [...held.opens.filter(live), now()] } satisfies Kept);
    },
    opens: (since: number): readonly OwnerAct[] => kept().opens.filter(at => at >= since).map(at => ({ at, kind: 'opened' })),
    // The ids of the messages the owner could not have seen within IGNORED_AFTER_MS of being sent.
    unseen(rows: readonly ToldRow[]): ReadonlySet<string> {
      const { since, opens, pushed } = kept(), copies = new IMessageFinalOutbox(storage);
      const copied = new Map(rows.filter(row => row.id.startsWith(`outbox:${WHATSAPP_COPY_PREFIX}`)).map(row => [row.id.slice(`outbox:${WHATSAPP_COPY_PREFIX}`.length), row.at]));
      const couldSee = (row: ToldRow): boolean => {
        const until = row.at + IGNORED_AFTER_MS, inTime = (at: number | undefined) => at !== undefined && at <= until;
        if (opens.some(at => at > row.at && at <= until)) return true;
        // The app's own row and the outbox record it came from are one message, joined by the app row's id.
        const names = new Set([row, ...rows.filter(other => other.providerIds.some(id => row.providerIds.includes(id)))].flatMap(same => [nameOf(same.id), ...same.providerIds]));
        return pushed.some(([name, at]) => names.has(name) && inTime(at)) || [...names].some(name => {
          const copy = copies.get(`proactive:${IMESSAGE_COPY_PREFIX}${name}`);
          return inTime(copied.get(name)) || (DELIVERED.has(copy?.result?.state) && inTime(copy?.frozenAt));
        });
      };
      return new Set(rows.filter(row => silent(row) && row.at >= since && !couldSee(row)).map(row => row.id));
    },
  };
};
