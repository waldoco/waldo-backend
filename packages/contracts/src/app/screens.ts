import { z } from 'zod';
import { appFactAgeV1Schema } from './sync';
import { epochMsV1Schema } from './parts';

// The rebuild's app screens (ruling 23): the backend serves one contract per screen; the app lane builds them.
// `screens=1` in the app contract header. Scores are code-computed (ADR-0081) and 0-100; no raw reading travels here.
export const APP_SCREENS_CONTRACT_REVISION = 1;
const score = z.int().min(0).max(100);
const line = (max: number) => z.string().min(1).max(max).regex(/\S/);

// Form view: one score and one curve covering body, mind and cognition together, with no part breakdown (owner ruling, 29 Nov). Form now, its curve to bedtime, peak and trough windows, and Weight (planned demand by the hour) drawn beside it.
// Recovery is Form's tier-2 pillar. A null score means it could not be computed from what synced; `age` says how old its inputs are.
const point = z.strictObject({ at: epochMsV1Schema, value: score });
const window = z.strictObject({ kind: z.enum(['peak', 'trough']), start: epochMsV1Schema, end: epochMsV1Schema })
  .refine(w => w.start < w.end, { error: 'a window ends after it starts', path: ['end'] });
export const appFormViewV1Schema = z.strictObject({
  day: z.iso.date(), time_zone: z.string().min(1).max(64),
  form: score.nullable(), recovery: score.nullable(),
  curve: z.array(point).max(96), weight_by_hour: z.array(point).max(24), windows: z.array(window).max(4),
  // Waldo's one line on the day's shape, in words; no numbers.
  note: line(280).nullable(),
  // How sure Form is today, from how much of it was measured; null with no Form. GET /app/v1/form always sends it.
  confidence: z.enum(['high', 'medium', 'low']).nullable().optional(),
  // Additive (owner ruling 17), absent from older servers. Why Form is no surer; the Form method and whether an accepted ADR
  // names it; what Form rests on (measured, measured and what the owner told, or only what they told); notes the model may
  // say in words; and whether the curve is still the group-level prior alone, before the owner's own days shape it.
  confidence_reasons: z.array(z.enum(['night_not_measured', 'daytime_heart_not_measured', 'only_what_you_told_me', 'baseline_still_forming', 'source_less_certain'])).max(5).optional(),
  algorithm_version: z.string().regex(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*\.v[0-9]+$/).max(64).optional(),
  activation: z.enum(['candidate_unaccepted', 'accepted']).optional(),
  basis: z.enum(['measured', 'measured_and_told', 'from_what_you_told_me']).optional(),
  notes: z.array(z.enum(['feels_fine_carrying_debt', 'session_done_response_not_learned'])).max(2).optional(),
  provisional: z.boolean().optional(),
  age: appFactAgeV1Schema,
});

// The feel tap (POST /app/v1/form/feel, additive): how the owner says they feel right now, 1 to 5, an input to Form. Kept on the
// health plane only under the owner's health storage consent; without it nothing is kept and the answer says so.
export const appFeelTapRequestV1Schema = z.strictObject({ request_id: z.string().min(1).max(80), value: z.int().min(1).max(5) });
export const appFeelTapResultV1Schema = z.strictObject({ stored: z.boolean(), reason: z.enum(['consent_required']).nullable() });

