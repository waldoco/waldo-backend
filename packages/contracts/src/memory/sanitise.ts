import { z } from 'zod';
import { canaryTokensSchema } from '../core/trigger';
import { DERIVED_HEALTH_VIEW_BOUNDS } from '../health/crs';
import { trustClassSchema } from './trust';
import { BUDGET_CHARS_PER_TOKEN, usableContextTokens } from '../model/context-budget';
import { modelNameSchema } from '../model/roster';

// ADR-0024 canonical Scribe sanitiser contract: ONE seam every persistence and egress path
// crosses (per-surface custom sanitisers are a rejected option), deterministic and rule-based
// (LLM judging is a rejected option). The regex set, check order, destination rules, caps,
// and failure codes pinned here ARE the spec; the runtime implements behind this vocabulary,
// at memory_inbox write time AND as the merge-time re-check (ratified ADR-0024 amendment).

// One destination vocabulary covers current persistence and egress owners, including fail-closed
// R2 and outbox policies. Historical aliases remain deliberately absent.
export const sanitiseDestinationSchema = z.enum([
  'memory_block',
  'system_prompt',
  'internal_context',
  'draft_document',
  'draft_email',
  'send_message',
  'owner_reply',
  'sandbox_stdout',
  'skill_body',
  'audit_log',
  'r2_summary',
  'outbox',
]);
export type SanitiseDestination = z.infer<typeof sanitiseDestinationSchema>;

export const sanitiseDestinationPolicySchema = z.strictObject({
  payload_kind: z.enum(['text', 'structured', 'text_or_structured']),
  max_chars: z.int().positive(),
  max_depth: z.int().nonnegative(),
  max_object_fields: z.int().nonnegative(),
  max_array_items: z.int().nonnegative(),
  max_key_chars: z.int().nonnegative(),
});
export type SanitiseDestinationPolicy = z.infer<typeof sanitiseDestinationPolicySchema>;

// The one size the model's own context (system prompt and conversation window) may reach on the wire: the largest usable
// window on the roster. Each request is held to its own model's window, by deriveContextBudgetChars here and by the call
// ceiling the runtime checks in tokens before it sends (runtime llm/call-ceiling.ts).
export const MODEL_CONTEXT_MAX_CHARS = Math.max(...modelNameSchema.options.map(usableContextTokens)) * BUDGET_CHARS_PER_TOKEN;

export const SANITISE_DESTINATION_POLICIES = {
  memory_block: {
    payload_kind: 'text_or_structured',
    max_chars: 2_048,
    max_depth: 4,
    max_object_fields: 8,
    max_array_items: 10,
    max_key_chars: 64,
  },
  system_prompt: {
    payload_kind: 'text_or_structured',
    max_chars: MODEL_CONTEXT_MAX_CHARS,
    // The only structured payload this destination accepts is a derived health view its closed schema admits, so the view's
    // own bounds are the caps: a fixed figure here refused whole runs once the inventory listed more kinds than it allowed.
    max_depth: DERIVED_HEALTH_VIEW_BOUNDS.depth,
    max_object_fields: DERIVED_HEALTH_VIEW_BOUNDS.fields,
    max_array_items: DERIVED_HEALTH_VIEW_BOUNDS.items,
    max_key_chars: 128,
  },
  internal_context: {
    payload_kind: 'structured',
    max_chars: MODEL_CONTEXT_MAX_CHARS,
    max_depth: 16,
    max_object_fields: 256,
    max_array_items: 1_024,
    max_key_chars: 128,
  },
  draft_document: {
    payload_kind: 'text_or_structured',
    max_chars: 51_200,
    max_depth: 4,
    max_object_fields: 8,
    max_array_items: 16,
    max_key_chars: 128,
  },
  draft_email: {
    payload_kind: 'text_or_structured',
    max_chars: 51_200,
    max_depth: 4,
    max_object_fields: 12,
    max_array_items: 50,
    max_key_chars: 128,
  },
  send_message: {
    payload_kind: 'text_or_structured',
    max_chars: 4_096,
    max_depth: 4,
    max_object_fields: 8,
    max_array_items: 16,
    max_key_chars: 128,
  },
  // Owner-bound reply text (ADR-0024). It goes only to the owner's own channel, whose adapter splits it into what each
  // surface carries, and the model's output limit already bounds it, so its size cap is the wire ceiling: a reply the model
  // could write is never dropped for length. The behavioural difference from send_message lives in the runtime health
  // free-text gate, which treats null-taint owner/model conversation as conversation here, as at internal_context.
  owner_reply: {
    payload_kind: 'text_or_structured',
    max_chars: MODEL_CONTEXT_MAX_CHARS,
    max_depth: 4,
    max_object_fields: 8,
    max_array_items: 16,
    max_key_chars: 128,
  },
  sandbox_stdout: {
    payload_kind: 'text_or_structured',
    max_chars: 10_240,
    max_depth: 8,
    max_object_fields: 64,
    max_array_items: 128,
    max_key_chars: 128,
  },
  skill_body: {
    payload_kind: 'text_or_structured',
    max_chars: 40_000,
    max_depth: 8,
    max_object_fields: 64,
    max_array_items: 128,
    max_key_chars: 128,
  },
  audit_log: {
    payload_kind: 'structured',
    max_chars: 65_536,
    max_depth: 12,
    max_object_fields: 32,
    max_array_items: 128,
    max_key_chars: 128,
  },
  r2_summary: {
    payload_kind: 'structured',
    max_chars: 16_384,
    max_depth: 8,
    max_object_fields: 32,
    max_array_items: 128,
    max_key_chars: 128,
  },
  outbox: {
    payload_kind: 'text_or_structured',
    max_chars: 4_096,
    max_depth: 4,
    max_object_fields: 16,
    max_array_items: 32,
    max_key_chars: 128,
  },
} as const satisfies Readonly<Record<SanitiseDestination, SanitiseDestinationPolicy>>;

