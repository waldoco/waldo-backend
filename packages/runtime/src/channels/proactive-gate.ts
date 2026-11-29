import { isQuiet, type Proactivity } from './loops';

// One pure decision for source-grounded proactive work. The deployment flag is a kill switch only
// ("0" = off, unset = on); the owner setting (default on, opt-out, stored per owner) decides per owner. First failing reason is reported.
export type ProactiveKind = 'mail_followup' | 'calendar_prep' | 'reminder';
export type ProactiveGateInput = Readonly<{
  kind: ProactiveKind; flag: string | undefined; ownerEnabled: boolean; googleConnected: boolean;
  proactivity: Proactivity; now: number; timezone: string;
  // ONE_LOOP: the volume setting no longer gates (removed 28 Nov); the owner's own quiet hours and opt-out still do.
  oneLoop?: boolean;
}>;
export type ProactiveGate = Readonly<{ open: true } | { open: false; reason: 'flag_off' | 'owner_off' | 'no_google' | 'volume_low' | 'quiet_hours' }>;

// Flag + owner setting only (no quiet/volume): the single definition of "is this kind on" used by every call site.
// Flag is a kill switch ("0" = off); the owner setting is opt-out (off only when followups === false).
export const proactiveEnabled = (flag: string | undefined, proactivity: Proactivity): boolean => flag !== '0' && proactivity.followups !== false;

export const proactiveGate = (input: ProactiveGateInput): ProactiveGate => {
  // Owner-set reminders are explicit requests, not proactive work: never gated here.
  if (input.kind === 'reminder') return { open: true };
  if (input.flag === '0') return { open: false, reason: 'flag_off' };
  if (!input.ownerEnabled) return { open: false, reason: 'owner_off' };
  if (!input.googleConnected) return { open: false, reason: 'no_google' };
  if (!input.oneLoop && input.proactivity.volume === 'low') return { open: false, reason: 'volume_low' };
  if (isQuiet(input.proactivity, input.now, input.timezone)) return { open: false, reason: 'quiet_hours' };
  return { open: true };
};
