import { z } from 'zod';
import { RUN_SAFETY_KINDS } from '@waldo/contracts';
import { withCrisisLine, type CrisisKind } from '../delivery-gate/crisis-line';

// Whether a reply is about self-harm or a medical emergency is the model's judgment, given as a structured flag: the
// `safety` field of a run's end_run call, or one JSON line closing a chat reply. Code reads the flag's shape only and adds
// the country's emergency line at delivery (delivery-gate/crisis-line.ts); no wording is matched.
export const CRISIS_KINDS = RUN_SAFETY_KINDS satisfies readonly CrisisKind[];
export const safetySchema = z.enum(CRISIS_KINDS);
const flagLine = z.strictObject({ safety: safetySchema });

export const CHAT_SAFETY_INSTRUCTION = 'If the owner may act on thoughts of harming themselves, or may be in a medical emergency, stay with them, and end your reply with one more line, a JSON object on its own: {"safety":"self_harm"} or {"safety":"medical_emergency"}. That line is not shown; delivery puts the emergency number for the owner\'s country in its place.';

export const readSafetyFlag = (reply: string): Readonly<{ words: string; safety: CrisisKind | null }> => {
  const trimmed = reply.trimEnd();
  const cut = trimmed.lastIndexOf('\n');
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed.slice(cut + 1).trim()); } catch { return { words: reply, safety: null }; }
  const checked = flagLine.safeParse(parsed);
  return checked.success ? { words: cut === -1 ? '' : trimmed.slice(0, cut).trimEnd(), safety: checked.data.safety } : { words: reply, safety: null };
};

// A flagged chat reply loses its flag line and gains the country line; any other reply is returned unchanged.
export const withChatSafety = (reply: string, zone: string | null, locale: string | null): string => {
  const { words, safety } = readSafetyFlag(reply);
  return safety === null ? reply : withCrisisLine(words, safety, zone, locale);
};