// Enum order is execution order (ADR-0024): the five checks run 1 through 5, fail closed,
// canary fail-fast first. 'pii' redacts and allows — it is the only check that never rejects.
export const sanitiseCheckSchema = z.enum([
  'canary_token',
  'health_value',
  'pii',
  'instruction_pattern',
  'size_cap',
]);
export type SanitiseCheck = z.infer<typeof sanitiseCheckSchema>;

export const sanitiseFailureReasonSchema = z.enum([
  'canary_leak',
  'secret_leak',
  'health_value_leak',
  'oversize',
  'invalid_payload',
]);
export type SanitiseFailureReason = z.infer<typeof sanitiseFailureReasonSchema>;

// Which sanitiser stage produced an invalid_payload denial. Diagnostic only, never a reason: hard/soft
// handling keys on `reason`. A decode failure inside the secret or health scan reports `decode`, the stage
// that actually failed, with the view kind, the decode layer and whether nesting or the decode budget ran out.
// Content-free by construction: enums and a small integer.
export const sanitiseDenialStageSchema = z.enum([
  'prepare',
  'decode',
  'health',
  'external_health',
  'pii',
  'policy',
]);
export type SanitiseDenialStage = z.infer<typeof sanitiseDenialStageSchema>;

export const sanitiseDecodeFailureSchema = z.strictObject({
  cause: z.enum(['nesting', 'budget']),
  kind: z.enum(['json', 'percent', 'base64', 'mixed']),
  depth: z.int().min(1).max(8),
});
export type SanitiseDecodeFailure = z.infer<typeof sanitiseDecodeFailureSchema>;

export const sanitiseDenialDiagnosticSchema = z.strictObject({
  stage: sanitiseDenialStageSchema,
  decode: sanitiseDecodeFailureSchema.optional(),
});
export type SanitiseDenialDiagnostic = z.infer<typeof sanitiseDenialDiagnosticSchema>;

// Which composer layer rejected the fragment - the reason names the guard, this names where
// the poisoned bytes entered, so a typed failure points at one store. Content-free like the
// reason vocabulary (2026-09-27 P0: canary_leak with no source hid the fragment for hours).
export const sanitisationFailureSourceSchema = z.enum([
  'recall_memory',
  'recall_episode',
  'narrative',
  'health_view',
  'skill',
  'staged_input',
  'material',
  'final_pass',
  'unknown',
]);
export type SanitisationFailureSource = z.infer<typeof sanitisationFailureSourceSchema>;

