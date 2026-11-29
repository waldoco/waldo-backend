import { appConsentPageV1Schema, type AppConsentStateV1 } from '../../../contracts/src/app/screens';
import { LOCATION_RETENTION_DAYS_V1, PHONE_CONTEXT_CONSENT_VERSION_V1, phoneContextConsentListV1Schema } from '../../../contracts/src/app/contacts-location';

const HEALTH_COPY = { use: 'Waldo reads your health data (sleep, recovery, heart rate, activity) to plan your day around how you are.',
  retention: 'Readings stay in your health store; turning this off stops Waldo using them and deletes nothing.' } as const;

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

// health: the health plane's model-use row for the owner (health_consent_list), which is the only record of it; the caller
// reads it there. Absent, the row shows never asked.
export type HealthModelRow = Readonly<{ status: 'granted' | 'withdrawn' | 'not_granted'; epoch: number; granted_at: string | null; withdrawn_at: string | null }>;
export const consentPage = (raw: unknown, health?: HealthModelRow) => {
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
  const healthState = !health || health.status === 'not_granted' ? 'never_asked' as const : health.status === 'granted' ? 'on' as const : 'off' as const;
  sources.push({ source: 'health', state: healthState, use: HEALTH_COPY.use, retention: HEALTH_COPY.retention,
    how_to_delete: 'Turning this off stops model use; it deletes nothing.', changed_at: (() => { const at = health?.withdrawn_at ?? health?.granted_at; return at ? Date.parse(at) : null; })(),
    deletable: false, copy_version: PHONE_CONTEXT_CONSENT_VERSION_V1, phone_context: { storage_epoch: null, model_use: healthState, model_epoch: health?.epoch ?? 0 } });
  return appConsentPageV1Schema.parse({ sources });
};
