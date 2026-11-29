import type { HealthModelUse } from '../ingress/health-consent';
import { HEALTH_READ_TOOLS } from './loaded';

// The owner's health model-use consent, checked on every call of every tool whose result may carry their health (a
// turn-only result or a health-namespace read). A call through use_tool reaches the same handler, so it is checked too.
// Withdrawn or never given: the tool refuses in words the model can pass on, and returns nothing about the body.
const REASON: Readonly<Record<'off' | 'unasked', string>> = {
  off: 'The owner turned off health for Waldo, so no health data can be read. Say so if it matters; they can turn it back on in the app.',
  unasked: 'The owner has not turned on health for Waldo, so no health data can be read. Say so if it matters; they can turn it on in the app.',
};
const READS = new Set(HEALTH_READ_TOOLS);

type Gated = Readonly<{ name: string; turn_only_output?: true; handle(args: never, ctx: never): Promise<unknown> }>;
export const gateHealthReads = <H extends Gated>(handlers: readonly H[], consent: () => HealthModelUse): H[] =>
  handlers.map(handler => {
    if (!handler.turn_only_output && !READS.has(handler.name)) return handler;
    return { ...handler, async handle(args: never, ctx: never) {
      const now = consent();
      if (!now.readable) return { ok: false as const, code: 'forbidden' as const, error: REASON[now.consent === 'off' ? 'off' : 'unasked'] };
      return handler.handle(args, ctx);
    } } as H;
  });