export const redactionKindSchema = z.enum([
  'email',
  'phone',
  'attendee_name',
  'address',
  'credit_card',
  'instruction_pattern',
  'health_value',
  // External content still decodable past the scribe's decode limit, withheld in place on reads into the model.
  'deep_encoding',
  // A canary or a written secret in model text headed to the owner, replaced in place.
  'credential',
]);
export type RedactionKind = z.infer<typeof redactionKindSchema>;

// Redactions travel as counts only, never the redacted text (ADR-0024); a redaction record
// that redacted nothing is unrepresentable.
export const redactionSchema = z.strictObject({
  kind: redactionKindSchema,
  count: z.int().positive(),
});
export type Redaction = z.infer<typeof redactionSchema>;

export const EXTERNAL_SOURCE_TAINT = 'external' as const;
export const sourceTaintSchema = z.literal(EXTERNAL_SOURCE_TAINT).nullable();
export type SourceTaint = z.infer<typeof sourceTaintSchema>;

export const sanitiseInputSchema = z.strictObject({
  payload: z.json(),
  destination: sanitiseDestinationSchema,
  canary_tokens: canaryTokensSchema,
  source_taint: sourceTaintSchema,
  // Owner-ratified 2026-09-26: dynamic per-model context budgets. Optional TIGHTEN-ONLY override
  // for this destination policy's max_chars - the scribe applies min(policy.max_chars, override),
  // so a caller can only shrink the budget below the pinned wire ceiling, never loosen it.
  // Derived per request-model by deriveContextBudgetChars (model/context-budget.ts); callers
  // without a model in scope omit it and keep the wire ceiling exactly as today.
  max_chars_override: z.int().positive().optional(),
});
export type SanitiseInput = z.infer<typeof sanitiseInputSchema>;

export const sanitiseResultSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    payload: z.json(),
    source_taint: sourceTaintSchema,
    redactions: z.array(redactionSchema),
  }),
  z.strictObject({
    ok: z.literal(false),
    check: sanitiseCheckSchema,
    reason: sanitiseFailureReasonSchema,
    diagnostic: sanitiseDenialDiagnosticSchema.optional(),
  }),
]);
export type SanitiseResult = z.infer<typeof sanitiseResultSchema>;

// Check 1: only the actual session canary values are tripwires. The former
// 16-hex shape scan collided with ordinary provider IDs and mail text.

// Check 2 — raw sensor readings never persist outside Supabase and never reach ANY sanitise
// destination, internal ones included; they have no continuity exception (ADR-0024). Targeted
// lockout, not blanket number rejection — that was a rejected option.
//
// ADR-0024's canonical §Check-2 block enumerates only four families in a prose shape. Two
// forward-compatible tightenings (both sanctioned by ADR-0024 §Consequences; the canonical block
// should be amended to match — cross-repo follow-up, FOUNDATION-HANDOVER §6.1):
//   (1) the pinned Art-9 forbidden set is broader (guard-health-leak HEALTH_TOKENS + the security-
//       checklist): body weight/mass, blood pressure incl. systolic/diastolic, and energy expenditure;
//   (2) health data travels as STRUCTURED payloads — snake_case / kebab / camelCase keys, a unit glued
//       to the key (hrv_ms, weightKg, systolicMmHg), and quoted numeric or BP-ratio values.
// PRECISION: specific tokens match on any separator; the ambiguous short tokens are gated so
// whitespace prose is not redacted — hr/weight take a bare number on a colon/equals key but need a
// unit on bare whitespace ("1 hr 30", "edge weight 10"); bp needs a ratio or mmHg (not "bp 3" basis
// points); sleep needs a duration unit (not a "sleep 60" backoff). Structural leakage (a value nested
// under an inner key, a word between key and number, CSV commas) and metrics outside these families
// are the ADR-0074 §Move1.4 grader's job, not this deterministic floor. Single-source vocabulary: the
// ADR-0074 DELIVER egress floor reuses these patterns rather than declaring a second copy.
const QUOTE = String.raw`["']?`;
// The number tail, and (separately) a ratio tail (140/90) used only where a ratio is a real reading
// (blood pressure) — never grafted onto a bare weight or count.
// Whitespace runs are never ambiguous: a quote ends one, so no two neighbouring `\s*` can split a run between them (three of
// them in a row made a long run of blanks after a health word cost O(n^3)).
const QUOTED = String.raw`(?:["']\s*)?`;
const RAW_NUM = String.raw`${QUOTED}\d+(?:\.\d+)?`;
const RAW_RATIO = String.raw`${QUOTED}\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?`;
// Key/value separator: one colon, equals, or whitespace char, with an optional quote on either side
// so a quoted key and a quoted value in a serialized payload are both caught, not only prose.
const KV = String.raw`${QUOTE}(?:\s*[:=]\s*|\s+)${QUOTED}`;
// A STRUCTURED key/value separator — colon or equals only, no bare whitespace. A serialized field (a
// colon/equals key carrying a number) is a health value even without a unit; bare-whitespace prose is not.
const KV_KEY = String.raw`${QUOTE}\s*[:=]\s*${QUOTED}`;
// Units that also appear glued to a key as a suffix (hrv_ms, weight_kg, systolicMmHg, oxygen…Percent).
const UNIT = String.raw`ms|millisec|bpm|beats|breaths?(?:[\s_-]*per[\s_-]*minute)?|mmhg|kg|kgs|lb|lbs|pounds?|kcal|cal|calories|percent|pct|%|hours?|hrs?|mins?|minutes?|celsius|fahrenheit|mg(?:\/|[\s_-]*per[\s_-]*)dl|mmol(?:\/|[\s_-]*per[\s_-]*)l`;

