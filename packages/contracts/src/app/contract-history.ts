import { z } from 'zod';
import { APP_ACTIVITY_CONTRACT_REVISION } from './activity';
import { APP_APPROVALS_CONTRACT_REVISION } from './approvals';
import { APP_AUTONOMY_CONTRACT_REVISION } from './autonomy';
import { APP_CARDS_CONTRACT_REVISION } from './cards';
import { PHONE_CONTEXT_REVISION_V2 } from './contacts-location';
import { APP_AUTH_CONTRACT_REVISION, APP_CHAT_LONG_TEXT_REVISION } from './core';
import { HEALTH_CONTRACT_REVISION_V1 } from './health-ingest';
import { APP_CONTROLS_CONSTELLATION_SPAN_REVISION } from './controls';
import { APP_DEVICE_CONTRACT_REVISION } from './device-signals';
import { APP_DEVICE_CALENDAR_CONTRACT_REVISION } from './device-context';
import { APP_MEMORY_IMPORT_REVISION_V1 } from './onboarding';
import { APP_SCREENS_CONTRACT_REVISION } from './screens';
import { appContractHeaderV1Schema } from './core';
import type { AppContractStandingV1, AppSyncHandshakeV1 } from './sync';
import { APP_SYNC_CONTRACT_REVISION } from './sync';

// What this backend serves for each app contract (every name a route reads; a runtime test keeps this list whole), and what
// each revision added, taken from the revision notes beside each
// constant. A revision whose note was never written is null: the handshake says the shape is unknown rather than inventing it.
export const APP_SERVED_REVISIONS: Readonly<Record<string, number>> = {
  health: HEALTH_CONTRACT_REVISION_V1, chat: APP_CHAT_LONG_TEXT_REVISION, approvals: APP_APPROVALS_CONTRACT_REVISION,
  auth: APP_AUTH_CONTRACT_REVISION, autonomy: APP_AUTONOMY_CONTRACT_REVISION,
  controls: APP_CONTROLS_CONSTELLATION_SPAN_REVISION, onboarding: APP_MEMORY_IMPORT_REVISION_V1,
  activity: APP_ACTIVITY_CONTRACT_REVISION, cards: APP_CARDS_CONTRACT_REVISION, sync: APP_SYNC_CONTRACT_REVISION, screens: APP_SCREENS_CONTRACT_REVISION,
  device: APP_DEVICE_CONTRACT_REVISION, device_calendar: APP_DEVICE_CALENDAR_CONTRACT_REVISION,
  phone_context: PHONE_CONTEXT_REVISION_V2,
};