// "What Waldo knows": the life model (a health entry names its department when Waldo has filed it under one), one entry per claim, editable by the owner. An owner's correction wins over Waldo's
// inference and every revision keeps its history (revisions counts them).
export const appKnowsKindV1Schema = z.enum(['profile', 'people', 'projects', 'spots', 'constellation', 'health']);
export const appKnowsHealthDepartmentV1Schema = z.enum(['sleep', 'recovery_autonomic', 'load_training', 'circadian_light', 'mind_cognition', 'nutrition_body', 'conditions_goals']);
export const appKnowsEntryV1Schema = z.strictObject({
  id: z.string().min(1).max(120), kind: appKnowsKindV1Schema, department: appKnowsHealthDepartmentV1Schema.nullable(),
  claim: line(2_000), evidence: z.array(z.strictObject({ source: z.enum(['mail', 'calendar', 'chat', 'health', 'contacts', 'location', 'owner']), label: line(200) })).max(10),
  // null where the store keeps no confidence or revision count for the entry.
  confidence: z.number().min(0).max(1).nullable(), last_checked: epochMsV1Schema, status: z.enum(['active', 'retired', 'disputed']),
  set_by: z.enum(['waldo', 'owner']), revisions: z.int().min(1).nullable(),
  // Additive: how sure Waldo is, in words with a reason (the owner said it, confirmed it, or an inference seen once or more).
  // Absent from older servers; null where none is recorded. evidence above carries where it was learned (source and label).
  confidence_level: z.enum(['high', 'medium', 'low']).nullable().optional(), confidence_reason: line(200).nullable().optional(),
}).refine(entry => entry.kind === 'health' || entry.department === null, { error: 'only a health entry names a department', path: ['department'] });
export const appKnowsPageV1Schema = z.strictObject({ entries: z.array(appKnowsEntryV1Schema).max(200), next_cursor: z.string().max(200).nullable() });
// One entry's revision history (GET /app/v1/knows/history?id=), oldest first: revision 0 is how the entry began and each
// correction after it is the next revision; undo_revision with revision r puts back revision r - 1 as a new revision.
export const appKnowsHistoryV1Schema = z.strictObject({
  id: z.string().min(1).max(120),
  revisions: z.array(z.strictObject({ revision: z.int().min(0), claim: line(2_000), set_by: z.enum(['waldo', 'owner']), at: epochMsV1Schema, current: z.boolean() })).min(1).max(100),
});
export const appKnowsEditRequestV1Schema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('correct'), id: z.string().min(1).max(120), claim: line(2_000), request_id: z.uuid() }),
  z.strictObject({ action: z.literal('confirm'), id: z.string().min(1).max(120), request_id: z.uuid() }),
  z.strictObject({ action: z.literal('retire'), id: z.string().min(1).max(120), request_id: z.uuid() }),
  // Puts an entry back as it was before the named revision; the undo is itself a revision.
  z.strictObject({ action: z.literal('undo_revision'), id: z.string().min(1).max(120), revision: z.int().min(1), request_id: z.uuid() }),
  z.strictObject({ action: z.literal('add'), kind: appKnowsKindV1Schema, department: appKnowsHealthDepartmentV1Schema.nullable(), claim: line(2_000), request_id: z.uuid() }),
]);

// Onboarding, in order: progress per source, the summary with open questions (the onboarding contract's summary paths), the tour,
// then the first report. Progress is one row per source with a state and counts only, never content; the data lane supplies it.
// intake: Waldo's run over the uploaded health history that learns the owner's baseline; it follows the upload, before the summary.
export const appOnboardingSourceV1Schema = z.enum(['health_history', 'mail', 'calendar', 'look_up', 'contacts', 'memory_import', 'intake']);
export const appOnboardingProgressV1Schema = z.strictObject({
  sources: z.array(z.strictObject({ source: appOnboardingSourceV1Schema, state: z.enum(['pending', 'reading', 'done', 'skipped']),
    read: z.int().min(0), total: z.int().min(0).nullable(),
    // health_history only: whether readings older than 90 days are kept (long-history consent), and the upload per kind of
    // reading (sleep, heart rate, workouts...) as the health plane counts it, counts only.
    long_history: z.boolean().optional(),
    kinds: z.array(z.strictObject({ kind: z.string().regex(/^[a-z][a-z0-9_]{0,40}$/), state: z.enum(['pending', 'reading', 'done', 'skipped']), read: z.int().min(0) })).max(40).optional() })).max(7)
    .refine(rows => new Set(rows.map(row => row.source)).size === rows.length, { error: 'one row per source' }),
});
// The first report: a dated snapshot of the life model taken when onboarding ends. Only the owner's corrections change it; a
// corrected entry says so and keeps its history. When the owner sets up again, the redo's first run takes it afresh, with a
// later taken_at. The live map keeps growing and is read through "What Waldo knows".
export const appFirstReportV1Schema = z.strictObject({
  taken_at: epochMsV1Schema,
  entries: z.array(z.strictObject({ entry: appKnowsEntryV1Schema, corrected_by_owner: z.boolean() })).max(200),
});