// SPECIFIC token: `\b(?:token)` anchors the WHOLE (possibly multi-word / snake_case) token so an
// underscore inside `body_weight` cannot defeat it; an optional glued unit suffix follows, then the
// separator and a number or ratio. These tokens are unambiguous enough to need no unit. `[\s_-]?`
// under the case-insensitive flag also covers camelCase (`bloodPressure`) and the concatenated form.
const specific = (token: string): RegExp =>
  new RegExp(String.raw`\b(?:${token})(?:[\s_-]?(?:${UNIT}))?${KV}(?:${RAW_RATIO}|${RAW_NUM})`, 'gi');
// AMBIGUOUS short token: a family unit is REQUIRED — glued as a key suffix or trailing the number —
// so a bare short token plus an unrelated number (an HR-team count, a basis-points delta, an ML edge
// weight, a backoff duration) never matches.
const ambiguous = (token: string, unit: string): RegExp =>
  new RegExp(
    String.raw`\b(?:${token})(?:[\s_-]?(?:${unit}))${KV}(?:${RAW_NUM})` +
      `|` +
      String.raw`\b(?:${token})${KV}(?:${RAW_NUM})\s*(?:${unit})\b`,
    'gi',
  );
// KEYED-OR-UNIT (hr, weight): a bare number is a health value on a STRUCTURED (colon/equals) key —
// the real wearable-payload shape — but on bare whitespace it needs a unit, so bare-whitespace prose
// (a duration, a graph edge weight, an ML class weight) stays clear. Also matches a glued unit suffix
// or a trailing unit. Art-9 fail-safe: a colon-keyed non-health team reference is over-redacted — a
// rejected write is recoverable, a leaked body weight is not — so recall wins over that rare false
// positive (a bare whitespace team reference still stays clear).
const keyedOrUnit = (token: string, unit: string): RegExp =>
  new RegExp(
    String.raw`\b(?:${token})${KV_KEY}(?:${RAW_NUM})` +
      `|` +
      String.raw`\b(?:${token})(?:[\s_-]?(?:${unit}))${KV}(?:${RAW_NUM})` +
      `|` +
      String.raw`\b(?:${token})${KV}(?:${RAW_NUM})\s*(?:${unit})\b`,
    'gi',
  );

