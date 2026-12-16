import { EXTERNAL_ORIGIN_TOOLS, type ConnectIntent, type ToolEligibility, type ToolName } from '@waldo/contracts';
import { connectNeededText } from './live/connect-text';

type Feature = NonNullable<ConnectIntent['feature']>;
export type EligibilityReport = Readonly<{ not_connected: number; not_configured: number; check_failed: number; unconnected: readonly Feature[] }>;
type Checked = Readonly<{ name: string; eligible?(): ToolEligibility | Promise<ToolEligibility> }>;

const check = async (handler: Checked): Promise<ToolEligibility | undefined | null> => {
  try { return handler.eligible ? await handler.eligible() : undefined; } catch { return null; }
};

async function verdicts<H extends Checked>(handlers: readonly H[]) {
  const found = await Promise.all(handlers.map(check));
  const report = { not_connected: 0, not_configured: 0, check_failed: 0 };
  const unconnected = new Set<Feature>();
  for (const verdict of found) {
    if (verdict === null) report.check_failed += 1;
    if (!verdict || verdict.ok) continue;
    report[verdict.reason] += 1;
    if (verdict.reason === 'not_connected' && verdict.connect.feature) unconnected.add(verdict.connect.feature);
  }
  return { found, report: { ...report, unconnected: [...unconnected].sort() } };
}

// Offer trimming, not authority: a check that throws keeps its tool (counted as check_failed), and call-time auth
// still gates every call. Checks run together so the turn's tool set reflects one moment. Task workers use this: a
// worker cannot connect a service, so a tool it cannot use is left out.
export async function eligibleHandlers<H extends Checked>(handlers: readonly H[]): Promise<Readonly<{ handlers: H[]; report: EligibilityReport }>> {
  const { found, report } = await verdicts(handlers);
  return { handlers: handlers.filter((_handler, index) => { const verdict = found[index]; return !verdict || verdict.ok; }), report };
}

// A handler only some surfaces can carry (a file, a chart, answers to tap): offered on every surface, so every owner's
// runs share one cached prefix, and refused when it is called where it is not served.
export const servedHere = <H extends object>(handler: H, served: boolean): H => served ? handler : { ...handler, eligible: (): ToolEligibility => ({ ok: false, reason: 'not_configured' }) };

const refusal = (name: string, verdict: Exclude<ToolEligibility, { ok: true }>) => ({
  ok: false as const,
  ...(verdict.reason === 'not_connected'
    ? { code: 'auth_failed' as const, error: `${connectNeededText(verdict.connect.reason, verdict.connect.feature)} If the owner wants it, connect_service gives them the button.` }
    : { code: 'rejected' as const, error: 'This tool is not available on this Waldo or this surface. Do it another way.' }),
  ...(EXTERNAL_ORIGIN_TOOLS.includes(name as ToolName) ? { source_taint: 'external' as const } : {}),
});

// The owner's runs are offered every handler, whatever is connected: one catalogue for every owner, so the tools and
// system head are the same bytes for all of them and share one cached prefix. A handler whose check failed when the
// turn began is checked again when it is called, so a service connected mid-turn serves the call; otherwise the call
// is refused with what is missing. The refusal carries no connect intent: a run Waldo started never sends the owner a
// connect button on its own, and connect_service sends one when the owner asks.
export async function offeredHandlers<H extends Checked & Readonly<{ handle(...args: never[]): Promise<unknown>; executeOrReconcile?(...args: never[]): Promise<unknown> }>>(handlers: readonly H[]): Promise<Readonly<{ handlers: H[]; report: EligibilityReport }>> {
  const { found, report } = await verdicts(handlers);
  return {
    report,
    handlers: handlers.map((handler, index) => {
      const verdict = found[index];
      if (!verdict || verdict.ok) return handler;
      const gated = <A extends never[], R>(run: (...args: A) => Promise<R>) => async (...args: A) => {
        const now = await check(handler);
        return !now || now.ok ? run(...args) : refusal(handler.name, now);
      };
      return {
        ...handler,
        handle: gated(handler.handle.bind(handler)),
        ...(handler.executeOrReconcile ? { executeOrReconcile: gated(handler.executeOrReconcile.bind(handler)) } : {}),
      };
    }),
  };
}
