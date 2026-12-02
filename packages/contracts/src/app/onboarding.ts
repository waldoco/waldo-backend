import { z } from 'zod';

// First run, the consent ledger and the owner look-up findings, app.v1. Additive and self-contained: it imports only zod so
// the app can pin it verbatim. Owner identity is never in a request; the authenticated serving adapter derives it.
// Health consent is not here: it stays in the health plane's own per-source ledger (health-ingest.ts), and the first run's
// health step only reads it. One consent, one representation: the purposes below are the non-health ones, and no health
// source or purpose, WHOOP's express authorization included, is ever a value here. WHOOP's authorization is the health plane's
// (whoop, storage_compute) and (whoop, model_processing) grants, both live.

// The copy versions a grant is recorded against. A grant names the version the owner saw; a stale version is refused, so a
// record always points at the copy that was on screen. Notice copy 1 says Waldo may look the owner up on the public web.
export const APP_TERMS_VERSION_V1 = 1;
export const APP_PRIVACY_NOTICE_VERSION_V1 = 1;
// Where each version is published. A new version is published at the same address, so a page always shows the newest copy
// and the version on it says which one an acceptance named.
export const APP_TERMS_URL_V1 = 'https://www.heywaldo.in/terms';
export const APP_PRIVACY_NOTICE_URL_V1 = 'https://www.heywaldo.in/privacy';
export const APP_ONBOARDING_MAX_REQUEST_BYTES_V1 = 4096;
// The setup answers carry up to nine answers in the owner's own words, so their route takes more: the longest valid body,
// in characters JSON spells out as six bytes each, fits.
export const APP_SETUP_ANSWERS_MAX_REQUEST_BYTES_V1 = 32768;

const epoch = z.int().nonnegative();
const count = z.int().nonnegative();
export const appOnboardingRequestIdV1Schema = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/);
const requestId = appOnboardingRequestIdV1Schema;
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
// Structural only. The serving adapter also checks the name against the platform's zone database.
const timezone = z.string().min(1).max(80).regex(/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+){0,2}$/);

// Consent ledger. terms and privacy_notice are accepted once per copy version and end only with the account. owner_lookup is
// the owner's yes to Waldo looking them up on the public web and keeping what it finds; withdrawing it erases every finding.
export const appConsentPurposeV1Schema = z.enum(['terms', 'privacy_notice', 'owner_lookup']);
export const appConsentStateV1Schema = z.strictObject({
  purpose: appConsentPurposeV1Schema,
  version: z.int().positive().nullable(),
  status: z.enum(['granted', 'withdrawn', 'not_granted']),
  granted_at: epoch.nullable(),
  withdrawn_at: epoch.nullable(),
  // Whether the yes counts now: granted, at the current copy, offered by this server, with its prerequisite live. A yes the
  // server holds back (a switch off) or an older copy reads granted and not active; a settings screen shows active.
  active: z.boolean(),
  // The copy version this server requires now. Listed for a build at onboarding revision 3 (see
  // APP_ONBOARDING_CONSENT_VERSION_REVISION_V1), never in a grant or withdrawal answer.
  current_version: z.int().positive().optional(),
}).superRefine((state, ctx) => {
  if (state.active && state.status !== 'granted') ctx.addIssue({ code: 'custom', path: ['active'], message: 'only a granted purpose can be active' });
  if ((state.status === 'not_granted') !== (state.granted_at === null) || (state.status === 'not_granted') !== (state.version === null)) ctx.addIssue({ code: 'custom', path: ['granted_at'], message: 'only a never-granted purpose has no version or grant time' });
  if ((state.status === 'withdrawn') !== (state.withdrawn_at !== null)) ctx.addIssue({ code: 'custom', path: ['withdrawn_at'], message: 'withdrawn status and withdrawn_at must agree' });
  if (state.withdrawn_at !== null && state.granted_at !== null && state.withdrawn_at < state.granted_at) ctx.addIssue({ code: 'custom', path: ['withdrawn_at'], message: 'withdrawal cannot precede grant' });
  if (state.status === 'withdrawn' && state.purpose !== 'owner_lookup') ctx.addIssue({ code: 'custom', path: ['status'], message: 'only owner_lookup can be withdrawn; terms and the notice end with the account' });
});
// age_attested_18_plus is true once the owner has said they are 18 or over; it is recorded on the account, never only ticked.
// agreements_offered is false while this server holds back the terms and the notice (until their copy is approved): the app
// then shows no agreements step, terms and privacy_notice are refused not_offered, and the steps after the agreements run with
// the agreements step pending, in a completed run too, until they are offered and accepted on the consent route. owner_lookup_offered is false while this server does not offer the look-up (until the notice that discloses it is
// published, and whenever the agreements are held back): the app then does not ask, and a grant is refused not_offered.
// owner_lookup can be granted only after privacy_notice.
export const appConsentListV1Schema = z.strictObject({
  age_attested_18_plus: z.boolean(),
  agreements_offered: z.boolean(),
  owner_lookup_offered: z.boolean(),
  consents: z.array(appConsentStateV1Schema).length(appConsentPurposeV1Schema.options.length)
    .refine(rows => new Set(rows.map(row => row.purpose)).size === rows.length, 'each purpose is listed once'),
});
// Onboarding revision 3 (`onboarding=3`) adds current_version to each listed consent, so a build that carries an older copy can
// say "update Waldo" before the owner ticks and Accept is refused stale_version. It is listed while the agreements are held back
// too, naming the copy that would be required. A build below revision 3 gets each row exactly as before, without it.
export const APP_ONBOARDING_CONSENT_VERSION_REVISION_V1 = 3;
export const appConsentListAtRevision = (list: AppConsentListV1, revision: number): AppConsentListV1 =>
  revision >= APP_ONBOARDING_CONSENT_VERSION_REVISION_V1 ? list
    : { ...list, consents: list.consents.map(({ current_version: _current, ...row }) => row) };