export const RAW_SENSOR_PATTERNS: readonly RegExp[] = [
  specific(String.raw`hrv|heart[\s_-]?rate[\s_-]?variability`),
  specific(String.raw`resting[\s_-]?heart[\s_-]?rate|heart[\s_-]?rate|pulse`),
  specific(String.raw`spo2|oxygen[\s_-]?saturation|blood[\s_-]?oxygen|o2[\s_-]?sat(?:uration)?`),
  specific(String.raw`systolic|diastolic|body[\s_-]?weight|body[\s_-]?mass`),
  specific(String.raw`calorie[\s_-]?burn|calories[\s_-]?burned|active[\s_-]?energy`),
  specific(String.raw`sleep[\s_-]?(?:hours?|duration|mins?|minutes?)`),
  specific(
    String.raw`steps|step[\s_-]?count|motion|circadian|sleep[\s_-]?efficiency|sleep[\s_-]?stages?|body[\s_-]?temperature|respiratory[\s_-]?rate|breathing[\s_-]?rate|blood[\s_-]?glucose|glucose|provider[\s_-]?payload|health[\s_-]?payload|raw[\s_-]?payload`,
  ),
  // Blood pressure reads as a ratio (140/90) or a number with an mmHg unit; a bare `bp` plus an
  // integer (finance basis points) must not match, so `bp` alone requires the ratio or the unit.
  new RegExp(
    String.raw`\b(?:blood[\s_-]?pressure|bp[\s_-]?sys(?:tolic)?|bp[\s_-]?dia(?:stolic)?|sys[\s_-]?\/[\s_-]?dia)${KV}(?:${RAW_RATIO}|${RAW_NUM})`,
    'gi',
  ),
  new RegExp(
    String.raw`\bbp${KV}(?:${RAW_RATIO})` + `|` + String.raw`\bbp${KV}(?:${RAW_NUM})\s*mmhg\b`,
    'gi',
  ),
  keyedOrUnit(String.raw`hr`, String.raw`bpm|beats`),
  keyedOrUnit(String.raw`weight`, String.raw`kg|kgs|lb|lbs|pounds?`),
  ambiguous(
    String.raw`sleep|slept|rem[\s_-]?sleep|deep[\s_-]?sleep|time[\s_-]?asleep`,
    String.raw`hours?|hrs?|mins?|minutes?`,
  ),
];

// Numeric derived health is forbidden at every generic destination. Allowed nonnumeric health
// context crosses only the strict destination view owned by health/crs.
export const DERIVED_SCORE_PATTERNS: readonly RegExp[] = [
  /\b(crs|form|recovery|load)[:\s]+(\d{1,3})\b/gi,
];

export const rawSensorActionSchema = z.enum(['reject']);
export type RawSensorAction = z.infer<typeof rawSensorActionSchema>;

// reject_scored_on_external_read (core build plan H-3): form, recovery and load are also ordinary words ("Form 16",
// "load 3 trucks", "recovery 2 days"). Where external content - the owner's own mail, calendar or a page - is read into
// his turn, one of these words with a bare number is not a derived score; with "score", a unit or a % it still is, and
// crs, the sensor families and structured health are unchanged. Every persistence and egress destination keeps 'reject'.
export const derivedScoreActionSchema = z.enum(['reject', 'reject_scored_on_external_read']);
// The derived-score words that are also ordinary English. crs is Waldo's own name and is never spared.
export const PLAIN_WORD_DERIVED_SCORES = ['form', 'recovery', 'load'] as const;
export type DerivedScoreAction = z.infer<typeof derivedScoreActionSchema>;

export const healthRuleSchema = z.strictObject({
  raw_sensor: rawSensorActionSchema,
  derived_score: derivedScoreActionSchema,
});
export type HealthRule = z.infer<typeof healthRuleSchema>;

// Generic persistence and egress destinations reject both raw and numeric-derived health.
// Nonnumeric health context requires the strict, explicitly eligible health destination view.
export const HEALTH_DESTINATION_RULES: Readonly<Record<SanitiseDestination, HealthRule>> = {
  memory_block: { raw_sensor: 'reject', derived_score: 'reject' },
  system_prompt: { raw_sensor: 'reject', derived_score: 'reject' },
  internal_context: { raw_sensor: 'reject', derived_score: 'reject_scored_on_external_read' },
  draft_document: { raw_sensor: 'reject', derived_score: 'reject' },
  draft_email: { raw_sensor: 'reject', derived_score: 'reject' },
  send_message: { raw_sensor: 'reject', derived_score: 'reject' },
  owner_reply: { raw_sensor: 'reject', derived_score: 'reject' },
  sandbox_stdout: { raw_sensor: 'reject', derived_score: 'reject' },
  skill_body: { raw_sensor: 'reject', derived_score: 'reject' },
  audit_log: { raw_sensor: 'reject', derived_score: 'reject' },
  r2_summary: { raw_sensor: 'reject', derived_score: 'reject' },
  outbox: { raw_sensor: 'reject', derived_score: 'reject' },
};