// Skills: loadable how-tos. Waldo may propose an edit; the owner sees it beside the current text and accepts, edits or rejects.
export const appSkillV1Schema = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), title: line(120), body: z.string().min(1).max(20_000),
  provenance: z.enum(['system', 'connector', 'user', 'agent_authored']), editable: z.boolean(),
  proposed: z.strictObject({ body: z.string().min(1).max(20_000), why: line(500), at: epochMsV1Schema }).nullable(),
  updated_at: epochMsV1Schema,
});
export const appSkillsPageV1Schema = z.strictObject({ skills: z.array(appSkillV1Schema).max(100) });
export const appSkillEditRequestV1Schema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('edit'), name: z.string().min(1).max(64), body: z.string().min(1).max(20_000), request_id: z.uuid() }),
  z.strictObject({ action: z.literal('accept_proposal'), name: z.string().min(1).max(64), request_id: z.uuid() }),
  z.strictObject({ action: z.literal('reject_proposal'), name: z.string().min(1).max(64), request_id: z.uuid() }),
  // Removes the skill from every run and from this list; its versions are kept, and only the owner's own edit brings it back.
  z.strictObject({ action: z.literal('remove'), name: z.string().min(1).max(64), request_id: z.uuid() }),
]);

// Progress over weeks (longevity): per week, a band and Waldo's words for Form, Recovery, Weight and each health department,
// with the spots (life-model ids) behind it. Bands and words only; no reading travels here or into logs.
export const appProgressBandV1Schema = z.enum(['better', 'steady', 'worse', 'not_enough_data']);
export const appProgressSeriesV1Schema = z.strictObject({
  subject: z.union([z.enum(['form', 'recovery', 'weight']), appKnowsHealthDepartmentV1Schema]),
  weeks: z.array(z.strictObject({ week_start: z.iso.date(), band: appProgressBandV1Schema })).max(52),
  words: line(500).nullable(), spot_ids: z.array(z.string().min(1).max(120)).max(10),
});
export const appProgressViewV1Schema = z.strictObject({ series: z.array(appProgressSeriesV1Schema).max(12), age: appFactAgeV1Schema })
  .refine(view => view.series.every(s => !/\d/.test(s.words ?? '')), { error: 'progress words carry no numbers', path: ['series'] });

// Consent per source (ruling 22). The contacts and location sharing shapes themselves are the data lane's contracts; this is
// only the consent step for each source: use, how long it is kept, how to delete it, on/off.: one onboarding step each, saying the use and the retention, with on/off and delete.
// health: whether the model may use the owner's health data (model use only; turning it off deletes nothing).
export const appConsentSourceV1Schema = z.enum(['contacts', 'location', 'screen_time', 'health_history_long', 'health']);
export const appConsentStateV1Schema = z.strictObject({
  source: appConsentSourceV1Schema, state: z.enum(['never_asked', 'on', 'off']),
  use: line(600), retention: line(300), how_to_delete: line(300), changed_at: epochMsV1Schema.nullable(),
  // What is held now from this source can be deleted, whatever the state.
  deletable: z.boolean(),
  copy_version: z.int().min(1),
  // What Waldo cannot do while this is off, in plain words (health: no body-based planning; the check-in is used instead).
  without_it: line(400).nullable().optional(),
  // Contacts and location (the data lane's contacts-location.ts): each purpose keeps its own epoch, sent as expected_epoch with a
  // change of that purpose (0 when never set); model use is its own consent beneath storage. Re-read after withdrawing storage, which
  // also moves model use. null for a source not served there.
  phone_context: z.strictObject({
    // null for health, which has no storage consent of its own.
    storage_epoch: z.int().min(0).nullable(), model_use: z.enum(['never_asked', 'on', 'off']), model_epoch: z.int().min(0),
  }).nullable(),
});
export const appConsentPageV1Schema = z.strictObject({ sources: z.array(appConsentStateV1Schema).max(8) });
export const appConsentSetRequestV1Schema = z.strictObject({ source: appConsentSourceV1Schema, on: z.boolean(), copy_version: z.int().min(1), request_id: z.uuid() });
export const appConsentDeleteRequestV1Schema = z.strictObject({ source: appConsentSourceV1Schema, request_id: z.uuid() });
export type AppFormViewV1 = z.infer<typeof appFormViewV1Schema>;
export type AppKnowsEntryV1 = z.infer<typeof appKnowsEntryV1Schema>;
export type AppConsentStateV1 = z.infer<typeof appConsentStateV1Schema>;

// Pause (owner's own setting, a delivery fence): no message Waldo starts goes out until `until` (or until resumed); answers to
// what the owner writes still go. GET answers the current pause; POST sets or clears it.
export const APP_PAUSE_MAX_MS_V1 = 7 * 24 * 60 * 60_000;
export const appPauseStateV1Schema = z.strictObject({ paused_until: epochMsV1Schema.nullable() });
export const appPauseRequestV1Schema = z.strictObject({ until: epochMsV1Schema.nullable(), request_id: z.uuid() });
