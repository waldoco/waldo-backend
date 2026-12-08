import { factLine } from '../prompt/run-context';
import type { InboxFact, InboxPort } from '../tasks/loop-ports';
import { INBOX_PAGE } from '../tasks/one-loop';

// The owner's own turn sees every fact no run has read yet, as a run would: unfiltered, in order, one page at a time. The loop
// stays the only reader that moves the inbox cursor; the owner's turn is a viewer with its own mark, so a fact it showed is
// still read by the next run, marked with when the owner's turn showed it. Each page an owner turn shows moves the mark, so a
// later owner message shows only what came after; the same message (a rebuilt prompt, a retried attempt) shows its own page
// again. Events of the owner's own conversation (an exchange, a reaction) are left out of the view: their turns already carry
// them in the transcript and its host lines, and a thread's never reaches main.
const KEY = 'owner_fact_view';
type Shown = readonly [from: number, through: number, at: number, trace: string];
type View = Readonly<{ mark: number; shown: readonly Shown[] }>;
type Kv = Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void }>;

const seq = (cursor: string | null): number => cursor === null ? 0 : Number(cursor);

export const ownerFactView = (kv: Kv, inbox: InboxPort, loopCursor: () => string | null, now: () => number) => {
  const read = (): View => kv.get<View>(KEY) ?? { mark: 0, shown: [] };
  const pages = {
    // One page of the facts past both the loop's cursor and what an earlier owner message was shown; more is where the page
    // ended when facts wait behind it.
    async show(trace: string, limit: number): Promise<Readonly<{ facts: readonly InboxFact[]; more: string | null }>> {
      const view = read(), loop = seq(loopCursor());
      const own = view.shown.find(range => range[3] === trace);
      const from = own?.[0] ?? Math.max(loop, view.mark);
      const page = await inbox.since(String(from), limit);
      const facts = own === undefined ? page.facts : page.facts.filter(fact => seq(fact.id) <= own[1]);
      const last = facts.at(-1);
      if (last === undefined) return { facts: [], more: null };
      if (own === undefined) kv.put(KEY, { mark: seq(last.id), shown: [...view.shown.filter(([, through]) => through > loop), [from, seq(last.id), now(), trace]] } satisfies View);
      const more = facts.length < page.facts.length || page.next !== null;
      return { facts: facts.filter(fact => !fact.conversation), more: more ? last.id : null };
    },
    // The loop's inbox, each fact an owner turn showed marked with when.
    loopInbox(): InboxPort {
      return {
        async since(cursor, limit) {
          const page = await inbox.since(cursor, limit), shown = read().shown;
          const shownAt = (fact: InboxFact) => fact.conversation ? undefined : shown.find(([from, through]) => seq(fact.id) > from && seq(fact.id) <= through)?.[2];
          return { ...page, facts: page.facts.map(fact => { const at = shownAt(fact); return at === undefined ? fact : { ...fact, shown_at: at }; }) };
        },
      };
    },
  };
  return {
    ...pages,
    // The page as an owner turn reads it: one line per fact, as a run reads it, and where more wait.
    async lines(trace: string, zone: string): Promise<readonly string[]> {
      const page = await pages.show(trace, INBOX_PAGE);
      return [...page.facts.map(fact => factLine(fact, zone)), ...page.more === null ? [] : [`- (more facts wait: call whats_new_since with cursor ${page.more} to read them now)`]];
    },
  };
};
