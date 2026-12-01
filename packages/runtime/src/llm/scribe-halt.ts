import type { HookHaltError } from '../hooks/registry';

// Hard scribe denies (canary, secret, health) fail closed. Structural denies (invalid_payload, oversize) degrade instead: the
// turn continues on a reduced, fully re-sanitised request rather than dying on a shape false positive the model never sees.
const HARD_REASONS: ReadonlySet<string> = new Set(['canary_leak', 'secret_leak', 'health_value_leak']);
export const softScribe = (error: HookHaltError): boolean =>
  error.hook === 'scribe_sanitise' && error.reason.startsWith('scribe:') && !HARD_REASONS.has(error.reason.slice('scribe:'.length));