export const appConsentGrantV1Schema = z.strictObject({
  request_id: requestId, purpose: appConsentPurposeV1Schema, version: z.int().positive(), age_attested_18_plus: z.literal(true),
});
export const appConsentWithdrawV1Schema = z.strictObject({ request_id: requestId, purpose: z.literal('owner_lookup') });
// findings_erased counts the look-up findings a withdrawal removed; it is 0 for a grant and for a replay.
export const appConsentChangeV1Schema = z.strictObject({ consent: appConsentStateV1Schema, replayed: z.boolean(), findings_erased: count });

// First run. Three questions at most, each skippable: name, brief_time and priority are the only steps that ask the owner
// anything. google and health are connections the owner may decline; channel is a choice among fixed surfaces, with the app
// the default when it is skipped, plus linking a chat channel (iMessage, WhatsApp or Telegram, one flow for all); first_look is Waldo's first piece of work. A step is pending until the owner answers,
// connects or skips it.
export const appOnboardingStepV1Schema = z.enum(['agreements', 'name', 'google', 'health', 'first_look', 'brief_time', 'priority', 'channel']);
export const appOnboardingStepStateV1Schema = z.enum(['pending', 'done', 'skipped']);
export const APP_ONBOARDING_SKIPPABLE_V1 = ['name', 'google', 'health', 'brief_time', 'priority', 'channel'] as const;
// Where Waldo's proactive messages go: the Brief, reminders and follow-ups. This is the console's own setting (app by default).
// Choosing whatsapp or both before WhatsApp is linked is safe: delivery falls back to the app until the number is linked.
// app_imessage keeps the app taking the work and sends iMessage a copy.
export const appProactiveSurfaceV1Schema = z.enum(['app', 'whatsapp', 'both', 'app_imessage']);
// The chat channels an owner can link, the same flow for each: iMessage, WhatsApp and Telegram (the team's test channel while it
// lasts; the server stops offering it by reporting not_offered). linked is read live from the owner directory, never from the
// app's word. not_offered means this server cannot link it, so the app hides it; unknown means the directory could not be read.
export const appChatProviderV1Schema = z.enum(['imessage', 'whatsapp', 'telegram']);
export const appChatLinkStateV1Schema = z.enum(['linked', 'not_linked', 'not_offered', 'unknown']);
export const appOnboardingChannelsV1Schema = z.strictObject({
  surface: appProactiveSurfaceV1Schema,
  channels: z.array(z.strictObject({ provider: appChatProviderV1Schema, state: appChatLinkStateV1Schema })).length(appChatProviderV1Schema.options.length)
    .refine(rows => new Set(rows.map(row => row.provider)).size === rows.length, 'each provider is listed once'),
});
// A one-time code the owner sends from their own phone, which links that account to their own Waldo. It has no request_id: it
// is a secret that is never stored for a replay, and a repeat just issues another code. text is what to send; address and
// send_url are set only where Waldo knows the number to open: an sms: link that opens Messages for iMessage, a wa.me
// click-to-chat link that opens WhatsApp for WhatsApp, each with the code filled in. Linking is the owner's act in the app,
// never Waldo's: no tool issues a code, and one that did would have to go through an approval card.
export const appChannelLinkRequestV1Schema = z.strictObject({ provider: appChatProviderV1Schema });
export const appChannelLinkCodeV1Schema = z.strictObject({
  provider: appChatProviderV1Schema,
  code: z.string().regex(/^[A-HJ-NP-Z2-9]{10}$/),
  text: z.string().max(64),
  address: z.string().min(3).max(320).nullable(),
  send_url: z.string().max(512).regex(/^(sms:|https:\/\/wa\.me\/[1-9]\d{7,14}\?text=waldo%20[A-HJ-NP-Z2-9]{10}$)/).nullable(),
  expires_in_seconds: z.literal(600),
}).refine(link => link.text.endsWith(link.code), { error: 'the text to send carries the code', path: ['text'] })
  .refine(link => link.send_url === null
    || (link.provider === 'imessage' && link.send_url.startsWith('sms:'))
    || (link.provider === 'whatsapp' && link.send_url.endsWith(`?text=waldo%20${link.code}`) && link.send_url.startsWith('https://wa.me/')),
  { error: 'the link opens this provider with this code', path: ['send_url'] });

