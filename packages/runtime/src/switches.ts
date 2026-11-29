// Feature switches and tuning knobs travel as one JSON var, WALDO_SWITCHES, because Cloudflare caps a Worker's text bindings
// (vars and secrets together) at 128 and every switch was one more. Each entry seam (the Worker's fetch, email and scheduled
// handlers and each Durable Object's constructor) passes its env through withSwitches, so code below a seam reads
// env.<NAME> as it did when every switch was its own var. A name set on env itself wins, so a test's override or a deploy's
// --var still applies. guard-switches-binding.mjs checks that every seam does this.
//
// Each call builds a fresh flattened copy (a deployed env never changes; a changed config arrives as a new Worker version
// and new objects). A WALDO_SWITCHES that is not a JSON object of strings throws at the seam: every request and object fails
// loudly rather than running with every switch read as off. One that is absent (the PR preview) leaves env as it is.

const switchesOf = (raw: unknown): Record<string, string> | undefined => {
  if (raw === undefined) return undefined;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { throw new Error('WALDO_SWITCHES is not valid JSON'); }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.values(value).some((switchValue) => typeof switchValue !== 'string')) {
    throw new Error('WALDO_SWITCHES must be a JSON object of string values');
  }
  return value as Record<string, string>;
};

// ONE_LOOP brings the Claude Code pattern with it: the owner's newer message joins the running turn (WALDO_SECOND_MESSAGE),
// long work goes to task workers the owner can list and stop (WALDO_ASYNC_TOOLS), and a finished task reaches the next run
// (WALDO_TASK_PICKUP). With ONE_LOOP off each keeps its own value.
const ONE_LOOP_IMPLIES = { WALDO_SECOND_MESSAGE: '1', WALDO_ASYNC_TOOLS: '1', WALDO_TASK_PICKUP: '1' } as const;

export const withSwitches = <E extends object>(env: E): E => {
  const switches = switchesOf((env as { WALDO_SWITCHES?: unknown }).WALDO_SWITCHES);
  const merged = (switches ? { ...switches, ...env } : env) as E & { ONE_LOOP?: unknown };
  return (merged.ONE_LOOP === '1' ? { ...merged, ...ONE_LOOP_IMPLIES } : merged) as E;
};

// A switch named by data (an announcement's capability) is read only when WALDO_SWITCHES declares it, so such a name never
// reads a secret or any other var. A value set on env itself still wins, as above.
export const declaredSwitch = (env: object, name: string): string | undefined => {
  const switches = switchesOf((env as { WALDO_SWITCHES?: unknown }).WALDO_SWITCHES);
  if (!switches || !Object.hasOwn(switches, name)) return undefined;
  const value = (env as Readonly<Record<string, unknown>>)[name];
  return typeof value === 'string' ? value : switches[name];
};
