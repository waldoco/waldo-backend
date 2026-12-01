import type { EndRunArgs } from '@waldo/contracts';

// The end_run calls a scripted loop run ends with: what the model chose, as the loop reads it.
type Extra = Partial<Pick<EndRunArgs, 'timers' | 'safety'>>;
export const sends = (message: string, extra: Extra = {}): EndRunArgs => ({ outcome: 'send', reason: 'worth telling the owner now', message, ...extra });
export const nothingToSend = (reason = 'nothing to say', extra: Pick<Extra, 'timers'> = {}): EndRunArgs => ({ outcome: 'nothing_to_send', reason, ...extra });
export const followsUp = (reason: string, until?: string, extra: Pick<Extra, 'timers'> = {}): EndRunArgs => ({ outcome: 'follow_up', reason, ...(until ? { until } : {}), ...extra });
export const endRunCall = (end: EndRunArgs) => ({ name: 'end_run', arguments: JSON.stringify(end) });