const steps = z.strictObject({
  agreements: appOnboardingStepStateV1Schema, name: appOnboardingStepStateV1Schema, google: appOnboardingStepStateV1Schema,
  health: appOnboardingStepStateV1Schema, first_look: appOnboardingStepStateV1Schema, brief_time: appOnboardingStepStateV1Schema,
  priority: appOnboardingStepStateV1Schema, channel: appOnboardingStepStateV1Schema,
}).refine(value => value.agreements !== 'skipped' && value.first_look !== 'skipped', 'agreements and first_look cannot be skipped');
// first_look.message_id is the main-chat client message id of the first-look request; the app reads its receipt and the reply
// through the chat routes. brief.time is null until the owner sets it; the first Brief goes out only once the zone is confirmed.
// channel.surface is the live proactive-surface setting, so the app reads it rather than guessing the default.
export const appOnboardingV1Schema = z.strictObject({
  version: z.literal(1),
  state: z.enum(['not_started', 'in_progress', 'completed']),
  run_id: z.string().regex(/^onb_[a-f0-9]{32}$/).nullable(),
  started_at: epoch.nullable(),
  completed_at: epoch.nullable(),
  steps,
  first_look: z.strictObject({ message_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).nullable() }),
  brief: z.strictObject({ time: clock.nullable(), timezone_confirmed: z.boolean() }),
  channel: z.strictObject({ surface: appProactiveSurfaceV1Schema }),
  revision,
}).superRefine((run, ctx) => {
  if ((run.state === 'not_started') !== (run.run_id === null) || (run.run_id === null) !== (run.started_at === null)) ctx.addIssue({ code: 'custom', path: ['run_id'], message: 'a run id and start time exist exactly once started' });
  if ((run.state === 'completed') !== (run.completed_at !== null)) ctx.addIssue({ code: 'custom', path: ['completed_at'], message: 'completed_at exists exactly once completed' });
  if ((run.steps.first_look === 'done') !== (run.first_look.message_id !== null)) ctx.addIssue({ code: 'custom', path: ['first_look'], message: 'a done first look names its message' });
});
// agreements.accept records terms and the notice at their current versions, the 18+ attestation and the owner's look-up choice
// in one step. health.connected is checked against the health plane's own consent ledger; an app's word alone never marks it.
// A device source counts on its storage grant; a cloud wearable such as WHOOP counts only with storage and model use both live.
const action = <Name extends string, Shape extends z.ZodRawShape>(name: Name, shape: Shape) => z.strictObject({ request_id: requestId, action: z.literal(name), ...shape });
export const appOnboardingActionV1Schema = z.discriminatedUnion('action', [
  action('start', {}),
  action('agreements.accept', { terms_version: z.int().positive(), notice_version: z.int().positive(), age_attested_18_plus: z.literal(true), owner_lookup: z.boolean() }),
  action('name.set', { name: z.string().trim().min(1).max(80) }),
  action('health.connected', {}),
  action('first_look.request', {}),
  action('brief_time.set', { time: clock, timezone }),
  action('priority.set', { text: z.string().trim().min(1).max(500) }),
  action('channel.set', { surface: appProactiveSurfaceV1Schema }),
  action('channel.linked', { provider: appChatProviderV1Schema }),
  action('skip', { step: z.enum(APP_ONBOARDING_SKIPPABLE_V1) }),
  action('complete', {}),
]);
export const appOnboardingResultV1Schema = z.strictObject({ request_id: requestId, onboarding: appOnboardingV1Schema, replayed: z.boolean() });

// Look-up findings: what Waldo found about the owner on the public web, each with the page it came from. A finding is
// external content and stays unconfirmed until the owner keeps or corrects it; only then does it become owner memory. Whether
// a page is the owner's, or a namesake's, is decided by the owner on each finding: forget removes it and bars it from coming
// back. There is no subject field, and its category is one of these: there is no category for health,
// religion, caste, politics or sexuality, so none can be stored. Every string renders as plain text, never markdown or links,
// except source.url, which the app opens only as an http(s) link.
export const appFindingCategoryV1Schema = z.enum(['work', 'education', 'public_work', 'based_in', 'public_profile', 'interest', 'achievement']);
export const appFindingIdV1Schema = z.string().regex(/^fnd_[a-f0-9]{32}$/);
export const APP_FINDING_TEXT_MAX_V1 = 300;
export const APP_FINDINGS_PAGE_MAX_V1 = 50;
// An unconfirmed finding is deleted this many days after found_at; one the owner kept or corrected stays.
export const APP_FINDING_UNCONFIRMED_DAYS_V1 = 30;
const httpUrl = z.url({ protocol: /^https?$/ }).max(2048);
export const appFindingV1Schema = z.strictObject({
  finding_id: appFindingIdV1Schema,
  category: appFindingCategoryV1Schema,
  text: z.string().min(1).max(APP_FINDING_TEXT_MAX_V1),
  source: z.strictObject({ url: httpUrl, title: z.string().max(300) }),
  state: z.enum(['unconfirmed', 'kept', 'corrected']),
  found_at: epoch,
  decided_at: epoch.nullable(),
}).refine(finding => (finding.state === 'unconfirmed') === (finding.decided_at === null), { error: 'decided_at exists exactly once the owner kept or corrected it', path: ['decided_at'] });
// Newest first. lookup is the owner_lookup consent status as it counts now. A withdrawal erases every finding, so the list is
// empty after one; when the look-up stops counting another way (the server's switch, a newer notice), what was found stays
// listed, and forgettable, with lookup not_granted.
export const appFindingListV1Schema = z.strictObject({
  lookup: appConsentStateV1Schema.shape.status,
  items: z.array(appFindingV1Schema).max(APP_FINDINGS_PAGE_MAX_V1),
  total: count,
  next_cursor: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).nullable(),
}).refine(page => page.total >= page.items.length, { error: 'total counts every finding', path: ['total'] });
export const appFindingListQueryV1Schema = z.strictObject({ cursor: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional() });
export const appFindingActionV1Schema = z.discriminatedUnion('action', [
  z.strictObject({ request_id: requestId, finding_id: appFindingIdV1Schema, action: z.literal('keep') }),
  z.strictObject({ request_id: requestId, finding_id: appFindingIdV1Schema, action: z.literal('correct'), text: z.string().trim().min(1).max(APP_FINDING_TEXT_MAX_V1) }),
  z.strictObject({ request_id: requestId, finding_id: appFindingIdV1Schema, action: z.literal('forget') }),
]);
export const appFindingResultV1Schema = z.strictObject({
  request_id: requestId, finding_id: appFindingIdV1Schema, outcome: z.enum(['kept', 'corrected', 'forgotten']), replayed: z.boolean(),
});

