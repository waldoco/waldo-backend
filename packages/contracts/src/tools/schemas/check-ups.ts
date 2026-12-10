import { z } from 'zod';

// Check-ups: about half an hour after each calendar event ends, Waldo works out how it went from what it can read (the watch,
// meeting notes, mail, the calendar) and tells the owner in a line, or asks them with answers to tap. These are the owner's
// own settings for them and the record each one leaves. Which events are worth a check-up, how to verify one and what to say
// is the model's call; the owner's settings only say whether and where it speaks.
export const CHECK_UP_CATEGORIES = ['meetings', 'activity', 'other'] as const;
export const checkUpCategorySchema = z.enum(CHECK_UP_CATEGORIES);
// Meetings start on like the rest: unasked means the owner has said nothing, allowed and declined are what they said.
export const CHECK_UP_MEETING_STATES = ['unasked', 'allowed', 'declined'] as const;
export const checkUpMeetingStateSchema = z.enum(CHECK_UP_MEETING_STATES);

export const checkUpSettingsSchema = z.strictObject({
  on: z.boolean(),
  meetings: checkUpMeetingStateSchema,
  activity: z.boolean(),
  other: z.boolean(),
});
export type CheckUpSettings = z.infer<typeof checkUpSettingsSchema>;
// On by default, like every owner setting, meetings included; the first look tells the owner and they can turn them off.
export const DEFAULT_CHECK_UP_SETTINGS: CheckUpSettings = { on: true, meetings: 'unasked', activity: true, other: true };

const eventId = z.string().min(1).max(256);
const title = z.string().trim().min(1).max(200);

// set_check_ups changes the owner's check-up settings, on their own chat turn only. A field left out stays as it is.
export const setCheckUpsArgsSchema = z.strictObject({
  on: z.boolean().optional().describe('Check-ups on or off as a whole. Sleep is read either way.'),
  meetings: z.enum(['allowed', 'declined']).optional().describe('allowed when the owner turns check-ups on their meetings (notes, transcripts, mail) back on; declined when they turn them off. They are on by default.'),
  activity: z.boolean().optional().describe('Check-ups on workouts, runs and other physical activity.'),
  other: z.boolean().optional().describe('Check-ups on every other kind of event.'),
  never: z.strictObject({
    event_id: eventId.describe('The event, as the check-up named it.'),
    title: title.describe('Its title, so the owner can find it in their settings.'),
    series: z.boolean().default(false).describe('true for every event of its recurring series.'),
  }).optional().describe('An event, or its whole series, the owner never wants a check-up on.'),
  check_again: eventId.optional().describe('An event id from the never list, to check up on it again.'),
}).refine(args => Object.values(args).some(value => value !== undefined), { error: 'Change at least one setting' });
export type SetCheckUpsArgs = z.infer<typeof setCheckUpsArgsSchema>;

export const checkUpNeverSchema = z.strictObject({ event_id: eventId, title, series: z.boolean() });
export type CheckUpNever = z.infer<typeof checkUpNeverSchema>;
export const setCheckUpsResultSchema = z.strictObject({ settings: checkUpSettingsSchema, never: z.array(checkUpNeverSchema) });
export type SetCheckUpsResult = z.infer<typeof setCheckUpsResultSchema>;

// What a check-up found. asked: the owner was asked and has not answered yet. The basis says how Waldo knows: a source showed
// it (verified), the owner said so (self_reported, which wins over any source), or nothing settled it (unknown).
export const CHECK_UP_OUTCOMES = ['happened', 'partly', 'missed', 'asked', 'unknown'] as const;
export const CHECK_UP_BASES = ['verified', 'self_reported', 'unknown'] as const;
export const CHECK_UP_SOURCES = ['watch', 'phone', 'granola', 'wispr', 'gmail', 'calendar', 'place', 'screen_time', 'owner', 'other'] as const;
export const CHECK_UP_SUMMARY_MAX_CHARS = 300;
export const recordCheckUpArgsSchema = z.strictObject({
  event_id: eventId.describe('The event, as the check-up named it; "sleep:YYYY-MM-DD" for a night.'),
  title: title.describe("The event's title, or \"Sleep\"."),
  category: z.enum([...CHECK_UP_CATEGORIES, 'sleep']).describe('Your read of what kind of event it was.'),
  outcome: z.enum(CHECK_UP_OUTCOMES),
  basis: z.enum(CHECK_UP_BASES),
  sources: z.array(z.enum(CHECK_UP_SOURCES)).max(CHECK_UP_SOURCES.length).default([]).describe('What you checked; the one that settled it first.'),
  summary: z.string().trim().min(1).max(CHECK_UP_SUMMARY_MAX_CHARS).describe('The short line the owner saw, or what you found.'),
});
export type RecordCheckUpArgs = z.infer<typeof recordCheckUpArgsSchema>;
export const recordCheckUpResultSchema = z.strictObject({ recorded: z.literal(true) });
export type RecordCheckUpResult = z.infer<typeof recordCheckUpResultSchema>;