// A number written with a country code: a plus sign and, after the first digit, eight to fourteen more, which is the most E.164
// allows. Glued to a letter ("call+44..."), it takes nine or more, so "x+123456789" is not one; a date after the country code
// ("+1 2026-11-06") is not one either. A WhatsApp link (wa.me/919876543210) writes the number with no plus, and only that link
// says the digits are one: a bare twelve-digit run is as often a UPI or IRCTC reference. An Indian mobile is also written in two
// groups of five with a space between them, or with its national 0, with or without a hyphen; without the 0, a hyphen would take
// every price or salary range such as 75000-80000. Each digit is read once, so a long run of digits and signs cannot slow the
// scan: it starts at a plus sign, a link or a lookbehind-checked digit and never reads past fifteen digits.
const PLUS_COUNTRY = String.raw`\+[1-9](?!\d{0,2}[\s.()-]{0,2}(?:19|20)\d\d-[01]\d-[0-3]\d(?!\d))`;
const PHONE_DIGIT = String.raw`(?:[\s.()-]{0,2}\d)`;
export const PHONE_OUTSIDE_US = new RegExp([
  String.raw`(?<![\dA-Za-z+])${PLUS_COUNTRY}${PHONE_DIGIT}{8,14}(?!\d)`,
  String.raw`(?<=[A-Za-z])${PLUS_COUNTRY}${PHONE_DIGIT}{9,14}(?!\d)`,
  String.raw`(?<=\b[Ww][Aa]\.[Mm][Ee]\/)[1-9]\d{7,14}(?!\d)`,
  String.raw`(?<![\d+])0?[6-9]\d{4}\s\d{5}(?!\d)`,
  String.raw`(?<![\d+])0[6-9]\d{4}-?\d{5}(?!\d)`,
].join('|'), 'g');

// Check 3 — PII is redacted, never rejected (ADR-0024 false-positive policy: uncertainty
// defaults to redact + allow). Attendee names and street addresses use heuristics owned by
// the runtime; these four are the pinned regex forms.
export const PII_PATTERNS = {
  // A match starts where its run of local-part characters starts, so each character is read once: starting on a word boundary
  // inside the run made a long run of "a.a.a." quadratic.
  email: /(?<![\w._%+-])[\w._%+-]+@[\w.-]+\.[a-zA-Z]{2,}\b/g,
  phone: new RegExp(`${PHONE_OUTSIDE_US.source}|\\b(\\+?1?[\\s.-]?)?\\(?\\d{3}\\)?[\\s.-]?\\d{3}[\\s.-]?\\d{4}\\b`, 'g'),
  // Not for use on its own: this is a candidate, looser than a card. Mask uuids and long hex ids first and hold a fifteen-digit
  // match to its check digit, as cardMatches does in runtime/src/scribe/sanitiser.ts.
  // A card candidate: sixteen digits in four groups of four, or an Amex 4-6-5, with a space, dot or hyphen between groups or
  // none, and no digit on either side. The runtime keeps the candidates that sit inside a uuid and holds a fifteen-digit
  // one to its check digit, so no part of an identifier is read as a card number.
  cc: /(?<!\d)(?:\d{4}[\s.-]?\d{4}[\s.-]?\d{4}[\s.-]?\d{4}|3[47]\d{2}[\s.-]?\d{6}[\s.-]?\d{5})(?!\d)/g,
  ipv4: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  ipv6: /(?<![0-9a-f:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,5}(?::[0-9a-f]{1,4}){1,2}|(?:[0-9a-f]{1,4}:){1,4}(?::[0-9a-f]{1,4}){1,3}|(?:[0-9a-f]{1,4}:){1,3}(?::[0-9a-f]{1,4}){1,4}|(?:[0-9a-f]{1,4}:){1,2}(?::[0-9a-f]{1,4}){1,5}|[0-9a-f]{1,4}:(?:(?::[0-9a-f]{1,4}){1,6})|:(?:(?::[0-9a-f]{1,4}){1,7}|:))(?![0-9a-f:])/gi,
} as const;