// Setup answers: what the app's setup conversation asks besides the steps above, kept as owner facts Waldo reads on every
// turn, on every surface. Each answer a request names is set, null clears it, and one left out stays as it is. A choice pairs
// with the owner's own words; an empty choice with no words clears it too. wearable is the watch the owner says they wear,
// never a paired device or its data. Not part of the run: these can be sent before it starts and after it finishes, as often
// as setup is run again. Refused agreements_required while the agreements are offered and not accepted.
// Onboarding revision 2 (`onboarding=2`) adds the rest of the conversation: matters (what the owner wants a hand with), spots
// (where each of those is hardest; an empty list is "hard to say"), protect (what is never to be moved or booked over), rope
// (how Waldo should bring up what it spots: a preference Waldo reads, never a grant), season (what stretch they are in) and low
// (what goes first when they run low). Only a build that declares revision 2 may send them, and only such a build finds them in
// held: a build that does not is refused them as invalid_request, exactly as before the revision.
// Onboarding revision 4 (`onboarding=4`) adds the owner's training: training as a matter, its four spots (fitting it in, keeping
// it up, recovering between sessions, not getting anywhere) and train (when they usually train, so Waldo can find their capacity
// windows and guard them). Not revision 3: shipped builds already declare 3 for the consent list's current_version and parse the
// answers result strictly, so a held.train at 3 would fail every one of them. Naming 4 turns on 3 with it. Gated as revision 2
// was: a build below revision 4 is refused the training matter, its spots and train as invalid_request, and does not find train
// in held.
// Onboarding revision 5 (`onboarding=5`) adds goal: what the owner is working toward, in their own words, and the calendar day
// it is by when there is one (a race, an event). Waldo keeps it as one of the owner's quests, so every turn, the Brief and the
// quests list read it from there; held.goal says whether that quest is open. null clears it (the quest is closed). A build below
// revision 5 is refused goal as invalid_request and does not find it in held. Naming 5 turns on 4 and 3 with it.
// Onboarding revision 6 (`onboarding=6`) adds meals: how the owner tracks what they eat, if they do, in their own words, kept as
// their own fact as they wrote it. A build below revision 6 is refused meals as invalid_request and does not find it in held.
export const APP_ONBOARDING_SETUP_ANSWERS_REVISION_V1 = 2;
export const APP_ONBOARDING_SETUP_TRAINING_REVISION_V1 = 4;
export const APP_ONBOARDING_SETUP_GOAL_REVISION_V1 = 5;
export const APP_ONBOARDING_SETUP_MEALS_REVISION_V1 = 6;
export const APP_SETUP_OWN_WORDS_MAX_V1 = 280;
export const appSetupDayShapeV1Schema = z.enum(['meetings', 'focus', 'fixed', 'varies']);
export const appSetupSlipV1Schema = z.enum(['replies', 'overlaps', 'promises', 'breaks', 'evenings']);
export const appSetupWearableV1Schema = z.enum(['samsung', 'apple', 'oura', 'whoop', 'garmin']);
export const appSetupMatterV1Schema = z.enum(['sleep', 'energy', 'stress', 'schedule', 'mail', 'promises', 'training']);
export const appSetupSpotV1Schema = z.enum([
  'sleep-onset', 'sleep-waking', 'sleep-hours',
  'energy-mornings', 'energy-lunch', 'energy-afternoon', 'energy-varies',
  'stress-much', 'stress-work', 'stress-people',
  'schedule-b2b', 'schedule-moving', 'schedule-think',
  'mail-replying', 'mail-chasing', 'mail-finding',
  'promises-work', 'promises-home', 'promises-people', 'promises-favours', 'promises-replies', 'promises-lookinto',
  'training-fitting', 'training-keeping', 'training-recovery', 'training-progress',
]);
// The matter and spots a build must declare revision 4 to send.
export const APP_SETUP_TRAINING_MATTER_V1 = 'training' satisfies z.infer<typeof appSetupMatterV1Schema>;
export const APP_SETUP_TRAINING_SPOTS_V1 = ['training-fitting', 'training-keeping', 'training-recovery', 'training-progress'] as const satisfies readonly z.infer<typeof appSetupSpotV1Schema>[];
export const appSetupProtectV1Schema = z.enum(['workouts', 'family', 'meals', 'mornings', 'focus']);
export const appSetupRopeV1Schema = z.enum(['tell', 'suggest', 'draft']);
export const appSetupSeasonV1Schema = z.enum(['busy', 'travel', 'none']);
export const appSetupLowV1Schema = z.enum(['focus', 'patience', 'sleep', 'push', 'cancel']);
export const appSetupTrainV1Schema = z.enum(['early', 'lunch', 'evening', 'weekend', 'gap']);
const ownWords = z.string().trim().max(APP_SETUP_OWN_WORDS_MAX_V1);
const pickedOnce = <Choice extends z.ZodEnum>(choice: Choice) =>
  z.array(choice).max(choice.options.length).refine(picked => new Set(picked).size === picked.length, 'a choice is picked once');