// Each summary is one line an app can show; null where no note was kept.
const changesSchema = z.record(z.string(), z.record(z.string().regex(/^[1-9][0-9]*$/), z.string().min(1).max(400).nullable()));
export const APP_CONTRACT_CHANGES: Readonly<Record<string, Readonly<Record<number, string | null>>>> = changesSchema.parse({
  health: {
    2: 'Health provider connections and their consent rows.',
    3: 'Per-sample rejection receipts for an ingest batch.',
    4: 'What a score leans on: the owner\'s baseline days and provisional pillars.',
    5: 'What a coach reads from a session, body composition and stand hours.',
    6: 'Heart-rate zones built on the highest heart rate observed in a workout.',
    7: 'Food entries from the phone\'s health store.',
    8: null, 9: null, 10: null, 11: null, 12: null,
    13: 'What each score is made of, and the owner\'s own usual for each reading.',
    14: 'The day\'s load as a score and today\'s hourly stress curve.',
    15: 'Hourly heart-rate bins split by workout cover, and a day load counting every observed minute.',
    16: 'The owner\'s own word in the app is a health source, app, with its own consent rows.',
    17: null, 18: null,
    19: 'The night\'s heart-rate variability from Waldo\'s own watch app, in the Health Connect batch.',
    20: null,
    21: 'The watch app\'s all-day heart rate, steps, blood oxygen and resting heart rate, in the same batch.',
    22: 'More kinds from the phone\'s health store: hourly totals and means, single readings, blood pressure, alerts, ECG result, State of Mind and a coarse workout route.',
    23: 'The night the watch app saw asleep: its time asleep and midpoint, in the same batch.',
    24: 'Every kind WHOOP\'s API gives: its own recovery, day strain, sleep need, performance and consistency, naps, skin temperature, stage totals and workout strain; WHOOP\'s consent copy 6; a connection says which kinds it lacks.',
    25: 'WHOOP\'s consent copy 7, copy 6 asked as one yes: POST /health/consents/both grants storage and AI use together.',
  },
  approvals: {
    2: 'A calendar change shows its guests, place, calendar, account and time zone.',
    3: 'A send carries its exact draft.',
    4: 'A card the health trigger raised carries its reason.',
    5: 'A send as Waldo, from the owner\'s Waldo address, with its sender.',
    6: 'A card Waldo withdrew says why, and which card replaced it.',
    7: 'A card that asks the owner to create a standing grant.',
    8: 'A card carries the steps behind it.',
    9: 'A day plan added in one tap.',
    10: 'An approved send waits a few seconds before it goes: its state is sending, and undo stops it until undo_until.',
  },
  device: {
    1: 'The phone\'s locale beside its time zone, charging and unplugged, app opens, and the next alarm and bedtime the owner set.',
    2: 'The owner unlocking the phone, with how long it sat locked when the phone knows: POST /app/v1/device/unlock.',
  },
  chat: {
    2: 'A running message carries its draft so far.',
    3: 'A running message carries what kind of work its tools are on.',
    4: 'A reply carries a file part for each file its turn produced (an exported PDF), opened at GET /app/v1/files/<file_ref>.', 5: null,
    6: 'A rated reply carries its rating.',
    7: 'A reply carries the notes Waldo had in front of it (memory_used).',
    8: 'A reply Waldo drew a chart in carries it as a chart_series part.',
    9: 'A thread carries the cards its background tasks wait on.',
    10: 'A free-window offer carries a free_window part.',
    11: 'A chart of the owner\'s own readings is a chart_series part, drawn from live points.',
    12: 'The owner\'s message may be up to 65,536 characters, with or without an attachment.',
  },
  sync: {
    2: 'The phone may be asked to send its health (health_ingest), calendar (phone_calendar) and contacts; an upload made in answer echoes the sync seq in x-waldo-sync-seq.',
  },
  device_calendar: {
    2: 'A phone calendar event may carry who is invited and their answers, the organizer, the notes, the meeting link, the owner\'s answer and its repeat rule, kept only under consent copy 2; a snapshot may say how many events the phone could not send.',
  },
  phone_context: {
    2: 'A contact carries the owner\'s own label for the person, and a full book can be sent in pages that land together.',
  },
  onboarding: {
    2: 'The rest of the setup conversation: what the owner wants a hand with, their spots, what to protect, how far Waldo goes, their season and what goes first when they run low.',
    3: 'Each listed consent carries the copy version the server requires now.',
    4: 'The owner\'s training: training as a matter, its spots, and when they train.',
    5: 'The goal: what the owner is working toward, in their own words, and by when.',
    6: 'Waldo\'s follow-ups inside each core item, and a way out that leaves the rest for later. Send each answer as it is given, one per request; the day questions are folded into work rhythm (day is its answer). Adds the meals answer.',
    7: 'The owner\'s memory or notes file, the one import path in setup and Settings: stage it on the chat upload route, then name its upload here with its source (notes, ChatGPT, Claude, Gemini or Grok); pasted text goes as a .md upload. Waldo keeps it as their own file and reads it page by page.',
    8: 'Memory pasted in place: POST /app/v1/memory/import with the text and its source answers received with an import id; what Waldo kept shows up later in What Waldo knows.',
  },
});

const standing = (contract: string, app: number, server: number | undefined): AppContractStandingV1 => {
  if (server === undefined) return { contract, app, server: app, state: 'unknown_to_server', changes: [] };
  if (app >= server) return { contract, app, server, state: app === server ? 'current' : 'ahead', changes: [] };
  const known = APP_CONTRACT_CHANGES[contract] ?? {};
  const changes = Array.from({ length: server - app }, (_, i) => app + 1 + i).map(revision => ({ revision, summary: known[revision] ?? null }));
  return { contract, app, server, state: 'behind', changes };
};

// The handshake for an app's x-waldo-app-contract header: every contract either side names. A contract the app leaves out
// reads revision 1, as every route already reads it.
export const appSyncHandshake = (header: string | null | undefined, now: number): AppSyncHandshakeV1 => {
  const parsed = appContractHeaderV1Schema.safeParse(header);
  const declared: Record<string, number> = parsed.success ? parsed.data : {};
  const names = [...new Set([...Object.keys(APP_SERVED_REVISIONS), ...Object.keys(declared)])].sort();
  const contracts = names.map(name => standing(name, declared[name] ?? 1, APP_SERVED_REVISIONS[name]));
  return { server_time: now, contracts, update_recommended: contracts.some(c => c.state === 'behind' && (c.contract === 'health' || c.contract === 'chat')) };
};
