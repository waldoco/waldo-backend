import { appConsentPageV1Schema, type AppConsentStateV1 } from '../../../contracts/src/app/screens';
import { LOCATION_RETENTION_DAYS_V1, PHONE_CONTEXT_CONSENT_VERSION_V1, phoneContextConsentListV1Schema } from '../../../contracts/src/app/contacts-location';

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
    const storage = list.consents.find(row => row.source === source && row.purpose === 'storage_compute');
    const state = !storage || storage.status === 'not_granted' ? 'never_asked' : storage.status === 'granted' ? 'on' : 'off';
    const changed = storage?.withdrawn_at ?? storage?.granted_at ?? null;
    return { source, state, use: COPY[source].use, retention: COPY[source].retention, how_to_delete: HOW_TO_DELETE,
      changed_at: changed ? Date.parse(changed) : null, deletable: state === 'on', copy_version: PHONE_CONTEXT_CONSENT_VERSION_V1, epoch: storage?.epoch ?? 0 };
  });
  return appConsentPageV1Schema.parse({ sources });
};