const picks = <Choice extends z.ZodEnum>(choice: Choice) => z.strictObject({ picked: pickedOnce(choice), own_words: ownWords });
const calendarDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(day => { const at = Date.parse(`${day}T00:00:00Z`); return Number.isFinite(at) && new Date(at).toISOString().startsWith(day); }, 'a real calendar day');
export const appSetupGoalV1Schema = z.strictObject({ own_words: ownWords.min(1), by: calendarDay.nullable() });
const SETUP_ANSWERS = ['name', 'day', 'slips', 'wearable', 'matters', 'spots', 'protect', 'rope', 'season', 'low', 'train', 'goal', 'meals'] as const;
export const appSetupAnswersRequestV1Schema = z.strictObject({
  request_id: requestId,
  name: z.string().trim().min(1).max(80).nullable().optional(),
  day: z.strictObject({ shape: appSetupDayShapeV1Schema.nullable(), own_words: ownWords }).nullable().optional(),
  slips: picks(appSetupSlipV1Schema).nullable().optional(),
  wearable: appSetupWearableV1Schema.nullable().optional(),
  matters: picks(appSetupMatterV1Schema).nullable().optional(),
  spots: pickedOnce(appSetupSpotV1Schema).nullable().optional(),
  protect: picks(appSetupProtectV1Schema).nullable().optional(),
  rope: appSetupRopeV1Schema.nullable().optional(),
  season: z.strictObject({ choice: appSetupSeasonV1Schema.nullable(), own_words: ownWords }).nullable().optional(),
  low: picks(appSetupLowV1Schema).nullable().optional(),
  train: picks(appSetupTrainV1Schema).nullable().optional(),
  goal: appSetupGoalV1Schema.nullable().optional(),
  meals: z.strictObject({ own_words: ownWords.min(1) }).nullable().optional(),
}).refine(request => SETUP_ANSWERS.some(answer => request[answer] !== undefined), 'name at least one answer');
// Whether a build reading `revision` may send this request: below revision 2 it names none of the later answers; below revision 4
// it names no training: not the matter, not its spots, not train.
export const APP_SETUP_ANSWERS_REVISION_TWO_V1 = ['matters', 'spots', 'protect', 'rope', 'season', 'low'] as const;
export const APP_SETUP_ANSWERS_TRAINING_V1 = ['train'] as const;
const namesTraining = (request: AppSetupAnswersRequestV1): boolean =>
  APP_SETUP_ANSWERS_TRAINING_V1.some(answer => request[answer] !== undefined)
  || (request.matters?.picked.includes(APP_SETUP_TRAINING_MATTER_V1) ?? false)
  || (request.spots?.some(spot => (APP_SETUP_TRAINING_SPOTS_V1 as readonly string[]).includes(spot)) ?? false);
export const appSetupAnswersFitRevision = (request: AppSetupAnswersRequestV1, revision: number): boolean =>
  (revision >= APP_ONBOARDING_SETUP_ANSWERS_REVISION_V1 || APP_SETUP_ANSWERS_REVISION_TWO_V1.every(answer => request[answer] === undefined))
  && (revision >= APP_ONBOARDING_SETUP_TRAINING_REVISION_V1 || !namesTraining(request))
  && (revision >= APP_ONBOARDING_SETUP_GOAL_REVISION_V1 || request.goal === undefined)
  && (revision >= APP_ONBOARDING_SETUP_MEALS_REVISION_V1 || request.meals === undefined);
// held says, for each answer, whether Waldo holds it as an owner fact now, read back after the write. The revision 2 answers
// are present exactly for a build that declares it, and train exactly for a build that declares revision 4, except in a replay
// of an answer recorded before them.
const revisionTwoHeld = { matters: z.boolean(), spots: z.boolean(), protect: z.boolean(), rope: z.boolean(), season: z.boolean(), low: z.boolean() };
const trainingHeld = { train: z.boolean() };
const goalHeld = { goal: z.boolean() };
const mealsHeld = { meals: z.boolean() };
export const appSetupAnswersResultV1Schema = z.strictObject({
  request_id: requestId,
  held: z.strictObject({
    name: z.boolean(), day: z.boolean(), slips: z.boolean(), wearable: z.boolean(),
    ...z.strictObject(revisionTwoHeld).partial().shape, ...z.strictObject(trainingHeld).partial().shape, ...z.strictObject(goalHeld).partial().shape,
    ...z.strictObject(mealsHeld).partial().shape,
  }),
  replayed: z.boolean(),
});
// A result as a build reading `revision` parses it: below revision 2, held names the first four answers only; below revision 4,
// it leaves train out; below revision 5, goal; below revision 6, meals.
export const appSetupAnswersResultAtRevision = (result: AppSetupAnswersResultV1, revision: number): AppSetupAnswersResultV1 => {
  if (revision < APP_ONBOARDING_SETUP_ANSWERS_REVISION_V1 && Object.keys(result.held).some(key => Object.hasOwn(revisionTwoHeld, key) || Object.hasOwn(trainingHeld, key) || Object.hasOwn(goalHeld, key) || Object.hasOwn(mealsHeld, key))) {
    const { name, day, slips, wearable } = result.held;
    return { ...result, held: { name, day, slips, wearable } };
  }
  const leftOut = [...(revision < APP_ONBOARDING_SETUP_TRAINING_REVISION_V1 ? ['train'] : []), ...(revision < APP_ONBOARDING_SETUP_GOAL_REVISION_V1 ? ['goal'] : []), ...(revision < APP_ONBOARDING_SETUP_MEALS_REVISION_V1 ? ['meals'] : [])]
    .filter(key => Object.hasOwn(result.held, key));
  if (!leftOut.length) return result;
  return { ...result, held: Object.fromEntries(Object.entries(result.held).filter(([key]) => !leftOut.includes(key))) as AppSetupAnswersResultV1['held'] };
};

