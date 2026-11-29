import { appConsentPageV1Schema, type AppConsentStateV1 } from '../../../contracts/src/app/screens';
import { LOCATION_RETENTION_DAYS_V1, PHONE_CONTEXT_CONSENT_VERSION_V1, phoneContextConsentListV1Schema } from '../../../contracts/src/app/contacts-location';

// Health is core (owner ruling, 29 Nov): at onboarding Waldo reads the full history once to learn the owner's baseline, and raw
// history is kept with no cap while long-history consent stands. Declining never blocks: Waldo plans from the daily check-in and
// says what it cannot do, and never makes up a readiness score.
const HEALTH_COPY = { use: 'Waldo reads your health history once to learn your normal, then your new readings each day (sleep, recovery, heart rate, activity), to plan your day around how you actually are.',
  retention: 'Your readings are kept, with no time limit, while long-history sharing is on.',
  without: 'Without body data Waldo plans from your daily check-in instead. It cannot see your sleep or recovery, so it will not give you a readiness number.' } as const;

// The consent screen (ruling 22) for the sources the data lane serves: contacts and location, read from its consent list. A
// source is on when its storage consent is granted. Turning it off withdraws storage, which deletes what is held from it; the
// app sends that change to the data lane's own endpoint with this page's epoch. Screen time and long health history join here
// once their consent has a store.
const COPY = {
  contacts: { use: 'Waldo knows who the people in your mail, calendar and messages are, so it can tell you who someone is and keep your People map current.',
    retention: 'Kept while this is on.' },
  location: { use: 'Waldo knows where you are in coarse places (home, work, travelling), to plan around travel, light and time zones.',
    retention: `Kept for ${LOCATION_RETENTION_DAYS_V1} days, then deleted.` },
} as const;
const HOW_TO_DELETE = 'Turn this off: Waldo deletes everything it holds from this source.';

export const consentPage = (raw: unknown) => {
  const list = phoneContextConsentListV1Schema.parse(raw);
  const sources: AppConsentStateV1[] = (['contacts', 'location'] as const).map(source => {
    const row = (purpose: 'storage_compute' | 'model_processing') => list.consents.find(entry => entry.source === source && entry.purpose === purpose);
    const stateOf = (entry: ReturnType<typeof row>) => !entry || entry.status === 'not_granted' ? 'never_asked' as const : entry.status === 'granted' ? 'on' as const : 'off' as const;
    const storage = row('storage_compute'), model = row('model_processing'), state = stateOf(storage);
    const changed = storage?.withdrawn_at ?? storage?.granted_at ?? null;
    return { source, state, use: COPY[source].use, retention: COPY[source].retention, how_to_delete: HOW_TO_DELETE,
      changed_at: changed ? Date.parse(changed) : null, deletable: state === 'on', copy_version: PHONE_CONTEXT_CONSENT_VERSION_V1,
      phone_context: { storage_epoch: storage?.epoch ?? 0, model_use: stateOf(model), model_epoch: model?.epoch ?? 0 } };
  });
  const health = list.consents.find(entry => entry.source === 'health' && entry.purpose === 'model_processing');
  const healthState = !health || health.status === 'not_granted' ? 'never_asked' as const : health.status === 'granted' ? 'on' as const : 'off' as const;
  sources.push({ source: 'health', state: healthState, use: HEALTH_COPY.use, retention: HEALTH_COPY.retention,
    how_to_delete: 'Turning this off stops Waldo using your readings. To delete them, turn off long-history sharing; Waldo then deletes the history it holds.', without_it: HEALTH_COPY.without, changed_at: (() => { const at = health?.withdrawn_at ?? health?.granted_at; return at ? Date.parse(at) : null; })(),
    deletable: false, copy_version: PHONE_CONTEXT_CONSENT_VERSION_V1, phone_context: { storage_epoch: null, model_use: healthState, model_epoch: health?.epoch ?? 0 } });
  return appConsentPageV1Schema.parse({ sources });
};
