import type { InboxFactInput } from '@waldo/contracts';
import { contactsUploadV2Schema, locationUploadV1Schema, phoneContextConsentChangeV1Schema, phoneContextConsentListV1Schema } from '../../../contracts/src/app/contacts-location';
import { md5Hex } from '../channels/md5';
import { rateLimited, type Limiter, type NewEndpoint } from './rate-limit';

// The app's contacts and location endpoints, after the app session is authenticated (the caller resolves the owner).
// Each request is rate-limited per owner and validated against the released contract.
// - Contacts (their consent and uploads) are the owner object's (channels/phone-contacts.ts): forwarded there as sent.
// - Location is stored through the router-signed phone_context RPCs, and a named place event becomes a location fact.
//   Coordinates never enter a fact.
// - The consent list joins both: contacts from the owner object, location from the ledger.
// The ledger's contacts rows and its phone_contacts table are retired: nothing here reads or writes them (dropped in the
// clean week, with the owner's go).
type Rpc = (fn: string, message: string, args: Record<string, string>) => Promise<unknown>;
export type PhoneContextDeps = Readonly<{ rpc: Rpc; doName: string; ownerId: string; limiter: Limiter | undefined; facts(inputs: readonly InboxFactInput[]): Promise<void>; now(): number;
  // The owner object's answer to a contacts request (GET consents, POST consent or contacts), body as sent.
  owner(op: 'consents' | 'consent' | 'contacts', body: string | null): Promise<Response> }>;
export const APP_PHONE_CONTEXT_PATH = '/app/v1/phone-context';
export type PhoneContextOp = 'consents' | 'consent' | 'contacts' | 'location';

const call = (deps: PhoneContextDeps, op: 'consent' | 'upload' | 'read', body: unknown) => {
  const payload = JSON.stringify(body);
  return deps.rpc(`phone_context_${op}`, `phone_context.${op}.${deps.doName}.${md5Hex(payload)}`, { p_do_name: deps.doName, p_payload: payload });
};
const ENDPOINT: Readonly<Record<PhoneContextOp, NewEndpoint>> = { consents: 'phone_context_consent', consent: 'phone_context_consent', contacts: 'contacts_upload', location: 'location_upload' };

export const handlePhoneContext = async (op: PhoneContextOp, raw: unknown, deps: PhoneContextDeps): Promise<Response> => {
  const limited = await rateLimited(deps.limiter, ENDPOINT[op], deps.ownerId);
  if (limited) return limited;
  const refuse = () => Response.json({ status: 'refused', reason: 'invalid_request' }, { status: 400 });
  let answer: unknown;
  try {
    if (op === 'consents') {
      const [ledger, contacts] = await Promise.all([call(deps, 'consent', {}), deps.owner('consents', null)]);
      if (!contacts.ok) return Response.json({ status: 'refused', reason: 'unavailable' }, { status: 503 });
      const own = phoneContextConsentListV1Schema.parse(await contacts.json());
      const location = ((ledger as { consents?: readonly { source?: unknown }[] } | null)?.consents ?? []).filter(consent => consent.source === 'location');
      answer = { consents: [...own.consents, ...location] };
    } else if (op === 'consent') {
      const body = phoneContextConsentChangeV1Schema.safeParse(raw);
      if (!body.success) return refuse();
      if (body.data.source === 'contacts') return await deps.owner('consent', JSON.stringify(body.data));
      answer = await call(deps, 'consent', body.data);
    } else if (op === 'contacts') {
      if (!contactsUploadV2Schema.safeParse(raw).success) return refuse();
      return await deps.owner('contacts', JSON.stringify(raw));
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
  } catch {
    return Response.json({ status: 'refused', reason: 'unavailable' }, { status: 503 });
  }
  const error = (answer as { error?: unknown } | null)?.error;
  if (error === 'not_linked') return Response.json({ status: 'refused', reason: 'not_linked' }, { status: 404 });
  if (typeof error === 'string') return Response.json({ status: 'refused', reason: error }, { status: 409 });
  return Response.json(answer, { status: (answer as { status?: unknown } | null)?.status === 'refused' ? 409 : 200 });
};
