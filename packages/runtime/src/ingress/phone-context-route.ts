import type { InboxFactInput } from '@waldo/contracts';
import { contactsUploadV1Schema, locationUploadV1Schema, phoneContextConsentChangeV1Schema } from '../../../contracts/src/app/contacts-location';
import { md5Hex } from '../channels/md5';
import { phoneContactFacts } from '../inbox/people-seed';
import { rateLimited, type Limiter, type NewEndpoint } from './rate-limit';

// The app's contacts and location endpoints, after the app session is authenticated (the caller resolves the owner).
// Each request is rate-limited per owner, validated against the released contract, and stored through the router-signed
// phone_context RPCs. A stored contacts upload also becomes contact facts (People seeding); a location upload becomes a
// location fact per named place event. Coordinates never enter a fact.
type Rpc = (fn: string, message: string, args: Record<string, string>) => Promise<unknown>;
export type PhoneContextDeps = Readonly<{ rpc: Rpc; doName: string; ownerId: string; limiter: Limiter | undefined; facts(inputs: readonly InboxFactInput[]): Promise<void>; now(): number;
  // The owner object's copy of the health model-use consent, refreshed whenever the ledger answers about it.
  healthModelUse?(on: boolean): Promise<void> }>;
export const APP_PHONE_CONTEXT_PATH = '/app/v1/phone-context';
export type PhoneContextOp = 'consents' | 'consent' | 'contacts' | 'location';

const call = (deps: PhoneContextDeps, op: 'consent' | 'upload' | 'read', body: unknown) => {
  const payload = JSON.stringify(body);
  return deps.rpc(`phone_context_${op}`, `phone_context.${op}.${deps.doName}.${md5Hex(payload)}`, { p_do_name: deps.doName, p_payload: payload });
};
const ENDPOINT: Readonly<Record<PhoneContextOp, NewEndpoint>> = { consents: 'phone_context_consent', consent: 'phone_context_consent', contacts: 'contacts_upload', location: 'location_upload' };

export const HEALTH_MODEL_USE_KEY = 'consent_health_model_use_v1';
// Whether the ledger's answer says health model use is on or off: a consent list, or a change to the health row. null when
// the owner has never answered (no health row, or not granted yet), so whatever stands in for an unasked owner holds.
export const healthModelUseIn = (answer: unknown): boolean | null => {
  const value = answer as { consents?: unknown; source?: unknown; purpose?: unknown; status?: unknown } | null;
  if (Array.isArray(value?.consents)) {
    const row = (value.consents as { source?: unknown; purpose?: unknown; status?: unknown }[]).find(entry => entry?.source === 'health' && entry.purpose === 'model_processing');
    return row?.status === 'granted' ? true : row?.status === 'withdrawn' ? false : null;
  }
  return value?.source === 'health' && value.purpose === 'model_processing' ? value.status === 'granted' : null;
};

export const handlePhoneContext = async (op: PhoneContextOp, raw: unknown, deps: PhoneContextDeps): Promise<Response> => {
  const limited = await rateLimited(deps.limiter, ENDPOINT[op], deps.ownerId);
  if (limited) return limited;
  const refuse = () => Response.json({ status: 'refused', reason: 'invalid_request' }, { status: 400 });
  let answer: unknown;
  try {
    if (op === 'consents') {
      answer = await call(deps, 'consent', {});
    } else if (op === 'consent') {
      const body = phoneContextConsentChangeV1Schema.safeParse(raw);
      if (!body.success) return refuse();
      answer = await call(deps, 'consent', body.data);
    } else if (op === 'contacts') {
      const body = contactsUploadV1Schema.safeParse(raw);
      if (!body.success) return refuse();
      answer = await call(deps, 'upload', { ...body.data, source: 'contacts' });
      if ((answer as { status?: unknown } | null)?.status === 'stored' && (answer as { duplicate?: unknown }).duplicate !== true) await deps.facts(phoneContactFacts(body.data.upserts, body.data.removed, deps.now()));
    } else {
      const body = locationUploadV1Schema.safeParse(raw);
      if (!body.success) return refuse();
      answer = await call(deps, 'upload', { ...body.data, source: 'location' });
      if ((answer as { status?: unknown } | null)?.status === 'stored' && (answer as { duplicate?: unknown }).duplicate !== true) {
        await deps.facts(body.data.points.filter(point => point.change !== 'point' && point.place).map(point => ({
          dedupe_key: `location:${body.data.device_id}:${point.at}`, occurred_at: Date.parse(point.at),
          body: { kind: 'location', place: point.place!, change: point.change as 'arrived' | 'left' | 'travel_started' | 'travel_ended' },
        })));
      }
    }
    const health = op === 'consents' || op === 'consent' ? healthModelUseIn(answer) : null;
    // Best effort: the ledger has already committed, so a failed copy must not turn its answer into a 503 the app retries
    // into stale_epoch. The next consent read copies it again.
    if (health !== null && deps.healthModelUse) await deps.healthModelUse(health).catch(() => console.error(JSON.stringify({ event: 'health_model_use_copy_failed' })));
  } catch {
    return Response.json({ status: 'refused', reason: 'unavailable' }, { status: 503 });
  }
  const error = (answer as { error?: unknown } | null)?.error;
  if (error === 'not_linked') return Response.json({ status: 'refused', reason: 'not_linked' }, { status: 404 });
  if (typeof error === 'string') return Response.json({ status: 'refused', reason: error }, { status: 409 });
  return Response.json(answer, { status: (answer as { status?: unknown } | null)?.status === 'refused' ? 409 : 200 });
};