// Check 4 - external content cannot forge a conversation role. There is no keyword scoring:
// the defence against injected text is structural (fences, taint -> approval, egress checks).
// The only rule left neutralises role tags so external text cannot open a system/user turn.
export const ROLE_TAG_PATTERN = /<\s*(?:\/\s*)?(?:system|assistant|developer|user)\s*>/gi;

// ADR-0024's 2 KB memory-block cap in UTF-16 units — the single owner both the sanitiser
// table below and memoryContentSchema (hall.ts) derive from, so the schema seam and the
// sanitise seam cannot disagree on what fits in a block.
export const MEMORY_BLOCK_CONTENT_MAX = SANITISE_DESTINATION_POLICIES.memory_block.max_chars;

// Check 5 — caps compare UTF-16 length, matching the ADR-0024 length comparison; a
// destination absent here carries no pinned cap. Only sandbox stdout truncates on overflow;
// every other capped destination rejects.
export const SIZE_CAPS = {
  memory_block: SANITISE_DESTINATION_POLICIES.memory_block.max_chars,
  sandbox_stdout: SANITISE_DESTINATION_POLICIES.sandbox_stdout.max_chars,
  draft_document: SANITISE_DESTINATION_POLICIES.draft_document.max_chars,
  draft_email: SANITISE_DESTINATION_POLICIES.draft_email.max_chars,
  skill_body: SANITISE_DESTINATION_POLICIES.skill_body.max_chars,
} as const satisfies Partial<Record<SanitiseDestination, number>>;

export const SIZE_CAPS_TRUNCATE: readonly SanitiseDestination[] = ['sandbox_stdout'];

export const TRUNCATION_MARKER = '[truncated, full output at sandbox-output/{trace_id}]';

// Per-surface failure handling (ADR-0024): a memory_block rejection drops the write, marks
// the inbox entry rejected, and is never retried; sandbox stdout is replaced with the failure
// text; the rest reject through their tools. The three internal destinations carry no pinned
// audit code — they are not write surfaces in the failure table.
export const SANITISE_AUDIT_CODES = {
  memory_block: 'memory_write_rejected',
  sandbox_stdout: 'sandbox_sanitise_failed',
  draft_document: 'draft_doc_rejected',
  draft_email: 'draft_email_rejected',
  skill_body: 'skill_authoring_rejected',
  send_message: 'message_sanitise_failed',
} as const satisfies Partial<Record<SanitiseDestination, string>>;

export const SANDBOX_SANITISE_FAILURE_TEXT = '[output sanitisation failed: <reason>]';

// ADR-0049: external-origin text (web, document, MCP, connector, calendar/email body) is
// stamped tainted at the tool/adapter seam and stays tainted end-to-end. 'external' is the
// only pinned taint; null = no external origin — one representation, composed by both this
// stamp and the persisted inbox row (hall.ts). This module is the single owner of the taint
// vocabulary: the literal, the schema, and the detection primitive all live here, and every
// consumer — the tool gate (tools/handler) and the trust-escalation refines (this file +
// hall.ts) — routes through them, so a rename of the constant can never leave a stale
// hard-coded literal behind.
// External-taint DETECTION, not a gate decision: it answers only "did this value originate
// outside Waldo's trust boundary?" The privileged-action gate (ADR-0049) is tool-scoped and
// lives in tools/handler; external taint alone never blocks a tool — a tainted read is always
// allowed, only a tainted privileged action is barred from direct execution.
export function isExternalSourceTaint(taint: SourceTaint): boolean {
  return taint === EXTERNAL_SOURCE_TAINT;
}

// Tainted content never escalates trust class (ADR-0049): whatever provenance the text
// asserts, an external-tainted stamp lands 'inferred'. That also makes "always queues"
// structural — 'inferred' never dominates and never refreshes itself, so a tainted proposal
// can only wait in the inbox for the merge.
export const taintStampSchema = z
  .strictObject({
    source_trust: trustClassSchema,
    source_taint: sourceTaintSchema,
  })
  .refine((stamp) => !isExternalSourceTaint(stamp.source_taint) || stamp.source_trust === 'inferred', {
    error: 'tainted content never escalates trust class',
    path: ['source_trust'],
  });
export type TaintStamp = z.infer<typeof taintStampSchema>;
