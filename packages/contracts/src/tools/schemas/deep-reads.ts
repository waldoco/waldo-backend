import { z } from 'zod';
import { appSyncTopicV1Schema } from '../../app/sync';
import { healthReadSignalSchema } from './reads';

// Deep reads over what already arrived: the inbox (every fact Waldo was told, in arrival order) and the owner's health
// baselines. Each pages rather than truncating.
export const whatsNewSinceArgsSchema = z.strictObject({
  cursor: z.int().min(0).default(0).describe('The seq to read after; 0 reads from the start. Pass the next value a page returned.'),
  kinds: z.array(z.enum(['mail', 'calendar', 'health_landed', 'device', 'app_open', 'contact', 'location', 'weather', 'onboarding', 'timer'])).min(1).max(10).optional(),
  limit: z.int().min(1).max(100).default(50),
});
export type WhatsNewSinceArgs = z.infer<typeof whatsNewSinceArgsSchema>;

export const personViewArgsSchema = z.strictObject({
  emails: z.array(z.email().max(320)).max(10).default([]),
  name: z.string().trim().min(3).max(200).optional(),
  max: z.int().min(1).max(50).default(20),
}).refine(args => args.emails.length > 0 || args.name !== undefined, { error: 'give at least one email or a name', path: ['emails'] });
export type PersonViewArgs = z.infer<typeof personViewArgsSchema>;

export const deviceDayArgsSchema = z.strictObject({ day: z.iso.date().describe('A local day in the owner\'s zone.') });
export type DeviceDayArgs = z.infer<typeof deviceDayArgsSchema>;

export const getHealthBaselinesArgsSchema = z.strictObject({ signals: z.array(healthReadSignalSchema).min(1).max(8) });
export type GetHealthBaselinesArgs = z.infer<typeof getHealthBaselinesArgsSchema>;

export const requestPhoneSyncArgsSchema = z.strictObject({
  topics: z.array(appSyncTopicV1Schema).min(1).max(5),
  reason: z.string().trim().min(1).max(200),
});
export type RequestPhoneSyncArgs = z.infer<typeof requestPhoneSyncArgsSchema>;