// The summary before the last onboarding step: what Waldo learned from the owner's answers and whatever the first build holds so
// far, in a few sentences written to the owner, with a few open questions. A question the owner answers is kept as their own
// answer, and the first build reads it as one; one they leave is kept for Waldo to ask later, in normal use. A POST writes a new
// summary (a model call; refused unavailable when it fails, and refused once the day's few are spent); GET reads the latest.
// The summary is Waldo's read, never a measurement: it carries no number about the owner's body. These routes are new paths,
// so a build that does not call them is unchanged.
export const APP_ONBOARDING_SUMMARY_MAX_CHARS_V1 = 1200;
export const APP_ONBOARDING_QUESTIONS_MAX_V1 = 5;
export const APP_ONBOARDING_QUESTION_MAX_CHARS_V1 = 160;
export const APP_ONBOARDING_QUESTION_ANSWER_MAX_CHARS_V1 = 500;
export const appOnboardingQuestionIdV1Schema = z.string().regex(/^oq_[a-z0-9]{8,32}$/);
const onboardingQuestion = z.strictObject({ id: appOnboardingQuestionIdV1Schema, text: z.string().min(1).max(APP_ONBOARDING_QUESTION_MAX_CHARS_V1), state: z.enum(['open', 'answered', 'deferred']) });
const summaryReady = z.strictObject({
  state: z.literal('ready'), summary: z.string().min(1).max(APP_ONBOARDING_SUMMARY_MAX_CHARS_V1), written_at: z.int().nonnegative(),
  questions: z.array(onboardingQuestion).max(APP_ONBOARDING_QUESTIONS_MAX_V1),
});
export const appOnboardingSummaryV1Schema = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('none'), summary: z.null(), written_at: z.null(), questions: z.array(onboardingQuestion).max(0) }), summaryReady,
]);
export const appOnboardingSummaryRequestV1Schema = z.strictObject({ request_id: requestId });
export const appOnboardingSummaryResultV1Schema = z.strictObject({ request_id: requestId, summary: summaryReady, replayed: z.boolean() });
export const appOnboardingQuestionActionV1Schema = z.discriminatedUnion('action', [
  z.strictObject({ request_id: requestId, question_id: appOnboardingQuestionIdV1Schema, action: z.literal('answer'), text: z.string().trim().min(1).max(APP_ONBOARDING_QUESTION_ANSWER_MAX_CHARS_V1) }),
  z.strictObject({ request_id: requestId, question_id: appOnboardingQuestionIdV1Schema, action: z.literal('defer') }),
]);
export const appOnboardingQuestionResultV1Schema = z.strictObject({ request_id: requestId, question_id: appOnboardingQuestionIdV1Schema, outcome: z.enum(['answered', 'deferred']), replayed: z.boolean() });

// Onboarding revision 6 (`onboarding=6`): Waldo's follow-ups. The app asks the core set in its fixed order (goal first, then
// what they want help with, their work rhythm, their training, what breaks a day). After each answer Waldo thinks in the
// background, and a narrowing follow-up inside that item slots in when it is ready, as many as the model judges the item needs; nothing waits on it.
// GET follow-ups lists the ones still open, oldest first per item in core order. Each is one line in Waldo's voice that shows it
// understood the answer and asks the next thing; it is never pre-filled and never carries a number about the owner's body.
// basis says what it drew on beyond the owner's answers. It is answered or left for later on the summary's questions route by
// its id. way_out is true once the core set is answered: the way-out then turns every open question (follow-ups and the
// summary's) into an open loop Waldo raises in normal use, as finishing onboarding does; it answers not_started before that.
// These are new paths: a build that does not call them is unchanged.
export const APP_ONBOARDING_FOLLOW_UPS_REVISION_V1 = 6;
// A wire bound on the list, never a number the model is told: the model judges when it has enough for an item, and the setup
// spend budget is the backstop.
export const APP_ONBOARDING_FOLLOW_UPS_WIRE_MAX_PER_ITEM_V1 = 20;
export const appOnboardingCoreItemV1Schema = z.enum(['goal', 'help', 'rhythm', 'training', 'breaks']);
export const appOnboardingFollowUpBasisV1Schema = z.enum(['answers', 'mail', 'calendar', 'health']);
export const appOnboardingFollowUpV1Schema = z.strictObject({
  id: appOnboardingQuestionIdV1Schema, item: appOnboardingCoreItemV1Schema, text: z.string().min(1).max(APP_ONBOARDING_QUESTION_MAX_CHARS_V1),
  basis: appOnboardingFollowUpBasisV1Schema, written_at: z.int().nonnegative(),
});
export const appOnboardingFollowUpsV1Schema = z.strictObject({
  follow_ups: z.array(appOnboardingFollowUpV1Schema).max(appOnboardingCoreItemV1Schema.options.length * APP_ONBOARDING_FOLLOW_UPS_WIRE_MAX_PER_ITEM_V1),
  way_out: z.boolean(),
});
export const appOnboardingWayOutRequestV1Schema = z.strictObject({ request_id: requestId });
export const appOnboardingWayOutResultV1Schema = z.strictObject({ request_id: requestId, deferred: count, replayed: z.boolean() });

