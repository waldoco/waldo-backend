import type { Feel } from './scores/form-c';

// The feel tap (owner ruling 17, C4): how the owner says they feel, 1 to 5, kept on the health plane beside meals and workouts
// (waldo.health_feel_add and health_feel_read, router-signed) and read back as an input to form.v11. Kept only under live
// health storage consent; the value never leaves this module in a log line.
type Invoke = (operation: string, payload: string) => Promise<unknown>;
export type FeelTap = Readonly<{ value: Feel; day: string; at: string }>;
export type FeelBook = Readonly<{
  add(tap: FeelTap): Promise<'stored' | 'consent_required' | 'unavailable'>;
  // The owner's latest tap of that local day, or null: none, no consent, or a read that failed.
  read(day: string): Promise<Feel | null>;
}>;

const isFeel = (value: unknown): value is Feel => value === 1 || value === 2 || value === 3 || value === 4 || value === 5;

export const feelBook = (invoke: Invoke): FeelBook => ({
  async add(tap) {
    const answer = await invoke('feel_add', JSON.stringify({ value: tap.value, day: tap.day, at: tap.at })).catch(() => null);
    if (typeof answer !== 'number') return 'unavailable';
    return answer > 0 ? 'stored' : answer === 0 ? 'consent_required' : 'unavailable';
  },
  async read(day) {
    const answer = await invoke('feel_read', JSON.stringify({ day })).catch(() => null);
    const value = answer && typeof answer === 'object' ? (answer as Record<string, unknown>)['value'] : undefined;
    return isFeel(value) ? value : null;
  },
});
