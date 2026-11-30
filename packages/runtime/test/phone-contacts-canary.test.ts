import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchContactsArgs, ToolHandler } from '@waldo/contracts';
import { contactFactsForgetStore, PHONE_CONTACTS_DO_PATH, phoneContactsBook, phoneContactsRequest } from '../src/channels/phone-contacts';
import { inboxStore } from '../src/inbox/store';
import { handlePhoneContext } from '../src/ingress/phone-context-route';
import { withPhoneBook } from '../src/tools/live/contacts';
import type { ToolDispatcherContext } from '../src/tools/dispatcher';

// Third parties' details never reach a log line or an onboarding fact: every path the contacts take is driven with canary
// values, and every console write and every onboarding fact is searched for them. (The staging model-text capture is outside
// this boundary: see the revision 2 egress note in contracts/src/app/contacts-location.ts.)
const CANARIES = ['Zyxwv Canary', 'Qwerty Kinlabel', '+91 90000 77777', '9000077777', 'zyxwv-canary@example.test', 'Canary Orgname'];
const contact = { contact_ref: '777', display_name: 'Zyxwv Canary', label: 'Qwerty Kinlabel', phones: ['+91 90000 77777'], emails: ['zyxwv-canary@example.test'], organisation: 'Canary Orgname' };
const NOW = Date.parse('2026-11-30T10:00:00Z');

afterEach(() => { vi.restoreAllMocks(); });

describe('contacts canaries', () => {
  it('no canary reaches a log line or an onboarding fact on any contacts path', async () => {
    const written: string[] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { written.push(args.map(arg => typeof arg === 'string' ? arg : JSON.stringify(arg)).join(' ')); });
    await runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName('phone-contacts-canary')), async (_i, state) => {
      const sql = state.storage.sql;
      const inbox = inboxStore(sql, () => NOW);
      const book = phoneContactsBook(sql, { now: () => NOW, barred: () => false, inbox });
      const tx = <T>(work: () => T) => state.storage.transactionSync(work);
      const owner = (op: 'consents' | 'consent' | 'contacts', body: string | null) => phoneContactsRequest(new Request(`https://telegram-owner${PHONE_CONTACTS_DO_PATH}${op}`, body === null ? {} : { method: 'POST', body }), book, tx);
      const deps = { rpc: async () => ({ consents: [] }), doName: 'o1', ownerId: 'owner-1', limiter: { limit: async () => ({ success: true }) }, facts: async () => undefined, now: () => NOW, owner };
      for (const [purpose, request_id] of [['storage_compute', 'req-c0000001'], ['model_processing', 'req-c0000002']] as const)
        expect((await handlePhoneContext('consent', { request_id, source: 'contacts', purpose, action: 'grant', version: 1, expected_epoch: 0 }, deps)).status).toBe(200);
      const base = { device_id: 'device-canary-01', consent_epoch: 1, removed: [] };
      expect((await handlePhoneContext('contacts', { ...base, request_id: 'req-c0000003', mode: 'full', page: { snapshot_id: 'snap-canary01', index: 0, final: false }, upserts: [contact] }, deps)).status).toBe(200);
      expect((await handlePhoneContext('contacts', { ...base, request_id: 'req-c0000004', mode: 'full', page: { snapshot_id: 'snap-canary01', index: 1, final: true }, upserts: [] }, deps)).status).toBe(200);
      // Refusals take the same paths: a stale epoch, a body outside the contract, a replay with other content.
      await handlePhoneContext('contacts', { ...base, consent_epoch: 9, request_id: 'req-c0000005', mode: 'delta', upserts: [contact] }, deps);
      await handlePhoneContext('contacts', { ...base, request_id: 'req-c0000006', mode: 'delta', upserts: [{ ...contact, birthday: '1990-01-01' }] }, deps);
      await handlePhoneContext('contacts', { ...base, request_id: 'req-c0000004', mode: 'full', page: { snapshot_id: 'snap-canary01', index: 1, final: true }, upserts: [contact] }, deps);
      await handlePhoneContext('consents', null, deps);
      const google: ToolHandler<SearchContactsArgs, unknown, ToolDispatcherContext> = { name: 'search_contacts', description: 'google', schema: null as never, trigger_allowlist: [], autonomy_gated: false, requires_connector: true,
        handle: async () => ({ ok: false, code: 'auth_failed', error: 'Google is not connected.', source_taint: 'external' }) };
      const [search] = withPhoneBook([google], () => book);
      const found = await search!.handle({ query: 'Zyxwv', limit: 5 }, undefined as never);
      expect(JSON.stringify(found)).toContain('Zyxwv Canary');
      contactFactsForgetStore(sql).run(['Zyxwv Canary']);
      const onboarding = inbox.listSince(0, 200).facts.filter(fact => fact.body?.kind === 'onboarding');
      expect(onboarding.length).toBeGreaterThan(0);
      for (const canary of CANARIES) expect(JSON.stringify(onboarding), canary).not.toContain(canary);
    });
    const logs = written.join('\n');
    for (const canary of CANARIES) expect(logs, canary).not.toContain(canary);
  });
});