// Onboarding revision 7 (`onboarding=7`): the owner's memory or notes file. The app stages the file first on the chat upload
// route (kind file), then names its upload_id here while the upload waits. A .md or .txt file (or a text/plain or
// text/markdown upload) is kept in the owner's workspace as their own upload, up to a workspace file's size, and Waldo reads
// it page by page, never cut. source says what it is: the owner's own notes (the default), or the memory ChatGPT, Claude,
// Gemini or Grok exported. This is the one import path, at setup and in Settings alike. Text the owner pastes (a summary
// another assistant wrote, or notes typed in place) goes the same way: the app writes it as a .md file, stages it on the
// chat upload route with content-type text/markdown, and names it here with the source it came from. Errors: not_found (no such upload waiting for this owner), unsupported_type (not a text file), too_large (larger
// than a workspace file), workspace_full, agreements_required. This is a new path: a build that does not call it is unchanged.
export const APP_ONBOARDING_MEMORY_FILES_REVISION_V1 = 7;
// The chat upload id and the import sources, restated so this module imports only zod; a test holds them to their owners.
export const appOnboardingUploadIdV1Schema = z.string().regex(/^up_[A-Za-z0-9_-]{22}$/);
export const appOnboardingMemorySourceV1Schema = z.enum(['chatgpt', 'claude', 'notes', 'gemini', 'grok']);
export const appOnboardingMemoryFileRequestV1Schema = z.strictObject({ request_id: requestId, upload_id: appOnboardingUploadIdV1Schema, source: appOnboardingMemorySourceV1Schema.optional() });
export const appOnboardingMemoryFileResultV1Schema = z.strictObject({ request_id: requestId, file_id: z.string().min(1).max(100), revision: z.int().positive(), replayed: z.boolean() });

// Memory pasted in place (onboarding revision 8, `onboarding=8`): the text another assistant wrote about the owner, or notes
// they typed, sent as text rather than staged as a file. It goes the memory-file way: kept whole in the owner's workspace as
// their own upload, then a run is woken to read it. The answer says only that it was received, with an id that names the kept
// copy; what Waldo kept from it shows up later in What Waldo knows and the memory files. The paste is the owner's own import:
// it restricts nothing in the run that reads it, and what Waldo reads from it is Waldo's read, which the owner confirms or
// corrects. GET says whether this Waldo takes a paste; a Worker without the route answers 404, which a client reads as
// unavailable. Errors as for memory files: too_large (larger than a workspace file), workspace_full, agreements_required.
export const APP_MEMORY_IMPORT_REVISION_V1 = 8;
export const APP_MEMORY_IMPORT_PATH_V1 = '/app/v1/memory/import';
// A workspace file holds 10 MiB; the text is refused past it, never cut. The request bound leaves room for JSON escapes.
export const APP_MEMORY_IMPORT_TEXT_MAX_V1 = 10 * 1024 * 1024;
export const APP_MEMORY_IMPORT_MAX_REQUEST_BYTES_V1 = 24 * 1024 * 1024;
export const appMemoryImportStatusV1Schema = z.strictObject({ version: z.literal(1), available: z.boolean() });
export const appMemoryImportRequestV1Schema = z.strictObject({
  request_id: requestId, source: appOnboardingMemorySourceV1Schema.optional(), text: z.string().trim().min(1).max(APP_MEMORY_IMPORT_TEXT_MAX_V1),
});
// import_id: <file_id>:<revision> of the kept copy, stable for a replay of the same request.
export const appMemoryImportResultV1Schema = z.strictObject({ request_id: requestId, status: z.literal('received'), import_id: z.string().min(3).max(120), replayed: z.boolean() });
export type AppMemoryImportStatusV1 = z.infer<typeof appMemoryImportStatusV1Schema>;
export type AppMemoryImportRequestV1 = z.infer<typeof appMemoryImportRequestV1Schema>;
export type AppMemoryImportResultV1 = z.infer<typeof appMemoryImportResultV1Schema>;

// channel.linked marks the channel step done once the owner directory shows that provider linked, as health.connected does for health.
// A client acts on `error` only. stale_version: the grant named a copy that is no longer current. agreements_required: a step
// that needs the accepted agreements came first (the summary routes too). not_started: the run must be started first, or (the way-out) the core set is not answered yet. not_connected: health.connected
// found no live health consent, or channel.linked found the provider not linked. not_offered: this server cannot link that chat
// channel, or does not offer the look-up, or holds the agreements back. agreements_required also answers a look-up grant made before the privacy notice. completed: the run is finished and changes go through the controls, or an open question from the summary was already answered or left for later. not_found: also the summary routes where this server cannot write one (hide the step). unavailable: also a summary the model could not write now, or the day's few are spent (retry later, or skip the step). request_reused: a
// request_id came back with a different body. not_found: no such finding. step_up_required (403): a link code needs a sign-in
// from the last two hours.
export const appOnboardingErrorV1Schema = z.strictObject({
  error: z.enum(['invalid_request', 'stale_version', 'agreements_required', 'not_started', 'not_connected', 'not_offered', 'completed', 'request_reused', 'not_found', 'unavailable', 'step_up_required', 'unsupported_type', 'too_large', 'workspace_full']),
  message: z.string().max(1000).optional(),
});

