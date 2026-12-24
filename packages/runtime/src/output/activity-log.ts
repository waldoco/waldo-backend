import { APP_ACTIVITY_PAGE_MAX_V1, appActivityPageV1Schema, type AppActivityPageV1 } from '../../../contracts/src/app/activity';
import { feedbackOn, type ToldRow } from './told-today';

// The app's activity log (ruling 18), from the told-today record: what Waldo did, said first, or chose not to do, newest first,
// each with the reason and, while it lasts, the undo. Owner rows are folded into their message's feedback, not listed.
// `rows` is what ToldTodayStore.since returned; `cursor` (a page's next_cursor) pages back. Rows a run wrote together share a
// time, so the cursor is (time, seq), never time alone.
const cursorOf = (entry: ToldRow) => `${entry.at}.${entry.seq}`;
const parseCursor = (cursor: string): readonly [number, number] | null => {
  const match = /^(\d{1,16})\.(\d{1,16})$/.exec(cursor);
  return match ? [Number(match[1]), Number(match[2])] : null;
};
export const activityPage = (rows: readonly ToldRow[], now: number, cursor?: string): AppActivityPageV1 => {
  const after = cursor === undefined ? null : parseCursor(cursor);
  if (cursor !== undefined && !after) throw new Error('activity cursor is malformed');
  const feedback = new Map(feedbackOn(rows, now, []).map(entry => [entry.toldId, entry]));
  const waldo = rows.filter(entry => entry.actor === 'waldo' && (!after || entry.at < after[0] || (entry.at === after[0] && entry.seq < after[1])))
    .sort((a, b) => b.at - a.at || b.seq - a.seq);
  const page = waldo.slice(0, APP_ACTIVITY_PAGE_MAX_V1);
  const items = page.map(entry => {
    const about = feedback.get(entry.id);
    const kind = entry.kind as 'said' | 'did' | 'declined';
    const undoable = kind === 'did' && entry.undoRef !== null && entry.undoUntil !== null && entry.undoUntil > now && !about?.undone;
    return {
      id: entry.id, at: entry.at, kind, surface: entry.surface, text: entry.text, reason: entry.reason,
      undo: undoable ? { token: entry.undoRef!, until: entry.undoUntil! } : null,
      feedback: { reactions: [...(about?.reactions ?? [])].slice(0, 20), edited: (about?.edits.length ?? 0) > 0, undone: about?.undone ?? false },
    };
  });
  return appActivityPageV1Schema.parse({ items, next_cursor: waldo.length > page.length ? cursorOf(page.at(-1)!) : null });
};
