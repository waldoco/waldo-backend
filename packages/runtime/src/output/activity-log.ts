import { APP_ACTIVITY_PAGE_MAX_V1, appActivityPageV1Schema, type AppActivityPageV1 } from '../../../contracts/src/app/activity';
import { feedbackOn, type ToldRow } from './told-today';

// The app's activity log (ruling 18), from the told-today record: what Waldo did, said first, or chose not to do, newest first,
// each with the reason and, while it lasts, the undo. Owner rows are folded into their message's feedback, not listed.
// `rows` is what ToldTodayPort.since returned; `before` pages back.
export const activityPage = (rows: readonly ToldRow[], now: number, before?: number): AppActivityPageV1 => {
  const feedback = new Map(feedbackOn(rows, now).map(entry => [entry.toldId, entry]));
  const waldo = rows.filter(entry => entry.actor === 'waldo' && (before === undefined || entry.at < before)).sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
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
  return appActivityPageV1Schema.parse({ items, next_before: waldo.length > page.length ? page.at(-1)!.at : null });
};