export const appOnboardingRoutesV1 = [
  { method: 'GET', path: '/app/v1/onboarding', response: appOnboardingV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/onboarding/actions', request: appOnboardingActionV1Schema, response: appOnboardingResultV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_ONBOARDING_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: '/app/v1/onboarding/answers', request: appSetupAnswersRequestV1Schema, response: appSetupAnswersResultV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_SETUP_ANSWERS_MAX_REQUEST_BYTES_V1 },
  { method: 'GET', path: '/app/v1/onboarding/channels', response: appOnboardingChannelsV1Schema, authenticated: true, success_status: 200 },
  { method: 'GET', path: '/app/v1/onboarding/summary', response: appOnboardingSummaryV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/onboarding/summary', request: appOnboardingSummaryRequestV1Schema, response: appOnboardingSummaryResultV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_ONBOARDING_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: '/app/v1/onboarding/summary/questions', request: appOnboardingQuestionActionV1Schema, response: appOnboardingQuestionResultV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_ONBOARDING_MAX_REQUEST_BYTES_V1 },
  { method: 'GET', path: '/app/v1/onboarding/follow-ups', response: appOnboardingFollowUpsV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/onboarding/memory-files', request: appOnboardingMemoryFileRequestV1Schema, response: appOnboardingMemoryFileResultV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_ONBOARDING_MAX_REQUEST_BYTES_V1 },
  { method: 'GET', path: '/app/v1/memory/import', response: appMemoryImportStatusV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/memory/import', request: appMemoryImportRequestV1Schema, response: appMemoryImportResultV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_MEMORY_IMPORT_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: '/app/v1/onboarding/follow-ups/way-out', request: appOnboardingWayOutRequestV1Schema, response: appOnboardingWayOutResultV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_ONBOARDING_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: '/app/v1/onboarding/channel-link', request: appChannelLinkRequestV1Schema, response: appChannelLinkCodeV1Schema, authenticated: true, success_status: 200, max_request_bytes: APP_ONBOARDING_MAX_REQUEST_BYTES_V1 },
  { method: 'GET', path: '/app/v1/consents', response: appConsentListV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/consents', request: appConsentGrantV1Schema, response: appConsentChangeV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_ONBOARDING_MAX_REQUEST_BYTES_V1 },
  { method: 'POST', path: '/app/v1/consents/withdraw', request: appConsentWithdrawV1Schema, response: appConsentChangeV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_ONBOARDING_MAX_REQUEST_BYTES_V1 },
  { method: 'GET', path: '/app/v1/findings', query: appFindingListQueryV1Schema, response: appFindingListV1Schema, authenticated: true, success_status: 200 },
  { method: 'POST', path: '/app/v1/findings/actions', request: appFindingActionV1Schema, response: appFindingResultV1Schema, authenticated: true, success_status: 200, idempotency_field: 'request_id', max_request_bytes: APP_ONBOARDING_MAX_REQUEST_BYTES_V1 },
] as const;

export type AppConsentPurposeV1 = z.infer<typeof appConsentPurposeV1Schema>;
export type AppConsentStateV1 = z.infer<typeof appConsentStateV1Schema>;
export type AppConsentListV1 = z.infer<typeof appConsentListV1Schema>;
export type AppOnboardingV1 = z.infer<typeof appOnboardingV1Schema>;
export type AppOnboardingActionV1 = z.infer<typeof appOnboardingActionV1Schema>;
export type AppOnboardingStepV1 = z.infer<typeof appOnboardingStepV1Schema>;
export type AppProactiveSurfaceV1 = z.infer<typeof appProactiveSurfaceV1Schema>;
export type AppChatProviderV1 = z.infer<typeof appChatProviderV1Schema>;
export type AppChatLinkStateV1 = z.infer<typeof appChatLinkStateV1Schema>;
export type AppOnboardingChannelsV1 = z.infer<typeof appOnboardingChannelsV1Schema>;
export type AppChannelLinkCodeV1 = z.infer<typeof appChannelLinkCodeV1Schema>;
export type AppFindingV1 = z.infer<typeof appFindingV1Schema>;
export type AppFindingCategoryV1 = z.infer<typeof appFindingCategoryV1Schema>;
export type AppFindingActionV1 = z.infer<typeof appFindingActionV1Schema>;
export type AppSetupAnswersRequestV1 = z.infer<typeof appSetupAnswersRequestV1Schema>;
export type AppSetupAnswersResultV1 = z.infer<typeof appSetupAnswersResultV1Schema>;
export type AppSetupGoalV1 = z.infer<typeof appSetupGoalV1Schema>;
export type AppOnboardingSummaryV1 = z.infer<typeof appOnboardingSummaryV1Schema>;
export type AppOnboardingQuestionActionV1 = z.infer<typeof appOnboardingQuestionActionV1Schema>;
export type AppOnboardingCoreItemV1 = z.infer<typeof appOnboardingCoreItemV1Schema>;
export type AppOnboardingFollowUpV1 = z.infer<typeof appOnboardingFollowUpV1Schema>;
export type AppOnboardingFollowUpsV1 = z.infer<typeof appOnboardingFollowUpsV1Schema>;
