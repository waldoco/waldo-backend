import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { APP_FINDING_UNCONFIRMED_DAYS_V1, appChannelLinkCodeV1Schema, appConsentChangeV1Schema, appConsentListV1Schema, appFindingListV1Schema, appOnboardingChannelsV1Schema, appOnboardingResultV1Schema, appOnboardingV1Schema, appProactiveSurfaceV1Schema, appSetupAnswersResultV1Schema, appSetupSpotV1Schema } from '../../contracts/src/app/onboarding';
import { PROACTIVE_SURFACES } from '../src/channels/proactive-surface';
import type { ChatChannels } from '../src/channels/chat-channel-links';
import { appOnboardingRequest, ownerOnboardingHost, type OwnerOnboardingDeps } from '../src/channels/app-onboarding';
import { APP_CONTRACT_HEADER } from '../../contracts/src/app/core';
import { claimStore, turnMemoryPrompt } from '../src/memory/claims';
import { ownerProfilePrompt } from '../src/memory/owner-profile';
import { numericHealthIn } from '../src/scribe/sanitiser';
import { consentLedger, CURRENT_CONSENT_VERSION } from '../src/onboarding/consent-ledger';
import { findingStore } from '../src/onboarding/findings';
import { recordSignupName } from '../src/onboarding/first-run';
import { episodeIndex } from '../src/channels/episodes';
import { ONBOARDING_SUMMARY_BUDGET_MS, onboardingSummary } from '../src/onboarding/summary';
import { SETUP_DONE_AT_KEY } from '../src/onboarding/report-gate';
import type { TaskResult } from '@waldo/contracts';
import { loopBook } from '../src/channels/loops';
import { SETUP_FOLLOW_UP_PROPOSAL, setupFollowUps } from '../src/onboarding/follow-ups';
import { jobBook } from '../src/tasks/jobs';
import { SETUP_FOLLOW_UPS_ORIGIN } from '../src/tasks/profiles';
import { readAppUpload, stageAppUpload } from '../src/channels/app-uploads';
import type { KeepFile, KeptUpload } from '../src/channels/upload-keeper';
import type { InboxFactInput } from '@waldo/contracts';


let sequence = 0;
type Calls = { acts: unknown[]; admitted: string[]; rpc: number; hidden: (readonly string[])[] };
type Fakes = Partial<Pick<OwnerOnboardingDeps, 'rpc' | 'act' | 'admit' | 'chat' | 'assertCurrent' | 'hideText' | 'stopLookup' | 'lookupOffered' | 'agreementsOffered' | 'now' | 'signedInRecently' | 'summarise' | 'loops' | 'healthMemory' | 'setupDone' | 'goal' | 'followUps' | 'keepUpload' | 'appendFacts'>>;
const NO_CHAT: ChatChannels = { offered: async () => false, linked: async () => 'unknown', issue: async () => null };
const owner = <T>(fn: (o: { storage: DurableObjectStorage; calls: Calls; send(path: string, body?: unknown, method?: string, contract?: string): Promise<Response>; act(body: Record<string, unknown>): Promise<Response> }) => Promise<T>, fakes: Fakes = {}) =>
  runInDurableObject(env.TEST_STORAGE_DO.get(env.TEST_STORAGE_DO.idFromName(`app-onboarding-${sequence++}`)), async (_instance, state) => {
    const calls: Calls = { acts: [], admitted: [], rpc: 0, hidden: [] };
    let clock = 1_000;
    const deps: OwnerOnboardingDeps = {
      storage: state.storage, doName: 'owner-name', now: fakes.now ?? (() => clock++), assertCurrent: fakes.assertCurrent ?? (async () => {}), chat: fakes.chat ?? NO_CHAT,
      signedInRecently: fakes.signedInRecently ?? (async () => true),
      lookupOffered: fakes.lookupOffered ?? true, agreementsOffered: fakes.agreementsOffered ?? true, hideText: fakes.hideText ?? (async texts => { calls.hidden.push(texts); }), stopLookup: fakes.stopLookup ?? (() => {}),
      rpc: fakes.rpc ?? (async () => { calls.rpc += 1; return { consents: [] }; }),
      act: fakes.act ?? (async action => { calls.acts.push(action); if (action.action === 'timezone.set') state.storage.kv.put('timezone_confirmed', true); return true; }),
      admit: fakes.admit ?? (async client => { calls.admitted.push(client); return true; }),
      ...(fakes.summarise ? { summarise: fakes.summarise } : {}), ...(fakes.loops ? { loops: fakes.loops } : {}), ...(fakes.healthMemory ? { healthMemory: fakes.healthMemory } : {}), ...(fakes.setupDone ? { setupDone: fakes.setupDone } : {}),
      ...(fakes.goal ? { goal: fakes.goal } : {}), ...(fakes.followUps ? { followUps: fakes.followUps } : {}),
      ...(fakes.keepUpload ? { keepUpload: fakes.keepUpload } : {}), ...(fakes.appendFacts ? { appendFacts: fakes.appendFacts } : {}),
    };
    const send = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', contract?: string) =>
      appOnboardingRequest(new Request(`https://telegram-owner${path}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(contract ? { [APP_CONTRACT_HEADER]: contract } : {}) },
        ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }), ownerOnboardingHost(deps));
    let request = 0;
    const act = (body: Record<string, unknown>) => send('/app/v1/onboarding/actions', { request_id: `onboarding-${request++}`, ...body });
    return fn({ storage: state.storage, calls, send, act });
  });
const run = async (response: Response) => appOnboardingResultV1Schema.parse(await response.json()).onboarding;
const agree = { action: 'agreements.accept', terms_version: 1, notice_version: 1, age_attested_18_plus: true, owner_lookup: true };

describe('first run', () => {
  it('starts once: a second start, from any device, returns the same run', () => owner(async ({ send, act }) => {
    expect(appOnboardingV1Schema.parse(await (await send('/app/v1/onboarding')).json())).toMatchObject({ state: 'not_started', run_id: null });
    const [a, b] = await Promise.all([act({ action: 'start' }), act({ action: 'start' })]);
    const first = await run(a!), second = await run(b!);
    expect(first.state).toBe('in_progress');
    expect(second.run_id).toBe(first.run_id);
    expect((await run(await act({ action: 'start' }))).started_at).toBe(first.started_at);
  }));
  it('asks nothing before the agreements, and refuses a copy that is no longer current', () => owner(async ({ send, act }) => {
    expect((await act({ action: 'name.set', name: 'Sam' })).status).toBe(409);
    await act({ action: 'start' });
    const early = await act({ action: 'name.set', name: 'Sam' });
    expect([early.status, await early.json()]).toEqual([409, { error: 'agreements_required' }]);
    expect(await (await act({ ...agree, notice_version: 2 })).json()).toEqual({ error: 'stale_version' });
    expect((await run(await act(agree))).steps.agreements).toBe('done');
    expect(await (await send('/app/v1/consents')).json()).toMatchObject({ age_attested_18_plus: true, consents: [
      { purpose: 'terms', status: 'granted', version: 1 }, { purpose: 'privacy_notice', status: 'granted', version: 1 }, { purpose: 'owner_lookup', status: 'granted', version: 1 }] });
  }));
  it('lists the copy version each agreement is at now, only to a build that reads onboarding revision 3', () => owner(async ({ send, act }) => {
    await act({ action: 'start' }); await act(agree);
    const keys = ['active', 'granted_at', 'purpose', 'status', 'version', 'withdrawn_at'];
    for (const contract of [undefined, 'onboarding=2', 'approvals=3']) {
      const list = appConsentListV1Schema.parse(await (await send('/app/v1/consents', undefined, 'GET', contract)).json());
      for (const consent of list.consents) expect(Object.keys(consent).sort(), contract).toEqual(keys);
    }
    const current = appConsentListV1Schema.parse(await (await send('/app/v1/consents', undefined, 'GET', 'onboarding=3')).json());
    expect(current.consents.map(consent => [consent.purpose, consent.current_version])).toEqual(Object.entries(CURRENT_CONSENT_VERSION));
  }));
  it('names the copy that would be required while the agreements are held back', () => owner(async ({ send }) => {
    const list = appConsentListV1Schema.parse(await (await send('/app/v1/consents', undefined, 'GET', 'onboarding=3')).json());
    expect(list.agreements_offered).toBe(false);
    expect(list.consents.map(consent => consent.current_version)).toEqual(Object.values(CURRENT_CONSENT_VERSION));
  }, { agreementsOffered: false }));
  it('keeps the three answers as owner memory, never as a fourth question', () => owner(async ({ storage, act }) => {
    await act({ action: 'start' }); await act(agree);
    await act({ action: 'name.set', name: 'Sam' });
    const named = await run(await act({ action: 'name.set', name: 'Sammy' }));
    expect(named.steps.name).toBe('done');
    await act({ action: 'priority.set', text: 'Ship the board deck' });
    const claims = claimStore(storage.sql, work => storage.transactionSync(work)).claims();
    expect(claims.map(claim => [claim.text, claim.origin, claim.source, claim.verification_status])).toEqual(expect.arrayContaining([
      ['Wants to be called Sammy', 'owner', 'stated', 'owner-grounded'], [expect.stringContaining('Ship the board deck'), 'owner', 'stated', 'owner-grounded']]));
    expect(claims.filter(claim => claim.text.startsWith('Wants to be called'))).toHaveLength(1);
    expect(claims.find(claim => claim.text === 'Wants to be called Sammy')?.pinned).toBe('profile');
    expect((await act({ action: 'mood.set', value: 'tired' })).status).toBe(400);
  }));
  it('reads the name step as done when sign-up recorded the name, keeps the first answer, and lets name.set correct it', () => owner(async ({ storage, act, send }) => {
    const claims = claimStore(storage.sql, work => storage.transactionSync(work));
    expect(recordSignupName(claims, 'Asha Menon', 1)).toBe(true);
    expect(recordSignupName(claims, 'Someone Else', 2)).toBe(false);
    expect(claims.claims().filter(claim => claim.text.startsWith('Wants to be called')).map(claim => [claim.text, claim.origin, claim.source, claim.pinned]))
      .toEqual([['Wants to be called Asha Menon', 'owner', 'stated', 'profile']]);
    await act({ action: 'start' }); await act(agree);
    expect(appOnboardingV1Schema.parse(await (await send('/app/v1/onboarding')).json()).steps.name).toBe('done');
    await act({ action: 'name.set', name: 'Asha' });
    expect(claims.claims().filter(claim => claim.text.startsWith('Wants to be called')).map(claim => claim.text)).toEqual(['Wants to be called Asha']);
    expect((await run(await act({ action: 'complete' }))).steps.name).toBe('done');
  }));
  it('asks the name when sign-up recorded none, and a finished run without it reads skipped', () => owner(async ({ act }) => {
    await act({ action: 'start' }); await act(agree);
    expect((await run(await act({ action: 'brief_time.set', time: '07:30', timezone: 'Asia/Kolkata' }))).steps.name).toBe('pending');
    expect((await run(await act({ action: 'complete' }))).steps.name).toBe('skipped');
  }));
  it('skips health honestly: nothing is recorded about the body and the health plane is not asked', () => owner(async ({ storage, calls, act }) => {
    await act({ action: 'start' }); await act(agree);
    const skipped = await run(await act({ action: 'skip', step: 'health' }));
    expect(skipped.steps.health).toBe('skipped');
    expect(calls.rpc).toBe(0);
    expect(claimStore(storage.sql).claims()).toHaveLength(0);
    // The app's word is not a connection: with no live health consent the step stays skipped.
    const claimed = await act({ action: 'health.connected' });
    expect([claimed.status, await claimed.json()]).toEqual([409, { error: 'not_connected' }]);
    expect(calls.rpc).toBe(1);
  }));
  it('marks health connected only from the health plane, and says so when it cannot read it', () => owner(async ({ act }) => {
    await act({ action: 'start' }); await act(agree);
    expect((await run(await act({ action: 'health.connected' }))).steps.health).toBe('done');
  }, { rpc: async () => ({ consents: [{ consent_class: 'health_processing', source: 'apple', purpose: 'storage_compute', version: 2, status: 'granted', epoch: 1, granted_at: '2026-10-21T00:00:00Z', withdrawn_at: null, deletion_state: 'not_required' }] }) }));
  it('answers unavailable when the health plane cannot be read', () => owner(async ({ act }) => {
    await act({ action: 'start' }); await act(agree);
    expect((await act({ action: 'health.connected' })).status).toBe(503);
  }, { rpc: async () => { throw new Error('directory down'); } }));
  it('sets the Brief time, the zone and quiet hours that end with the Brief', () => owner(async ({ calls, act }) => {
    await act({ action: 'start' }); await act(agree);
    const set = await run(await act({ action: 'brief_time.set', time: '07:30', timezone: 'Asia/Kolkata' }));
    expect(set.brief).toEqual({ time: '07:30', timezone_confirmed: true });
    expect(calls.acts).toEqual([
      { action: 'timezone.set', id: '', value: 'Asia/Kolkata' }, { action: 'card.pin', id: 'card:brief', value: '07:30' },
      { action: 'proactivity.set', id: '', value: '22:00|07:30|high' }]);
  }));
  it('seeds the console proactive-surface setting from the channel step, and leaves the app default when skipped', () => owner(async ({ storage, act }) => {
    await act({ action: 'start' }); await act(agree);
    expect((await run(await act({ action: 'start' }))).channel).toEqual({ surface: 'app' });
    const chosen = await run(await act({ action: 'channel.set', surface: 'both' }));
    expect(chosen).toMatchObject({ steps: { channel: 'done' }, channel: { surface: 'both' } });
    // The same key the console writes, so the console shows it and delivery follows it.
    expect(storage.kv.get('proactive_surface_v1')).toBe('both');
    expect((await act({ action: 'channel.set', surface: 'telegram' })).status).toBe(400);
    expect(storage.kv.get('proactive_surface_v1')).toBe('both');
  }));
  it('keeps the app as the proactive surface when the channel step is skipped', () => owner(async ({ storage, act }) => {
    await act({ action: 'start' }); await act(agree);
    expect(await run(await act({ action: 'skip', step: 'channel' }))).toMatchObject({ steps: { channel: 'skipped' }, channel: { surface: 'app' } });
    expect(storage.kv.get('proactive_surface_v1')).toBeUndefined();
  }));
  it('refuses the channel step before the agreements', () => owner(async ({ storage, act }) => {
    await act({ action: 'start' });
    expect(await (await act({ action: 'channel.set', surface: 'whatsapp' })).json()).toEqual({ error: 'agreements_required' });
    expect(storage.kv.get('proactive_surface_v1')).toBeUndefined();
  }));
  it('runs one first look per run, however often it is asked', () => owner(async ({ calls, act }) => {
    await act({ action: 'start' }); await act(agree);
    const first = await run(await act({ action: 'first_look.request' }));
    const again = await run(await act({ action: 'first_look.request' }));
    expect(first.steps.first_look).toBe('done');
    expect(again.first_look.message_id).toBe(first.first_look.message_id);
    expect(new Set(calls.admitted)).toEqual(new Set([first.first_look.message_id]));
  }));
  it('finishes once: what was left unanswered is skipped, and a restart finds the finished run', () => owner(async ({ send, act }) => {
    await act({ action: 'start' }); await act(agree); await act({ action: 'name.set', name: 'Sam' });
    const done = await run(await act({ action: 'complete' }));
    expect(done).toMatchObject({ state: 'completed', steps: { agreements: 'done', name: 'done', google: 'skipped', health: 'skipped', brief_time: 'skipped', priority: 'skipped', channel: 'skipped', first_look: 'pending' }, channel: { surface: 'app' } });
    expect(await (await act({ action: 'name.set', name: 'Other' })).json()).toEqual({ error: 'completed' });
    expect((await run(await act({ action: 'start' }))).state).toBe('completed');
    expect(appOnboardingV1Schema.parse(await (await send('/app/v1/onboarding')).json()).run_id).toBe(done.run_id);
  }));
  it('tells the host on start, the login that wakes Waldo, and again on each answer and on complete', async () => {
    let calls = 0;
    await owner(async ({ send, act }) => {
      await act({ action: 'start' });
      expect(calls).toBe(1);
      await act(agree);
      await send('/app/v1/onboarding/answers', { request_id: 'finish-answer-1', name: 'Sam' });
      expect(calls).toBe(2);
      await act({ action: 'complete' });
      expect(calls).toBe(3);
    }, { setupDone: () => { calls += 1; } });
  });

  // Setup is done, and its time stamped once, at whichever comes first: the core set fully answered, or the complete action.
  // The host stamps only an unset time, as OwnerDO does.
  describe('when setup counts as done, with answers sent one at a time', () => {
    const goalFake = () => {
      let held: string | null = null;
      return { set: (goal: { own_words: string } | null) => { held = goal?.own_words ?? null; }, held: () => held !== null, line: () => held };
    };
    const CONTRACT = 'approvals=4,onboarding=6';
    const core = [
      { goal: { own_words: 'Run a half marathon', by: null } },
      { matters: { picked: ['schedule'], own_words: '' } },
      { day: { shape: 'focus', own_words: 'Mornings are for deep work' } },
      { slips: { picked: ['replies'], own_words: '' } },
    ];

    it('the first answers do not stamp; the one that completes the core set does; a later one never moves it', async () => {
      const clock = { at: 1 };
      await owner(async ({ storage, send, act }) => {
        await act({ action: 'start' }); await act(agree);
        for (const [index, answer] of core.slice(0, 3).entries()) {
          clock.at = 10 + index;
          await send('/app/v1/onboarding/answers', { request_id: `stamp-000${index}`, ...answer }, 'POST', CONTRACT);
          expect(storage.kv.get(SETUP_DONE_AT_KEY)).toBeUndefined();
        }
        clock.at = 20;
        await send('/app/v1/onboarding/answers', { request_id: 'stamp-0003', ...core[3] }, 'POST', CONTRACT);
        expect(storage.kv.get(SETUP_DONE_AT_KEY)).toBe(20);
        clock.at = 30;
        await send('/app/v1/onboarding/answers', { request_id: 'stamp-0004', season: { choice: 'busy', own_words: '' } }, 'POST', CONTRACT);
        await act({ action: 'complete' });
        expect(storage.kv.get(SETUP_DONE_AT_KEY)).toBe(20);
      }, { now: () => clock.at, goal: goalFake() as never });
    });

    it('complete with only part of the core set answered stamps it', async () => {
      const clock = { at: 1 };
      await owner(async ({ storage, send, act }) => {
        await act({ action: 'start' }); await act(agree);
        await send('/app/v1/onboarding/answers', { request_id: 'partial-0000', ...core[2] }, 'POST', CONTRACT);
        expect(storage.kv.get(SETUP_DONE_AT_KEY)).toBeUndefined();
        clock.at = 40;
        await act({ action: 'complete' });
        expect(storage.kv.get(SETUP_DONE_AT_KEY)).toBe(40);
      }, { now: () => clock.at, goal: goalFake() as never });
    });
  });
  it('replays a repeated request and refuses a reused id with another body', () => owner(async ({ send }) => {
    const body = { request_id: 'onboarding-replay-1', action: 'start' };
    const first = await (await send('/app/v1/onboarding/actions', body)).json() as { replayed: boolean; onboarding: { run_id: string } };
    const again = await (await send('/app/v1/onboarding/actions', body)).json() as { replayed: boolean; onboarding: { run_id: string } };
    expect([first.replayed, again.replayed, again.onboarding.run_id]).toEqual([false, true, first.onboarding.run_id]);
    const reused = await send('/app/v1/onboarding/actions', { ...body, action: 'complete' });
    expect([reused.status, await reused.json()]).toEqual([409, { error: 'request_reused' }]);
  }));
});

describe('setup answers', () => {
  // The app's setup conversation, as its store holds it: name, day shape with own words, slips with own words, and the watch.
  const ANSWERS = { name: 'Asha', day: { shape: 'meetings', own_words: 'Standups start at 8' }, slips: { picked: ['replies', 'breaks'], own_words: 'Invoices too' }, wearable: 'apple' };
  let request = 0;
  const save = (send: (path: string, body?: unknown) => Promise<Response>, body: Record<string, unknown>) => send('/app/v1/onboarding/answers', { request_id: `setup-answers-${request++}`, ...body });
  const held = async (response: Response) => appSetupAnswersResultV1Schema.parse(await response.json()).held;
  const facts = (storage: DurableObjectStorage) => claimStore(storage.sql, work => storage.transactionSync(work)).claims()
    .filter(claim => claim.source_ref?.startsWith('owner, first run:')).map(claim => ({ text: claim.text, kind: claim.kind, origin: claim.origin, source: claim.source, grounded: claim.verification_status, pinned: claim.pinned }));

  it('keeps every answer as a pinned owner fact, so the profile Waldo reads on every turn carries them after the name', () => owner(async ({ storage, send }) => {
    expect(await held(await save(send, ANSWERS))).toEqual({ name: true, day: true, slips: true, wearable: true });
    const owned = { origin: 'owner', source: 'stated', grounded: 'owner-grounded', pinned: 'profile' };
    expect(facts(storage)).toEqual(expect.arrayContaining([
      { text: 'Wants to be called Asha', kind: 'preference', ...owned },
      { text: 'Most workdays are meetings, often back to back. In their own words: "Standups start at 8"', kind: 'routine', ...owned },
      { text: 'Things that tend to slip, for Waldo to watch first: replies and follow-ups, breaks and meals. In their own words: "Invoices too"', kind: 'preference', ...owned },
      { text: 'Wears an Apple Watch.', kind: 'fact', ...owned },
    ]));
    expect(facts(storage)).toHaveLength(4);
    const prompt = turnMemoryPrompt(claimStore(storage.sql, work => storage.transactionSync(work)), 'anything');
    const profile = prompt.slice(prompt.indexOf('<owner_profile>'), prompt.indexOf('</owner_profile>'));
    for (const line of ['Wants to be called Asha', 'Most workdays are meetings', 'Things that tend to slip', 'Wears an Apple Watch.']) expect(profile).toContain(line);
    expect(profile.indexOf('Wants to be called Asha')).toBeLessThan(profile.indexOf('Most workdays are meetings'));
  }, { agreementsOffered: false }));
  it('corrects an answer in place, clears one sent as null or empty, and leaves the ones not sent alone', () => owner(async ({ storage, send }) => {
    await save(send, ANSWERS);
    expect(await held(await save(send, { day: { shape: 'focus', own_words: '' }, slips: { picked: [], own_words: '' }, wearable: null }))).toEqual({ name: true, day: true, slips: false, wearable: false });
    expect(facts(storage).map(fact => fact.text)).toEqual(expect.arrayContaining(['Wants to be called Asha', 'Needs long stretches of focus at work, and they are easy to break.']));
    expect(facts(storage)).toHaveLength(2);
    expect(await held(await save(send, { day: { shape: null, own_words: 'Night shifts on Fridays' }, slips: { picked: [], own_words: 'Gym' } }))).toMatchObject({ day: true, slips: true });
    expect(facts(storage).map(fact => fact.text)).toEqual(expect.arrayContaining(['About their workdays, in their own words: "Night shifts on Fridays"', 'Things that tend to slip, in their own words: "Gym"']));
    expect(await held(await save(send, { name: null, day: null }))).toEqual({ name: false, day: false, slips: true, wearable: false });
  }, { agreementsOffered: false }));
  it('answers the name step the run reads, before the run starts and after it finishes', () => owner(async ({ send, act }) => {
    await save(send, { name: 'Asha' });
    await act({ action: 'start' });
    expect(appOnboardingV1Schema.parse(await (await send('/app/v1/onboarding')).json()).steps.name).toBe('done');
    expect((await run(await act({ action: 'complete' }))).state).toBe('completed');
    expect(await held(await save(send, { name: 'Ash', wearable: 'samsung' }))).toMatchObject({ name: true, wearable: true });
  }, { agreementsOffered: false }));
  it('stores nothing before the agreements while they are offered', () => owner(async ({ storage, send, act }) => {
    const early = await save(send, ANSWERS);
    expect([early.status, await early.json()]).toEqual([409, { error: 'agreements_required' }]);
    expect(facts(storage)).toEqual([]);
    await act({ action: 'start' }); await act(agree);
    expect((await save(send, ANSWERS)).status).toBe(200);
  }));
  it('replays a repeated request, refuses a reused id with another body, and refuses what the contract does not hold', () => owner(async ({ storage, send }) => {
    const body = { request_id: 'setup-answers-replay', name: 'Asha' };
    const first = await (await send('/app/v1/onboarding/answers', body)).json(), again = await (await send('/app/v1/onboarding/answers', body)).json();
    expect([first, again]).toEqual([{ request_id: body.request_id, held: { name: true, day: false, slips: false, wearable: false }, replayed: false }, { request_id: body.request_id, held: { name: true, day: false, slips: false, wearable: false }, replayed: true }]);
    const reused = await send('/app/v1/onboarding/answers', { ...body, name: 'Other' });
    expect([reused.status, await reused.json()]).toEqual([409, { error: 'request_reused' }]);
    for (const invalid of [{ request_id: 'setup-answers-bad1' }, { request_id: 'setup-answers-bad2', wearable: 'none' }, { request_id: 'setup-answers-bad3', watch_id: 'paired' }]) {
      expect((await send('/app/v1/onboarding/answers', invalid)).status).toBe(400);
    }
    expect((await send('/app/v1/onboarding/answers')).status).toBe(405);
    expect(facts(storage).map(fact => fact.text)).toEqual(['Wants to be called Asha']);
  }, { agreementsOffered: false }));
});

describe('setup answers, onboarding revision 2', () => {
  // The rest of the app's setup conversation: what the owner wants a hand with and where it is hardest, what is never to be
  // moved, how Waldo should bring things up, the season they are in, and what goes first when they run low.
  const MORE = {
    matters: { picked: ['sleep', 'promises'], own_words: 'Mostly the evenings' },
    spots: ['sleep-waking', 'promises-favours', 'promises-lookinto'],
    protect: { picked: ['workouts', 'family'], own_words: '' },
    rope: 'suggest',
    season: { choice: 'travel', own_words: 'Two weeks in Pune' },
    low: { picked: ['patience', 'cancel'], own_words: '' },
  };
  const REVISION_2 = 'approvals=4,onboarding=2', ANSWERS = '/app/v1/onboarding/answers';
  const NONE = { name: false, day: false, slips: false, wearable: false, matters: false, spots: false, protect: false, rope: false, season: false, low: false };
  let request = 0;
  const store = (storage: DurableObjectStorage) => claimStore(storage.sql, work => storage.transactionSync(work));
  const facts = (storage: DurableObjectStorage) => store(storage).claims().filter(claim => claim.source_ref?.startsWith('owner, first run:'));
  const TEXTS = [
    'Wants Waldo\'s help most with: their sleep.',
    'Wants Waldo\'s help most with: the things they said they\'d do. In their own words at setup on 1970-01-01: "Mostly the evenings"',
    'Where it is hardest for them: waking in the night.',
    'Where it is hardest for them: small favours slipping, things they said they would look into.',
    'Never to be moved or booked over: their workouts, family time.',
    'When Waldo spots something, wants to hear what Waldo would change, and decides themselves.',
    'At setup on 1970-01-01: travelling soon. In their own words: "Two weeks in Pune"',
    'When running low: patience with people goes first, they start cancelling things.',
  ];

  it('keeps each answer as a pinned owner fact that every turn reads, and says it holds each one', () => owner(async ({ storage, send }) => {
    const saved = await send(ANSWERS, { request_id: `setup-more-${request++}`, ...MORE }, 'POST', REVISION_2);
    expect(await saved.json()).toEqual({ request_id: `setup-more-${request - 1}`, held: { ...NONE, matters: true, spots: true, protect: true, rope: true, season: true, low: true }, replayed: false });
    expect(facts(storage).map(claim => ({ text: claim.text, origin: claim.origin, source: claim.source, grounded: claim.verification_status, pinned: claim.pinned !== null })))
      .toEqual(expect.arrayContaining(TEXTS.map(text => ({ text, origin: 'owner', source: 'stated', grounded: 'owner-grounded', pinned: true }))));
    expect(facts(storage)).toHaveLength(8);
    for (const prompt of [turnMemoryPrompt(store(storage), 'anything'), ownerProfilePrompt(store(storage), 'anything')]) for (const text of TEXTS) expect(prompt).toContain(text);
  }, { agreementsOffered: false }));

  it('keeps the picks about the owner\'s body apart, as health, so a path that leaves health out leaves them out', () => owner(async ({ storage, send }) => {
    await send(ANSWERS, { request_id: `setup-more-${request++}`, ...MORE, low: { picked: ['sleep', 'cancel'], own_words: 'I get short with people' } }, 'POST', REVISION_2);
    const kinds = Object.fromEntries(facts(storage).map(claim => [claim.text, claim.kind]));
    expect(kinds).toEqual({
      'Wants Waldo\'s help most with: their sleep.': 'health',
      'Wants Waldo\'s help most with: the things they said they\'d do. In their own words at setup on 1970-01-01: "Mostly the evenings"': 'goal',
      'Where it is hardest for them: waking in the night.': 'health',
      'Where it is hardest for them: small favours slipping, things they said they would look into.': 'fact',
      'Never to be moved or booked over: their workouts, family time.': 'preference',
      'When Waldo spots something, wants to hear what Waldo would change, and decides themselves.': 'preference',
      'At setup on 1970-01-01: travelling soon. In their own words: "Two weeks in Pune"': 'fact',
      'When running low: sleep goes first.': 'health',
      'When running low: they start cancelling things. In their own words at setup on 1970-01-01: "I get short with people"': 'fact',
    });
    // The background decision's view: owner claims that are not health.
    const memory = store(storage), noHealth = (claim: { origin: string | null; kind: string }) => claim.origin === 'owner' && claim.kind !== 'health';
    const view = { ...memory, claims: (status?: string) => memory.claims(status).filter(noHealth), recall: (...args: Parameters<typeof memory.recall>) => memory.recall(...args).filter(noHealth) };
    const decision = turnMemoryPrompt(view, 'anything');
    for (const text of ['their sleep', 'waking in the night', 'sleep goes first']) expect(decision).not.toContain(text);
    for (const text of ['the things they said they\'d do', 'small favours slipping', 'they start cancelling things']) expect(decision).toContain(text);
    // Clearing an answer clears both of its parts, and one part alone still reads as held.
    expect((await (await send(ANSWERS, { request_id: `setup-more-${request++}`, spots: ['sleep-onset'], low: null }, 'POST', REVISION_2)).json() as { held: Record<string, boolean> }).held).toMatchObject({ spots: true, low: false });
    expect(facts(storage).filter(claim => claim.source_ref?.includes('spots') || claim.source_ref?.includes('low')).map(claim => claim.text)).toEqual(['Where it is hardest for them: getting to sleep.']);
  }, { agreementsOffered: false }));

  it('keeps every answer in both pinned views at its longest', () => owner(async ({ storage, send }) => {
    const words = (topic: string) => `${topic} ${'and so on '.repeat(40)}`.slice(0, 280).trim();
    const longest = {
      name: 'A'.repeat(80), day: { shape: 'varies', own_words: words('day') }, slips: { picked: ['replies', 'overlaps', 'promises', 'breaks', 'evenings'], own_words: words('slips') }, wearable: 'garmin',
      matters: { picked: ['sleep', 'energy', 'stress', 'schedule', 'mail', 'promises'], own_words: words('matters') }, spots: ['sleep-onset', 'energy-lunch', 'stress-people', 'schedule-think', 'mail-chasing', 'promises-work'],
      protect: { picked: ['workouts', 'family', 'meals', 'mornings', 'focus'], own_words: words('protect') }, rope: 'draft', season: { choice: 'busy', own_words: words('season') },
      low: { picked: ['focus', 'patience', 'sleep', 'push', 'cancel'], own_words: words('low') },
    };
    expect((await send(ANSWERS, { request_id: `setup-more-${request++}`, ...longest }, 'POST', REVISION_2)).status).toBe(200);
    expect(facts(storage)).toHaveLength(13);
    for (const prompt of [turnMemoryPrompt(store(storage), 'anything'), ownerProfilePrompt(store(storage), 'anything')]) {
      for (const claim of facts(storage)) expect(prompt).toContain(claim.text);
      expect(prompt).not.toContain('not shown here');
    }
  }, { agreementsOffered: false }));

  it('takes the longest answers in characters JSON spells out, past the cap the other onboarding routes keep', () => owner(async ({ send }) => {
    const words = '\u0001'.repeat(280);
    const longest = { name: `a${'\u0001'.repeat(79)}`, day: { shape: 'varies', own_words: words }, slips: { picked: [], own_words: words }, matters: { picked: [], own_words: words },
      spots: appSetupSpotV1Schema.options.filter(spot => !spot.startsWith('training-')),
      protect: { picked: [], own_words: words }, season: { choice: null, own_words: words }, low: { picked: [], own_words: words } };
    const saved = await send(ANSWERS, { request_id: `setup-more-${request++}`, ...longest }, 'POST', REVISION_2);
    expect([saved.status, (await saved.json() as { held: Record<string, boolean> }).held]).toEqual([200, { ...NONE, name: true, day: true, slips: true, matters: true, spots: true, protect: true, season: true, low: true }]);
  }, { agreementsOffered: false }));

  it('refuses the later answers from a build that does not declare revision 2, exactly as before, and stores nothing', () => owner(async ({ storage, send }) => {
    for (const contract of [undefined, 'onboarding=1', 'approvals=4', 'onboarding=x']) {
      for (const [answer, value] of Object.entries(MORE)) {
        const refused = await send(ANSWERS, { request_id: `setup-more-${request++}`, name: 'Asha', [answer]: value }, 'POST', contract);
        expect([answer, refused.status, await refused.json()]).toEqual([answer, 400, { error: 'invalid_request' }]);
      }
    }
    expect(facts(storage)).toEqual([]);
  }, { agreementsOffered: false }));

  it('keeps the onboarding cap for a build below revision 2, and the larger one for a build that declares it', () => owner(async ({ send }) => {
    const padded = (id: string) => `{"request_id":"${id}","name":"Asha"${' '.repeat(5000)}}`;
    for (const contract of [undefined, 'onboarding=1']) {
      const refused = await send(ANSWERS, padded(`setup-more-${request++}`), 'POST', contract);
      expect([refused.status, await refused.json()]).toEqual([400, { error: 'invalid_request' }]);
    }
    expect((await send(ANSWERS, padded(`setup-more-${request++}`), 'POST', REVISION_2)).status).toBe(200);
  }, { agreementsOffered: false }));

  it('answers a build that reads revision 1 with the first four only, and replays one request to each build at its own revision', () => owner(async ({ send }) => {
    const body = { request_id: 'setup-more-replay', name: 'Asha' };
    const first = await send(ANSWERS, body, 'POST', REVISION_2);
    expect(await first.json()).toEqual({ request_id: body.request_id, held: { ...NONE, name: true }, replayed: false });
    for (const contract of [undefined, 'onboarding=1']) {
      const old = await (await send(ANSWERS, body, 'POST', contract)).json();
      expect([old, Object.keys((old as { held: object }).held)]).toEqual([{ request_id: body.request_id, held: { name: true, day: false, slips: false, wearable: false }, replayed: true }, ['name', 'day', 'slips', 'wearable']]);
    }
    expect(await (await send(ANSWERS, body, 'POST', REVISION_2)).json()).toEqual({ request_id: body.request_id, held: { ...NONE, name: true }, replayed: true });
    const both = { request_id: 'setup-more-replay-2', name: 'Asha', ...MORE };
    expect((await (await send(ANSWERS, both, 'POST', REVISION_2)).json() as { held: unknown }).held).toEqual({ ...NONE, name: true, matters: true, spots: true, protect: true, rope: true, season: true, low: true });
    expect((await send(ANSWERS, both)).status).toBe(400);
  }, { agreementsOffered: false }));

  it('still takes an older build\'s name and day alone, and leaves the newer answers as they are', () => owner(async ({ storage, send }) => {
    await send(ANSWERS, { request_id: `setup-more-${request++}`, ...MORE }, 'POST', REVISION_2);
    const old = await send(ANSWERS, { request_id: `setup-more-${request++}`, name: 'Asha', day: { shape: 'meetings', own_words: '' } });
    expect([old.status, (await old.json() as { held: unknown }).held]).toEqual([200, { name: true, day: true, slips: false, wearable: false }]);
    expect(facts(storage)).toHaveLength(10);
  }, { agreementsOffered: false }));

  it('clears an answer sent as null or an empty choice, and corrects one in place', () => owner(async ({ storage, send }) => {
    await send(ANSWERS, { request_id: `setup-more-${request++}`, ...MORE }, 'POST', REVISION_2);
    const cleared = await send(ANSWERS, { request_id: `setup-more-${request++}`, matters: { picked: [], own_words: '' }, spots: [], protect: null, rope: null, season: { choice: null, own_words: '' }, low: { picked: ['sleep'], own_words: '' } }, 'POST', REVISION_2);
    expect((await cleared.json() as { held: unknown }).held).toEqual({ ...NONE, low: true });
    expect(facts(storage).map(claim => claim.text)).toEqual(['When running low: sleep goes first.']);
  }, { agreementsOffered: false }));

  it('keeps a reading in the owner\'s own words as they said it, dated, and shows it among the recent notes a turn reads and in their profile', () => owner(async ({ storage, send }) => {
    const said = 'resting HR 52 by Friday';
    const saved = await send(ANSWERS, { request_id: `setup-more-${request++}`, name: 'Asha', low: { picked: ['sleep'], own_words: said } }, 'POST', REVISION_2);
    expect((await saved.json() as { held: { low: boolean } }).held.low).toBe(true);
    const claim = facts(storage).find(fact => fact.text.includes(said));
    expect(numericHealthIn(claim!.text)).toBe(true);
    expect([claim!.text, claim!.pinned]).toEqual([`What happens when they run low, in their own words at setup on 1970-01-01: "${said}"`, null]);
    expect(turnMemoryPrompt(store(storage), 'anything')).toContain(said);
    expect(ownerProfilePrompt(store(storage), 'anything')).toContain(said);
  }, { agreementsOffered: false }));

  it('keeps a reading stated in any answer\'s own words as health, so recall that leaves health out never returns it', () => owner(async ({ storage, send }) => {
    const said = 'resting HR 52 lately';
    const answers = {
      day: { shape: 'meetings', own_words: said }, slips: { picked: ['breaks'], own_words: said }, matters: { picked: ['promises'], own_words: said },
      protect: { picked: ['meals'], own_words: said }, season: { choice: 'busy', own_words: said }, low: { picked: ['cancel'], own_words: said },
    };
    expect((await send(ANSWERS, { request_id: `setup-more-${request++}`, ...answers }, 'POST', REVISION_2)).status).toBe(200);
    const stated = facts(storage).filter(claim => claim.text.includes(said));
    expect(stated.map(claim => [claim.source_ref, claim.kind, claim.pinned]).sort()).toEqual(Object.keys(answers).map(answer => [`owner, first run: ${answer}`, 'health', null]).sort());
    // The background decision's and an externally built job's recall: owner claims that are not health.
    const memory = store(storage);
    expect(memory.recall('resting HR', 20).filter(claim => claim.text.includes(said))).toHaveLength(6);
    expect(memory.recall('resting HR', 20).filter(claim => claim.kind !== 'health').map(claim => claim.text)).toEqual([]);
  }, { agreementsOffered: false }));

  it('reads a duplicated contract header, or one padded inside, as revision 1, and refuses the later answers', () => owner(async ({ send }) => {
    for (const contract of ['onboarding=2,onboarding=2', 'onboarding= 2', 'onboarding =2', 'approvals=4, onboarding=2', 'onboarding=2,']) {
      const refused = await send(ANSWERS, { request_id: `setup-more-${request++}`, rope: 'tell' }, 'POST', contract);
      expect([contract, refused.status, await refused.json()]).toEqual([contract, 400, { error: 'invalid_request' }]);
    }
    // Space around a header value is not part of it (Fetch trims it), so a padded header still declares revision 2.
    for (const contract of [' onboarding=2', 'onboarding=2 ']) expect((await send(ANSWERS, { request_id: `setup-more-${request++}`, rope: 'tell' }, 'POST', contract)).status).toBe(200);
  }, { agreementsOffered: false }));

  it('forgets each answer as the owner forgets any fact: gone from every view, and no longer held', () => owner(async ({ storage, send }) => {
    await send(ANSWERS, { request_id: `setup-more-${request++}`, ...MORE }, 'POST', REVISION_2);
    const memory = store(storage);
    memory.purge(facts(storage).map(claim => claim.id), new Date(5_000).toISOString());
    for (const prompt of [turnMemoryPrompt(memory, 'anything'), ownerProfilePrompt(memory, 'anything')]) for (const text of TEXTS) expect(prompt).not.toContain(text);
    const after = await send(ANSWERS, { request_id: `setup-more-${request++}`, name: 'Asha' }, 'POST', REVISION_2);
    expect((await after.json() as { held: unknown }).held).toEqual({ ...NONE, name: true });
  }, { agreementsOffered: false }));
});

describe('setup answers, onboarding revision 4', () => {
  // The owner's training: a matter and its spots, which the app reads from the health plane, and when they usually train, a
  // routine Waldo reads on every turn to find and guard the room for it.
  const TRAINING = {
    matters: { picked: ['training', 'promises'], own_words: 'Marathon in March' },
    spots: ['training-fitting', 'training-recovery', 'promises-work'],
    train: { picked: ['early', 'weekend'], own_words: 'Club runs on Sundays' },
  };
  const REVISION_2 = 'approvals=4,onboarding=2', REVISION_3 = 'approvals=4,onboarding=3', REVISION_4 = 'approvals=4,onboarding=4', ANSWERS = '/app/v1/onboarding/answers';
  const NONE = { name: false, day: false, slips: false, wearable: false, matters: false, spots: false, protect: false, rope: false, season: false, low: false, train: false };
  let request = 0;
  const store = (storage: DurableObjectStorage) => claimStore(storage.sql, work => storage.transactionSync(work));
  const facts = (storage: DurableObjectStorage) => store(storage).claims().filter(claim => claim.source_ref?.startsWith('owner, first run:'));
  const TRAIN_TEXT = 'Usually trains: before work, at weekends. In their own words at setup on 1970-01-01: "Club runs on Sundays"';

  it('keeps when they train as a pinned routine every turn reads, and training as a health matter with its spots', () => owner(async ({ storage, send }) => {
    const saved = await send(ANSWERS, { request_id: `setup-train-${request++}`, ...TRAINING }, 'POST', REVISION_4);
    expect(await saved.json()).toEqual({ request_id: `setup-train-${request - 1}`, held: { ...NONE, matters: true, spots: true, train: true }, replayed: false });
    const kinds = Object.fromEntries(facts(storage).map(claim => [claim.text, [claim.kind, claim.pinned]]));
    expect(kinds).toEqual({
      'Wants Waldo\'s help most with: their training.': ['health', 'facts'],
      'Wants Waldo\'s help most with: the things they said they\'d do. In their own words at setup on 1970-01-01: "Marathon in March"': ['goal', 'facts'],
      'Where it is hardest for them: fitting training in, recovering between training sessions.': ['health', 'facts'],
      'Where it is hardest for them: promises at work slipping.': ['fact', 'facts'],
      [TRAIN_TEXT]: ['routine', 'facts'],
    });
    for (const prompt of [turnMemoryPrompt(store(storage), 'anything'), ownerProfilePrompt(store(storage), 'anything')]) expect(prompt).toContain(TRAIN_TEXT);
    // The background decision's view, owner claims that are not health, still sees when they train.
    const memory = store(storage), noHealth = (claim: { origin: string | null; kind: string }) => claim.origin === 'owner' && claim.kind !== 'health';
    const decision = turnMemoryPrompt({ ...memory, claims: (status?: string) => memory.claims(status).filter(noHealth), recall: (...args: Parameters<typeof memory.recall>) => memory.recall(...args).filter(noHealth) }, 'anything');
    expect(decision).toContain(TRAIN_TEXT);
    for (const text of ['their training', 'fitting training in']) expect(decision).not.toContain(text);
  }, { agreementsOffered: false }));

  it('says each time they train as Waldo reads it, and their words alone when no time is picked', () => owner(async ({ storage, send }) => {
    await send(ANSWERS, { request_id: `setup-train-${request++}`, train: { picked: ['early', 'lunch', 'evening', 'weekend', 'gap'], own_words: '' } }, 'POST', REVISION_4);
    expect(facts(storage).map(claim => claim.text)).toEqual(['Usually trains: before work, around lunch, in the evenings, at weekends, whenever there is a gap.']);
    await send(ANSWERS, { request_id: `setup-train-${request++}`, train: { picked: [], own_words: 'It varies with the season' } }, 'POST', REVISION_4);
    expect(facts(storage).map(claim => claim.text)).toEqual(['When they train, in their own words at setup on 1970-01-01: "It varies with the season"']);
  }, { agreementsOffered: false }));

  it('clears when they train with null or an empty choice, and corrects it in place', () => owner(async ({ storage, send }) => {
    await send(ANSWERS, { request_id: `setup-train-${request++}`, ...TRAINING }, 'POST', REVISION_4);
    const corrected = await send(ANSWERS, { request_id: `setup-train-${request++}`, train: { picked: ['gap'], own_words: '' } }, 'POST', REVISION_4);
    expect((await corrected.json() as { held: { train: boolean } }).held.train).toBe(true);
    expect(facts(storage).filter(claim => claim.source_ref === 'owner, first run: train').map(claim => claim.text)).toEqual(['Usually trains: whenever there is a gap.']);
    for (const train of [null, { picked: [], own_words: '' }]) {
      await send(ANSWERS, { request_id: `setup-train-${request++}`, ...TRAINING }, 'POST', REVISION_4);
      const cleared = await send(ANSWERS, { request_id: `setup-train-${request++}`, train }, 'POST', REVISION_4);
      expect((await cleared.json() as { held: unknown }).held).toEqual({ ...NONE, matters: true, spots: true });
      expect(facts(storage).some(claim => claim.source_ref === 'owner, first run: train')).toBe(false);
    }
  }, { agreementsOffered: false }));

  it('keeps a reading stated with when they train as health, dated, among the recent notes a turn reads and in their profile', () => owner(async ({ storage, send }) => {
    const said = 'resting HR 52 after the long runs';
    await send(ANSWERS, { request_id: `setup-train-${request++}`, name: 'Asha', train: { picked: ['weekend'], own_words: said } }, 'POST', REVISION_4);
    const claim = facts(storage).find(fact => fact.text.includes(said));
    expect([claim!.text, claim!.kind, claim!.pinned]).toEqual([`Usually trains: at weekends. In their own words at setup on 1970-01-01: "${said}"`, 'health', null]);
    expect(turnMemoryPrompt(store(storage), 'anything')).toContain(said);
    expect(ownerProfilePrompt(store(storage), 'anything')).toContain(said);
  }, { agreementsOffered: false }));

  it('keeps every answer in both pinned views at its longest, training included', () => owner(async ({ storage, send }) => {
    const words = (topic: string) => `${topic} ${'and so on '.repeat(40)}`.slice(0, 280).trim();
    const longest = {
      name: 'A'.repeat(80), day: { shape: 'varies', own_words: words('day') }, slips: { picked: ['replies', 'overlaps', 'promises', 'breaks', 'evenings'], own_words: words('slips') }, wearable: 'garmin',
      matters: { picked: ['sleep', 'energy', 'stress', 'schedule', 'mail', 'promises', 'training'], own_words: words('matters') },
      spots: ['sleep-onset', 'energy-lunch', 'stress-people', 'schedule-think', 'mail-chasing', 'promises-work', 'training-fitting'],
      protect: { picked: ['workouts', 'family', 'meals', 'mornings', 'focus'], own_words: words('protect') }, rope: 'draft', season: { choice: 'busy', own_words: words('season') },
      low: { picked: ['focus', 'patience', 'sleep', 'push', 'cancel'], own_words: words('low') }, train: { picked: ['early', 'lunch', 'evening', 'weekend', 'gap'], own_words: words('train') },
    };
    expect((await send(ANSWERS, { request_id: `setup-train-${request++}`, ...longest }, 'POST', REVISION_4)).status).toBe(200);
    expect(facts(storage)).toHaveLength(14);
    for (const prompt of [turnMemoryPrompt(store(storage), 'anything'), ownerProfilePrompt(store(storage), 'anything')]) {
      for (const claim of facts(storage)) expect(prompt).toContain(claim.text);
      expect(prompt).not.toContain('not shown here');
    }
  }, { agreementsOffered: false }));

  it('takes the longest answers in characters JSON spells out under the answers route cap', () => owner(async ({ send }) => {
    const words = '\u0001'.repeat(280);
    const longest = { request_id: 'x'.repeat(80), name: `a${'\u0001'.repeat(79)}`, day: { shape: 'varies', own_words: words }, slips: { picked: ['replies', 'overlaps', 'promises', 'breaks', 'evenings'], own_words: words }, wearable: 'garmin',
      matters: { picked: ['sleep', 'energy', 'stress', 'schedule', 'mail', 'promises', 'training'], own_words: words }, spots: appSetupSpotV1Schema.options,
      protect: { picked: ['workouts', 'family', 'meals', 'mornings', 'focus'], own_words: words }, rope: 'suggest', season: { choice: 'none', own_words: words },
      low: { picked: ['focus', 'patience', 'sleep', 'push', 'cancel'], own_words: words }, train: { picked: ['early', 'lunch', 'evening', 'weekend', 'gap'], own_words: words } };
    const saved = await send(ANSWERS, longest, 'POST', REVISION_4);
    expect([saved.status, (await saved.json() as { held: Record<string, boolean> }).held]).toEqual([200, Object.fromEntries(Object.keys(NONE).map(key => [key, true]))]);
  }, { agreementsOffered: false }));

  it('refuses training from a build below revision 4, exactly as before, and stores nothing', () => owner(async ({ storage, send }) => {
    const naming = {
      matters: { picked: ['sleep', 'training'], own_words: '' }, spots: ['sleep-onset', 'training-keeping'], train: TRAINING.train,
      train_cleared: null, train_empty: { picked: [], own_words: '' },
    };
    for (const contract of [undefined, 'onboarding=1', 'onboarding=2', REVISION_2, 'onboarding=3', REVISION_3, 'onboarding=4,onboarding=4', 'onboarding= 4']) {
      for (const [answer, value] of Object.entries(naming)) {
        const refused = await send(ANSWERS, { request_id: `setup-train-${request++}`, name: 'Asha', [answer.replace(/_.*$/, '')]: value }, 'POST', contract);
        expect([contract, answer, refused.status, await refused.json()]).toEqual([contract, answer, 400, { error: 'invalid_request' }]);
      }
    }
    expect(facts(storage)).toEqual([]);
    // The revision 2 answers without training still go from a revision 2 build, and from a revision 4 one.
    for (const contract of [REVISION_2, REVISION_3, REVISION_4, ' onboarding=4']) {
      const saved = await send(ANSWERS, { request_id: `setup-train-${request++}`, matters: { picked: ['sleep'], own_words: '' }, spots: ['sleep-onset'] }, 'POST', contract);
      expect([contract, saved.status]).toEqual([contract, 200]);
    }
  }, { agreementsOffered: false }));

  it('answers each build at its own revision: train held only at revision 4, and one request replayed to each', () => owner(async ({ send }) => {
    const body = { request_id: 'setup-train-replay', name: 'Asha', low: { picked: ['sleep'], own_words: '' }, train: { picked: ['gap'], own_words: '' } };
    const first = await send(ANSWERS, body, 'POST', REVISION_4);
    expect(await first.json()).toEqual({ request_id: body.request_id, held: { ...NONE, name: true, low: true, train: true }, replayed: false });
    // A replay from a build below revision 4 is refused as the first send would have been: the body names train.
    expect((await send(ANSWERS, body, 'POST', REVISION_2)).status).toBe(400);
    expect((await send(ANSWERS, body, 'POST', REVISION_3)).status).toBe(400);
    expect(await (await send(ANSWERS, body, 'POST', REVISION_4)).json()).toEqual({ request_id: body.request_id, held: { ...NONE, name: true, low: true, train: true }, replayed: true });
    // A request without train, sent first at revision 4, replays to a revision 2 build without train, and to a revision 1 build with the first four.
    const plain = { request_id: 'setup-train-replay-2', name: 'Asha', low: { picked: ['sleep'], own_words: '' } };
    expect(await (await send(ANSWERS, plain, 'POST', REVISION_4)).json()).toEqual({ request_id: plain.request_id, held: { ...NONE, name: true, low: true, train: true }, replayed: false });
    const { train: _train, ...two } = NONE;
    expect(await (await send(ANSWERS, plain, 'POST', REVISION_2)).json()).toEqual({ request_id: plain.request_id, held: { ...two, name: true, low: true }, replayed: true });
    // A build at revision 3 declares it for the consent list's copy versions and parses this answer strictly: it is never sent train.
    expect(await (await send(ANSWERS, plain, 'POST', REVISION_3)).json()).toEqual({ request_id: plain.request_id, held: { ...two, name: true, low: true }, replayed: true });
    expect(await (await send(ANSWERS, { request_id: 'setup-train-replay-3', name: 'Asha' }, 'POST', REVISION_4)).json()).toEqual({ request_id: 'setup-train-replay-3', held: { ...NONE, name: true, low: true, train: true }, replayed: false });
    expect(await (await send(ANSWERS, { request_id: 'setup-train-replay-3', name: 'Asha' })).json()).toEqual({ request_id: 'setup-train-replay-3', held: { name: true, day: false, slips: false, wearable: false }, replayed: true });
  }, { agreementsOffered: false }));

  it('leaves train out of what a revision 2 or 3 build is told it holds, while holding it', () => owner(async ({ send }) => {
    await send(ANSWERS, { request_id: `setup-train-${request++}`, train: { picked: ['evening'], own_words: '' } }, 'POST', REVISION_4);
    const { train: _train, ...two } = NONE;
    expect(await (await send(ANSWERS, { request_id: `setup-train-${request++}`, name: 'Asha' }, 'POST', REVISION_2)).json()).toEqual({ request_id: `setup-train-${request - 1}`, held: { ...two, name: true }, replayed: false });
    expect(await (await send(ANSWERS, { request_id: `setup-train-${request++}`, name: 'Asha' }, 'POST', REVISION_3)).json()).toEqual({ request_id: `setup-train-${request - 1}`, held: { ...two, name: true }, replayed: false });
    expect(await (await send(ANSWERS, { request_id: `setup-train-${request++}`, name: 'Asha' }, 'POST', REVISION_4)).json()).toEqual({ request_id: `setup-train-${request - 1}`, held: { ...NONE, name: true, train: true }, replayed: false });
  }, { agreementsOffered: false }));
});

describe('chat channels in the first run', () => {
  const CODE = 'ABCDEFGHJK';
  const chat = (state: Record<string, 'linked' | 'not_linked' | 'unknown'>, offered: string[] = ['imessage', 'whatsapp', 'telegram']) => {
    const issued: string[] = [];
    const channels: ChatChannels = {
      offered: async provider => offered.includes(provider), linked: async provider => state[provider] ?? 'not_linked',
      issue: async provider => { issued.push(provider); return { provider, code: CODE, text: provider === 'telegram' ? `/link ${CODE}` : `waldo ${CODE}`, address: null, send_url: null, expires_in_seconds: 600 }; },
    };
    return { issued, channels };
  };
  it('lists the three chat channels with the live state of each, and says which the server does not offer', () => {
    const { channels } = chat({ imessage: 'linked', whatsapp: 'unknown' }, ['imessage', 'whatsapp']);
    return owner(async ({ send }) => {
      const view = appOnboardingChannelsV1Schema.parse(await (await send('/app/v1/onboarding/channels')).json());
      expect(view).toEqual({ surface: 'app', channels: [{ provider: 'imessage', state: 'linked' }, { provider: 'whatsapp', state: 'unknown' }, { provider: 'telegram', state: 'not_offered' }] });
    }, { chat: channels });
  });
  it('gives the same link flow to every provider, and never stores the code', () => {
    const { issued, channels } = chat({});
    return owner(async ({ storage, send, act }) => {
      await act({ action: 'start' }); await act(agree);
      for (const provider of ['imessage', 'whatsapp', 'telegram']) {
        const response = await send('/app/v1/onboarding/channel-link', { provider });
        expect([provider, response.status, response.headers.get('cache-control')]).toEqual([provider, 200, 'private, no-store']);
        expect(appChannelLinkCodeV1Schema.parse(await response.json())).toMatchObject({ provider, code: CODE });
      }
      await send('/app/v1/onboarding/channel-link', { provider: 'whatsapp' });
      expect(issued).toEqual(['imessage', 'whatsapp', 'telegram', 'whatsapp']);
      // A secret must not sit in the replay book or the run: only its absence is the guarantee.
      const everything = JSON.stringify([storage.sql.exec('SELECT * FROM app_write_requests').toArray(), storage.sql.exec('SELECT * FROM onboarding_runs').toArray()]);
      expect(everything).not.toContain(CODE);
    }, { chat: channels });
  });
  it('issues no code before the agreements, for a provider not offered, or for an unknown provider', () => {
    const { issued, channels } = chat({}, ['whatsapp']);
    return owner(async ({ send, act }) => {
      await act({ action: 'start' });
      expect(await (await send('/app/v1/onboarding/channel-link', { provider: 'whatsapp' })).json()).toEqual({ error: 'agreements_required' });
      await act(agree);
      expect(await (await send('/app/v1/onboarding/channel-link', { provider: 'imessage' })).json()).toEqual({ error: 'not_offered' });
      expect((await send('/app/v1/onboarding/channel-link', { provider: 'discord' })).status).toBe(400);
      expect((await send('/app/v1/onboarding/channel-link', { provider: 'whatsapp', request_id: 'link-0001' })).status).toBe(400);
      expect((await send('/app/v1/onboarding/channel-link', {})).status).toBe(400);
      expect(issued).toEqual([]);
    }, { chat: channels });
  });
  it('reads a provider whose offer the directory cannot confirm as unknown, and answers unavailable rather than not offered', () => {
    const unreadable: ChatChannels = { offered: async provider => { if (provider === 'imessage') throw new Error('the owner directory cannot be read'); return true; }, linked: async () => 'not_linked', issue: async () => null };
    return owner(async ({ send, act }) => {
      expect(appOnboardingChannelsV1Schema.parse(await (await send('/app/v1/onboarding/channels')).json()).channels).toEqual([
        { provider: 'imessage', state: 'unknown' }, { provider: 'whatsapp', state: 'not_linked' }, { provider: 'telegram', state: 'not_linked' }]);
      await act({ action: 'start' }); await act(agree);
      const link = await send('/app/v1/onboarding/channel-link', { provider: 'imessage' });
      expect([link.status, await link.json()]).toEqual([503, { error: 'unavailable' }]);
      const linked = await act({ action: 'channel.linked', provider: 'imessage' });
      expect([linked.status, await linked.json()]).toEqual([503, { error: 'unavailable' }]);
    }, { chat: unreadable });
  });
  it('answers unavailable when the directory gives no code', () => owner(async ({ send, act }) => {
    await act({ action: 'start' }); await act(agree);
    const response = await send('/app/v1/onboarding/channel-link', { provider: 'telegram' });
    expect([response.status, await response.json()]).toEqual([503, { error: 'unavailable' }]);
  }, { chat: { offered: async () => true, linked: async () => 'not_linked', issue: async () => null } }));
  it('issues a code to a session signed in over two hours ago, without asking for a fresh email code', () => {
    const { issued, channels } = chat({});
    return owner(async ({ send, act }) => {
      await act({ action: 'start' }); await act(agree);
      for (const provider of ['imessage', 'whatsapp', 'telegram']) expect([provider, (await send('/app/v1/onboarding/channel-link', { provider })).status]).toEqual([provider, 200]);
      expect(issued).toEqual(['imessage', 'whatsapp', 'telegram']);
    }, { chat: channels, signedInRecently: async () => false });
  });
  it('issues nothing when the app session is no longer current', () => {
    const { issued, channels } = chat({});
    let ended = false;
    return owner(async ({ send, act }) => {
      await act({ action: 'start' }); await act(agree);
      ended = true;
      await expect(send('/app/v1/onboarding/channel-link', { provider: 'whatsapp' })).rejects.toThrow('session ended');
      expect(issued).toEqual([]);
    }, { chat: channels, assertCurrent: async () => { if (ended) throw new Error('session ended'); } });
  });
  it('marks the channel step done only when the directory shows the provider linked', () => {
    const { channels } = chat({ whatsapp: 'linked', imessage: 'unknown' });
    return owner(async ({ act }) => {
      await act({ action: 'start' }); await act(agree);
      const notLinked = await act({ action: 'channel.linked', provider: 'telegram' });
      expect([notLinked.status, await notLinked.json()]).toEqual([409, { error: 'not_connected' }]);
      const unknown = await act({ action: 'channel.linked', provider: 'imessage' });
      expect([unknown.status, await unknown.json()]).toEqual([503, { error: 'unavailable' }]);
      expect((await run(await act({ action: 'start' }))).steps.channel).toBe('pending');
      expect((await run(await act({ action: 'channel.linked', provider: 'whatsapp' }))).steps.channel).toBe('done');
    }, { chat: channels });
  });
  it('does not mark a provider the server does not offer, even if the directory says linked', () => {
    const { channels } = chat({ telegram: 'linked' }, ['whatsapp']);
    return owner(async ({ act }) => {
      await act({ action: 'start' }); await act(agree);
      expect(await (await act({ action: 'channel.linked', provider: 'telegram' })).json()).toEqual({ error: 'not_offered' });
      expect((await run(await act({ action: 'start' }))).steps.channel).toBe('pending');
    }, { chat: channels });
  });
  it('refuses to mark a channel before the agreements', () => owner(async ({ act }) => {
    await act({ action: 'start' });
    expect(await (await act({ action: 'channel.linked', provider: 'whatsapp' })).json()).toEqual({ error: 'agreements_required' });
  }, { chat: chat({ whatsapp: 'linked' }).channels }));
});

describe('one consent representation per purpose', () => {
  const row = (source: string, purpose: string, status = 'granted') => ({ consent_class: 'health_processing', source, purpose, version: 2, status, epoch: 1, granted_at: '2026-10-21T00:00:00Z', withdrawn_at: null, deletion_state: 'not_required' });
  const everything = { consents: [row('apple', 'storage_compute'), row('apple', 'model_processing'), row('whoop', 'storage_compute'), row('whoop', 'model_processing')] };
  const ledgerPurposes = (storage: DurableObjectStorage) => storage.sql.exec<{ purpose: string }>('SELECT DISTINCT purpose FROM consent_ledger ORDER BY purpose').toArray().map(entry => entry.purpose);
  it('keeps every health grant out of the ledger through a whole first run', () => owner(async ({ storage, act }) => {
    await act({ action: 'start' }); await act(agree);
    expect((await run(await act({ action: 'health.connected' }))).steps.health).toBe('done');
    await act({ action: 'complete' });
    expect(ledgerPurposes(storage)).toEqual(['age_18_plus', 'owner_lookup', 'privacy_notice', 'terms']);
  }, { rpc: async () => everything }));
  it('refuses a health purpose on the consent route and leaves the ledger empty', () => owner(async ({ storage, send }) => {
    for (const purpose of ['storage_compute', 'model_processing', 'whoop', 'whoop_storage_ai']) {
      const response = await send('/app/v1/consents', { request_id: `consent-${purpose}`.slice(0, 40), purpose, version: 1, age_attested_18_plus: true });
      expect([purpose, response.status]).toEqual([purpose, 400]);
    }
    expect(storage.sql.exec('SELECT 1 FROM consent_ledger').toArray()).toEqual([]);
  }));
  it('cannot store a health purpose even by a direct write', () => owner(async ({ storage }) => {
    const ledger = consentLedger(storage.sql, { lookupOffered: true, agreementsOffered: true });
    expect(ledger.grant('storage_compute' as never, 1, 1)).toBe('stale_version');
    for (const purpose of ['storage_compute', 'model_processing', 'whoop']) {
      expect(() => storage.sql.exec("INSERT INTO consent_ledger (purpose, action, version, at) VALUES (?, 'granted', 1, 1)", purpose)).toThrow();
    }
    expect(storage.sql.exec('SELECT 1 FROM consent_ledger').toArray()).toEqual([]);
  }));
  it('lists only the three non-health purposes', () => owner(async ({ send }) => {
    const list = await (await send('/app/v1/consents')).json() as { consents: { purpose: string }[] };
    expect(list.consents.map(consent => consent.purpose)).toEqual(['terms', 'privacy_notice', 'owner_lookup']);
  }));
});

describe('health step reads both grants a cloud wearable needs', () => {
  const grant = (source: string, purpose: string, status = 'granted') => ({ consent_class: 'health_processing', source, purpose, version: 2, status, epoch: 1, granted_at: '2026-10-21T00:00:00Z', withdrawn_at: null, deletion_state: 'not_required' });
  const connected = (consents: unknown[]) => owner(async ({ act }) => {
    await act({ action: 'start' }); await act(agree);
    const response = await act({ action: 'health.connected' });
    return [response.status, response.status === 200 ? (await run(response)).steps.health : (await response.json() as { error: string }).error];
  }, { rpc: async () => ({ consents }) });
  it('counts a device source on its storage grant alone', async () => {
    expect(await connected([grant('apple', 'storage_compute')])).toEqual([200, 'done']);
    expect(await connected([grant('health_connect', 'storage_compute'), grant('health_connect', 'model_processing', 'withdrawn')])).toEqual([200, 'done']);
  });
  it('needs both grants for WHOOP: storage alone, or storage with model use withdrawn, is not a connection', async () => {
    expect(await connected([grant('whoop', 'storage_compute')])).toEqual([409, 'not_connected']);
    expect(await connected([grant('whoop', 'storage_compute'), grant('whoop', 'model_processing', 'withdrawn')])).toEqual([409, 'not_connected']);
    expect(await connected([grant('whoop', 'model_processing')])).toEqual([409, 'not_connected']);
    expect(await connected([grant('whoop', 'storage_compute'), grant('whoop', 'model_processing')])).toEqual([200, 'done']);
  });
  it('does not let one source borrow another source\'s grant', async () => {
    expect(await connected([grant('whoop', 'storage_compute'), grant('apple', 'model_processing')])).toEqual([409, 'not_connected']);
  });
  it('treats a provider it has not met as needing both grants, and does not fail on it', async () => {
    expect(await connected([grant('oura', 'storage_compute')])).toEqual([409, 'not_connected']);
    expect(await connected([grant('oura', 'storage_compute'), grant('oura', 'model_processing')])).toEqual([200, 'done']);
    expect(await connected([grant('apple', 'storage_compute'), grant('oura', 'storage_compute')])).toEqual([200, 'done']);
  });
  it('answers unavailable for an answer it cannot read, never connected', async () => {
    expect(await connected([{ source: 'apple' }])).toEqual([503, 'unavailable']);
  });
});

describe('consent and findings routes', () => {
  const ledger = (storage: DurableObjectStorage) => consentLedger(storage.sql, { lookupOffered: true, agreementsOffered: true });
  const stores = (storage: DurableObjectStorage) => {
    const claims = claimStore(storage.sql, work => storage.transactionSync(work)), consent = ledger(storage);
    return { claims, consent, findings: findingStore(storage.sql, claims, consent, () => 1_000) };
  };
  const ACME = { category: 'work', text: 'Product manager at Acme', source_url: 'https://samrivera.dev/about', evidence_quote: 'product manager at Acme' } as const;
  const PUNE = { category: 'based_in', text: 'Based in Pune since 2019', source_url: 'https://samrivera.dev/about', evidence_quote: 'Sam Rivera lives in Pune' } as const;
  const seed = (storage: DurableObjectStorage) => {
    const { consent, findings } = stores(storage);
    consent.grant('terms', 1, 1); consent.grant('privacy_notice', 1, 1); consent.grant('owner_lookup', 1, 1);
    return findings.record(ACME, 'About', 2) as { id: string };
  };
  const count = (storage: DurableObjectStorage) => storage.sql.exec<{ n: number }>('SELECT count(*) AS n FROM owner_findings').one().n;
  it('withdrawing the look-up erases every finding in the same step', () => owner(async ({ storage, send }) => {
    seed(storage);
    expect(appFindingListV1Schema.parse(await (await send('/app/v1/findings')).json())).toMatchObject({ lookup: 'granted', total: 1 });
    const change = appConsentChangeV1Schema.parse(await (await send('/app/v1/consents/withdraw', { request_id: 'withdraw-0001', purpose: 'owner_lookup' })).json());
    expect(change).toMatchObject({ consent: { status: 'withdrawn' }, findings_erased: 1, replayed: false });
    expect(appFindingListV1Schema.parse(await (await send('/app/v1/findings')).json())).toEqual({ lookup: 'withdrawn', items: [], total: 0, next_cursor: null });
    expect((await send('/app/v1/consents/withdraw', { request_id: 'withdraw-0002', purpose: 'terms' })).status).toBe(400);
    expect(await (await send('/app/v1/consents', { request_id: 'grant-0001', purpose: 'owner_lookup', version: 9, age_attested_18_plus: true })).json()).toEqual({ error: 'stale_version' });
  }));
  it('withdrawing hides every copy of what was found before the findings go, and bars them from coming back', () => owner(async ({ storage, calls, send }) => {
    const { findings } = stores(storage);
    const { id } = seed(storage);
    findings.record(PUNE, 'About', 3);
    findings.decide(id, { action: 'keep' }, 4);
    const change = appConsentChangeV1Schema.parse(await (await send('/app/v1/consents/withdraw', { request_id: 'withdraw-hide-1', purpose: 'owner_lookup' })).json());
    expect(change.findings_erased).toBe(2);
    expect(calls.hidden.flat().sort()).toEqual([ACME.text, ACME.evidence_quote, PUNE.text, PUNE.evidence_quote].sort());
    expect(claimStore(storage.sql).allClaims()).toHaveLength(0);
    // A later yes, and the same pages found again, bring nothing back.
    expect((await send('/app/v1/consents', { request_id: 'grant-again-1', purpose: 'owner_lookup', version: 1, age_attested_18_plus: true })).status).toBe(200);
    expect(findings.record(ACME, 'About', 9)).toBe('forgotten');
    expect(findings.record(PUNE, 'About', 9)).toBe('forgotten');
  }));
  it('withdraws nothing when the copies cannot be hidden: the yes and the findings stay, and a retry finishes', () => {
    let failing = true;
    return owner(async ({ storage, send }) => {
      seed(storage);
      await expect(send('/app/v1/consents/withdraw', { request_id: 'withdraw-fail-1', purpose: 'owner_lookup' })).rejects.toThrow('history cleanup');
      expect(ledger(storage).state('owner_lookup').status).toBe('granted');
      expect(count(storage)).toBe(1);
      failing = false;
      expect(appConsentChangeV1Schema.parse(await (await send('/app/v1/consents/withdraw', { request_id: 'withdraw-fail-1', purpose: 'owner_lookup' })).json())).toMatchObject({ findings_erased: 1, replayed: false });
      expect(count(storage)).toBe(0);
    }, { hideText: async () => { if (failing) throw new Error('history cleanup is incomplete'); } });
  });
  it('also hides and bars a finding a turn recorded while the copies were being hidden', () => {
    const LATE = { category: 'achievement', text: 'Spoke at the Pune product summit', source_url: 'https://samrivera.dev/talks', evidence_quote: 'Sam spoke at the Pune product summit' } as const;
    const hidden: (readonly string[])[] = [];
    let storageRef: DurableObjectStorage | null = null;
    return owner(async ({ storage, send }) => {
      storageRef = storage;
      seed(storage);
      expect(appConsentChangeV1Schema.parse(await (await send('/app/v1/consents/withdraw', { request_id: 'withdraw-late-1', purpose: 'owner_lookup' })).json()).findings_erased).toBe(2);
      expect(hidden).toEqual([[ACME.text, ACME.evidence_quote], [LATE.text, LATE.evidence_quote]]);
      expect(count(storage)).toBe(0);
      ledger(storage).grant('owner_lookup', 1, 10);
      expect(stores(storage).findings.record(LATE, 'Talks', 11)).toBe('forgotten');
    }, { hideText: async texts => {
      // The first hide yields to a turn that records one more finding before the withdrawal commits.
      if (!hidden.length) stores(storageRef!).findings.record(LATE, 'Talks', 5);
      hidden.push(texts);
    } });
  });
  it('unticking the look-up in the agreements withdraws it, hides the copies and bars the findings', () => owner(async ({ storage, calls, act }) => {
    seed(storage);
    await act({ action: 'start' }); await act({ ...agree, owner_lookup: false });
    expect(count(storage)).toBe(0);
    expect(ledger(storage).state('owner_lookup').status).toBe('withdrawn');
    expect(calls.hidden.flat().sort()).toEqual([ACME.text, ACME.evidence_quote].sort());
    ledger(storage).grant('owner_lookup', 1, 10);
    expect(stores(storage).findings.record(ACME, 'About', 11)).toBe('forgotten');
  }));
  it('refuses the look-up before the privacy notice that discloses it, and leaves it not granted', () => owner(async ({ send }) => {
    const early = await send('/app/v1/consents', { request_id: 'grant-early-1', purpose: 'owner_lookup', version: 1, age_attested_18_plus: true });
    expect([early.status, await early.json()]).toEqual([409, { error: 'agreements_required' }]);
    expect(appConsentListV1Schema.parse(await (await send('/app/v1/consents')).json()).consents.find(row => row.purpose === 'owner_lookup')).toMatchObject({ status: 'not_granted' });
    expect((await send('/app/v1/consents', { request_id: 'grant-notice-1', purpose: 'privacy_notice', version: 1, age_attested_18_plus: true })).status).toBe(200);
    expect(await (await send('/app/v1/consents', { request_id: 'grant-late-1', purpose: 'owner_lookup', version: 1, age_attested_18_plus: true })).json()).toMatchObject({ consent: { purpose: 'owner_lookup', status: 'granted' } });
  }));
  it('offers no look-up while the server has it off: the app is told, and a yes is refused without half-recording the agreements', () => owner(async ({ storage, send, act }) => {
    expect(appConsentListV1Schema.parse(await (await send('/app/v1/consents')).json()).owner_lookup_offered).toBe(false);
    await send('/app/v1/consents', { request_id: 'grant-notice-2', purpose: 'privacy_notice', version: 1, age_attested_18_plus: true });
    const refused = await send('/app/v1/consents', { request_id: 'grant-off-1', purpose: 'owner_lookup', version: 1, age_attested_18_plus: true });
    expect([refused.status, await refused.json()]).toEqual([409, { error: 'not_offered' }]);
    await act({ action: 'start' });
    const yes = await act(agree);
    expect([yes.status, await yes.json()]).toEqual([409, { error: 'not_offered' }]);
    expect(storage.sql.exec<{ purpose: string }>("SELECT purpose FROM consent_ledger WHERE purpose IN ('terms', 'owner_lookup')").toArray()).toEqual([]);
    expect((await run(await act({ ...agree, owner_lookup: false }))).steps.agreements).toBe('done');
  }, { lookupOffered: false }));
  it('holds the agreements back while the server has their copy off: the app is told, nothing is recorded, and the steps after them run', () => owner(async ({ storage, calls, send, act }) => {
    expect(appConsentListV1Schema.parse(await (await send('/app/v1/consents')).json())).toMatchObject({ agreements_offered: false, owner_lookup_offered: false });
    const terms = await send('/app/v1/consents', { request_id: 'grant-held-1', purpose: 'terms', version: 1, age_attested_18_plus: true });
    expect([terms.status, await terms.json()]).toEqual([409, { error: 'not_offered' }]);
    await act({ action: 'start' });
    for (const owner_lookup of [true, false]) {
      const yes = await act({ ...agree, owner_lookup });
      expect([yes.status, await yes.json()]).toEqual([409, { error: 'not_offered' }]);
    }
    expect((await run(await act({ action: 'name.set', name: 'Sam' }))).steps).toMatchObject({ agreements: 'pending', name: 'done' });
    expect(storage.sql.exec('SELECT 1 FROM consent_ledger').toArray()).toEqual([]);
    expect(calls.hidden).toEqual([]);
    expect(appOnboardingV1Schema.parse(await (await send('/app/v1/onboarding')).json()).steps.agreements).toBe('pending');
  }, { agreementsOffered: false }));
  it('keeps what was found listed and forgettable while the server has the look-up off', () => owner(async ({ storage, calls, send }) => {
    const { id } = seed(storage);
    expect(appFindingListV1Schema.parse(await (await send('/app/v1/findings')).json())).toMatchObject({ lookup: 'not_granted', total: 1, items: [{ finding_id: id, text: ACME.text }] });
    expect((await send('/app/v1/findings/actions', { request_id: 'finding-forget-off', finding_id: id, action: 'forget' })).status).toBe(200);
    expect(calls.hidden).toEqual([[ACME.text, ACME.evidence_quote]]);
    expect(count(storage)).toBe(0);
  }, { lookupOffered: false }));
  it('stops listing an unconfirmed finding 30 days after it was found, by the server clock', () => {
    const DAY = 86_400_000;
    let clock = 1_000;
    return owner(async ({ storage, send }) => {
      seed(storage);
      clock = 2 + APP_FINDING_UNCONFIRMED_DAYS_V1 * DAY - 1;
      expect(appFindingListV1Schema.parse(await (await send('/app/v1/findings')).json()).total).toBe(1);
      clock += 1;
      expect(appFindingListV1Schema.parse(await (await send('/app/v1/findings')).json())).toMatchObject({ lookup: 'granted', total: 0, items: [] });
      expect(count(storage)).toBe(0);
    }, { now: () => clock });
  });
  it('refuses a grant that names its own time: the server records when', () => owner(async ({ storage, send }) => {
    const forged = await send('/app/v1/consents', { request_id: 'grant-forged-1', purpose: 'privacy_notice', version: 1, age_attested_18_plus: true, granted_at: 1 });
    expect(forged.status).toBe(400);
    expect(storage.sql.exec('SELECT 1 FROM consent_ledger').toArray()).toEqual([]);
  }));
  it('forgetting a finding hides its copies first, and only passages long enough not to hide unrelated lines', () => owner(async ({ storage, calls, send }) => {
    const { consent, findings } = stores(storage);
    consent.grant('terms', 1, 1); consent.grant('privacy_notice', 1, 1); consent.grant('owner_lookup', 1, 1);
    const { id } = findings.record({ ...PUNE, text: 'Pune' }, 'About', 2) as { id: string };
    expect((await send('/app/v1/findings/actions', { request_id: 'finding-forget-s', finding_id: id, action: 'forget' })).status).toBe(200);
    expect(calls.hidden).toEqual([[PUNE.evidence_quote]]);
  }));
  it('forgets nothing when the copies cannot be hidden', () => owner(async ({ storage, send }) => {
    const { id } = seed(storage);
    await expect(send('/app/v1/findings/actions', { request_id: 'finding-forget-f', finding_id: id, action: 'forget' })).rejects.toThrow('history cleanup');
    expect(count(storage)).toBe(1);
  }, { hideText: async () => { throw new Error('history cleanup is incomplete'); } }));
  it('forgets one finding and hides its copies in the chat', () => owner(async ({ storage, send }) => {
    const { id } = seed(storage);
    expect(await (await send('/app/v1/findings/actions', { request_id: 'finding-keep-1', finding_id: id, action: 'keep' })).json()).toMatchObject({ outcome: 'kept' });
    expect(await (await send('/app/v1/findings/actions', { request_id: 'finding-forget-1', finding_id: id, action: 'forget' })).json()).toMatchObject({ outcome: 'forgotten', replayed: false });
    expect(await (await send('/app/v1/findings/actions', { request_id: 'finding-forget-1', finding_id: id, action: 'forget' })).json()).toMatchObject({ outcome: 'forgotten', replayed: true });
    expect((await send('/app/v1/findings/actions', { request_id: 'finding-forget-2', finding_id: id, action: 'forget' })).status).toBe(404);
    expect(claimStore(storage.sql).claims()).toHaveLength(0);
    expect(appFindingListV1Schema.parse(await (await send('/app/v1/findings')).json()).total).toBe(0);
  }));
});

describe('the first run reads every proactive surface the console can set', () => {
  it('names the same surfaces as the console setting', () => {
    expect([...appProactiveSurfaceV1Schema.options].sort()).toEqual([...PROACTIVE_SURFACES].sort());
  });
  it('reads a run whose owner chose the app with an iMessage copy in the console', () => owner(async ({ storage, send, act }) => {
    storage.kv.put('proactive_surface_v1', 'app_imessage');
    expect(appOnboardingV1Schema.parse(await (await send('/app/v1/onboarding')).json()).channel).toEqual({ surface: 'app_imessage' });
    await act({ action: 'start' }); await act(agree);
    expect((await run(await act({ action: 'channel.set', surface: 'app_imessage' }))).channel).toEqual({ surface: 'app_imessage' });
  }));
});

describe('failures an operator can see', () => {
  const failures = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
  it('logs a fixed code, and no text, when a link code cannot be issued', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return owner(async ({ send, act }) => {
      await act({ action: 'start' }); await act(agree);
      const response = await send('/app/v1/onboarding/channel-link', { provider: 'whatsapp' });
      expect([response.status, await response.json()]).toEqual([503, { error: 'unavailable' }]);
      expect(failures(logged)).toEqual([{ hop: 'app_onboarding', ok: false, code: 'channel_link_issue' }]);
    }, { chat: { offered: async () => true, linked: async () => 'not_linked', issue: async () => { throw new Error('directory down for owner-name'); } } }).finally(() => logged.mockRestore());
  });
  it('logs a fixed code, and no text, when the health plane cannot be read', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return owner(async ({ act }) => {
      await act({ action: 'start' }); await act(agree);
      expect((await act({ action: 'health.connected' })).status).toBe(503);
      expect(failures(logged)).toEqual([{ hop: 'app_onboarding', ok: false, code: 'health_consent_list' }]);
    }, { rpc: async () => { throw new Error('directory down for owner-name'); } }).finally(() => logged.mockRestore());
  });
});

describe('onboarding summary routes', () => {
  const written = JSON.stringify({ summary: 'You keep mornings for training and want help fitting it around work.', questions: [{ text: 'Do you train before work on weekdays too?' }, { text: 'Who do you plan your week with?' }] });
  it('are not found where the host has no model, and refuse before the agreements', () => owner(async ({ send, act }) => {
    expect((await send('/app/v1/onboarding/summary')).status).toBe(404);
    expect((await send('/app/v1/onboarding/summary', { request_id: 'summary-0001' })).status).toBe(404);
    await act({ action: 'start' });
  }));
  it('write the summary from the owner\'s answers, replay it, keep an answer as the owner\'s and a question left for later as an open loop', async () => {
    const asked: string[] = [], opened: unknown[] = [];
    let builds = 0;
    await owner(async ({ storage, send, act }) => {
      expect(await (await send('/app/v1/onboarding/summary', { request_id: 'summary-0001' })).json()).toEqual({ error: 'agreements_required' });
      expect(asked).toEqual([]);
      await act({ action: 'start' });
      await act(agree);
      await send('/app/v1/onboarding/answers', { request_id: 'summary-answers-1', day: { shape: 'focus', own_words: 'Mornings are for training' } });
      expect(await (await send('/app/v1/onboarding/summary')).json()).toEqual({ state: 'none', summary: null, written_at: null, questions: [] });
      const first = await send('/app/v1/onboarding/summary', { request_id: 'summary-0001' });
      expect(first.status).toBe(200);
      const made = await first.json() as { summary: { summary: string; questions: { id: string; text: string; state: string }[] }; replayed: boolean };
      expect(made).toMatchObject({ replayed: false, summary: { state: 'ready', summary: 'You keep mornings for training and want help fitting it around work.' } });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain('Mornings are for training');
      // A repeat is the same summary, asking nothing.
      expect(await (await send('/app/v1/onboarding/summary', { request_id: 'summary-0001' })).json()).toMatchObject({ replayed: true, summary: made.summary });
      expect(asked).toHaveLength(1);
      const [train, plan] = made.summary.questions;
      const before = builds;
      const answered = await send('/app/v1/onboarding/summary/questions', { request_id: 'question-0001', question_id: train!.id, action: 'answer', text: 'Yes, at six.' });
      expect(await answered.json()).toEqual({ request_id: 'question-0001', question_id: train!.id, outcome: 'answered', replayed: false });
      expect(builds).toBe(before + 1);
      expect(claimStore(storage.sql).claims().map(claim => claim.text)).toContain('Answered a question at setup: "Yes, at six."');
      expect(await (await send('/app/v1/onboarding/summary/questions', { request_id: 'question-0002', question_id: plan!.id, action: 'defer' })).json()).toMatchObject({ outcome: 'deferred' });
      expect(opened).toEqual([{ title: 'Ask the owner when it fits, Waldo\'s question from setup (not the owner\'s words): "Who do you plan your week with?"', due: null }]);
      expect((await send('/app/v1/onboarding/summary/questions', { request_id: 'question-0003', question_id: plan!.id, action: 'answer', text: 'My partner.' })).status).toBe(409);
      expect((await send('/app/v1/onboarding/summary/questions', { request_id: 'question-0004', question_id: 'oq_unknown00', action: 'defer' })).status).toBe(404);
      expect(((await (await send('/app/v1/onboarding/summary')).json()) as { questions: { state: string }[] }).questions.map(question => question.state)).toEqual(['answered', 'deferred']);
    }, { summarise: async input => { asked.push(input); return written; }, loops: { open: args => { opened.push(args); return { id: 'o1', title: args.title, due: args.due ?? null, status: 'open', created_at: 0, closed_at: null }; } }, setupDone: () => { builds += 1; } });
  });
  it('a failed model call writes nothing and can be asked again under the same id; a summary with a reading is written (owner ruling, 1 December 2026)', async () => {
    let answer: string | Error = new Error('model down');
    await owner(async ({ send, act }) => {
      await act({ action: 'start' });
      await act(agree);
      expect(await (await send('/app/v1/onboarding/summary', { request_id: 'summary-0009' })).json()).toEqual({ error: 'unavailable' });
      answer = JSON.stringify({ summary: 'Your resting heart rate sits at 52 bpm.', questions: [] });
      const kept = await send('/app/v1/onboarding/summary', { request_id: 'summary-0009' });
      expect(kept.status).toBe(200);
      expect(JSON.stringify(await kept.json())).toContain('52 bpm');
    }, { summarise: async () => { if (answer instanceof Error) throw answer; return answer; }, loops: { open: () => { throw new Error('unused'); } } });
  });
  it('a call that does not answer within its budget is aborted, writes nothing and answers unavailable', async () => {
    let aborted = false;
    await owner(async ({ send, act }) => {
      await act({ action: 'start' });
      await act(agree);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = send('/app/v1/onboarding/summary', { request_id: 'summary-0010' });
        await vi.advanceTimersByTimeAsync(ONBOARDING_SUMMARY_BUDGET_MS);
        const late = await pending;
        expect([late.status, await late.json()]).toEqual([503, { error: 'unavailable' }]);
      } finally { vi.useRealTimers(); }
      expect(aborted).toBe(true);
      expect(await (await send('/app/v1/onboarding/summary')).json()).toMatchObject({ state: 'none' });
    }, { summarise: (_input, signal) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }), loops: { open: () => { throw new Error('unused'); } } });
  });
});

describe('onboarding follow-ups (revision 6)', () => {
  const summarise = async () => JSON.stringify({ summary: 'You keep mornings for focus.', questions: [{ text: 'Who do you plan your week with?' }] });
  const goalFake = () => {
    let held: string | null = null;
    return { set: (goal: { own_words: string } | null) => { held = goal?.own_words ?? null; }, held: () => held !== null, line: () => held };
  };

  it('a core answer asks for one background refresh, whatever else the request carries; an answer outside the core set asks for none', async () => {
    let refreshed = 0;
    await owner(async ({ send, act }) => {
      await act({ action: 'start' });
      await act(agree);
      await send('/app/v1/onboarding/answers', { request_id: 'core-answers-1', name: 'Asha' });
      expect(refreshed).toBe(0);
      await send('/app/v1/onboarding/answers', { request_id: 'core-answers-2', day: { shape: 'focus', own_words: 'Mornings are for deep work' }, slips: { picked: ['replies'], own_words: '' } });
      expect(refreshed).toBe(1);
      // A replayed request is the same answer: nothing more to think about.
      await send('/app/v1/onboarding/answers', { request_id: 'core-answers-2', day: { shape: 'focus', own_words: 'Mornings are for deep work' }, slips: { picked: ['replies'], own_words: '' } });
      expect(refreshed).toBe(1);
    }, { summarise, loops: { open: () => ({ id: 'l1' }) as never }, followUps: () => { refreshed += 1; } });
  });

  it('lists Waldo\'s open follow-ups, answers one on the questions route, and the way-out opens only once the core set is answered', async () => {
    const opened: string[] = [];
    let refreshed = 0;
    await owner(async ({ storage, send, act }) => {
      await act({ action: 'start' });
      await act(agree);
      expect(await (await send('/app/v1/onboarding/follow-ups')).json()).toEqual({ follow_ups: [], way_out: false });
      expect(await (await send('/app/v1/onboarding/follow-ups/way-out', { request_id: 'way-out-0001' })).json()).toEqual({ error: 'not_started' });
      await send('/app/v1/onboarding/answers', { request_id: 'core-answers-1', day: { shape: 'focus', own_words: 'Mornings are for deep work' } }, 'POST', 'onboarding=5');
      const claims = claimStore(storage.sql, work => storage.transactionSync(work));
      let ids = 0;
      const book = onboardingSummary(storage.sql, { now: () => 5_000, newId: () => `followup${ids++}`, transaction: work => storage.transactionSync(work), claims, loops: { open: () => ({ id: 'l0' }) as never } });
      storage.transactionSync(() => book.propose([{ item: 'rhythm', text: 'Deep work in the mornings — do meetings ever land there?', basis: 'answers' }], () => false));
      const listed = await (await send('/app/v1/onboarding/follow-ups')).json() as { follow_ups: { id: string; item: string; text: string; basis: string }[]; way_out: boolean };
      expect(listed).toMatchObject({ way_out: false, follow_ups: [{ item: 'rhythm', text: 'Deep work in the mornings — do meetings ever land there?', basis: 'answers' }] });
      const answered = await send('/app/v1/onboarding/summary/questions', { request_id: 'follow-answer-1', question_id: listed.follow_ups[0]!.id, action: 'answer', text: 'Sometimes on Mondays.' });
      expect(await answered.json()).toMatchObject({ outcome: 'answered' });
      expect(refreshed).toBe(2);
      expect(await (await send('/app/v1/onboarding/follow-ups')).json()).toEqual({ follow_ups: [], way_out: false });
      // The rest of the core set: the goal, what they want help with and what breaks a day.
      await send('/app/v1/onboarding/answers', { request_id: 'core-answers-2', goal: { own_words: 'Ship the book', by: null }, matters: { picked: ['schedule'], own_words: '' }, slips: { picked: ['replies'], own_words: '' } }, 'POST', 'onboarding=5');
      storage.transactionSync(() => book.propose([{ item: 'breaks', text: 'Replies slip — is it mail or chat that piles up?', basis: 'answers' }], () => false));
      expect(await (await send('/app/v1/onboarding/summary', { request_id: 'summary-0001' })).json()).toMatchObject({ replayed: false });
      expect(await (await send('/app/v1/onboarding/follow-ups')).json()).toMatchObject({ way_out: true });
      const out = await send('/app/v1/onboarding/follow-ups/way-out', { request_id: 'way-out-0002' });
      expect(await out.json()).toEqual({ request_id: 'way-out-0002', deferred: 2, replayed: false });
      expect(opened).toEqual([expect.stringContaining('Who do you plan your week with?'), expect.stringContaining('Replies slip — is it mail or chat that piles up?')]);
      expect(opened.every(title => title.includes('Waldo\'s question from setup (not the owner\'s words)'))).toBe(true);
      expect(await (await send('/app/v1/onboarding/follow-ups')).json()).toEqual({ follow_ups: [], way_out: true });
      expect(await (await send('/app/v1/onboarding/follow-ups/way-out', { request_id: 'way-out-0002' })).json()).toMatchObject({ deferred: 2, replayed: true });
    }, { summarise, goal: goalFake() as never, followUps: () => { refreshed += 1; }, loops: { open: (args: { title: string }) => { opened.push(args.title); return { id: `l${opened.length}` } as never; } } });
  });
});

// Each answer is sent as it is given, one field at a time, and refines what Waldo knows at once: the answer is in the owner's
// profile (their setup claims) when the request returns, it starts Waldo's background look, and the follow-up that look writes
// is written from everything said so far, never asking again what was already asked. Synthetic answers only.
describe('answers one at a time (onboarding revision 6)', () => {
  it('three answers sent one at a time: each refines the profile at once, and each next follow-up is written from it', async () => {
    let worker: ReturnType<typeof setupFollowUps> | undefined;
    const starts: Promise<unknown>[] = [], inputs: string[] = [];
    const summarise = async (input: string) => { inputs.push(input); return JSON.stringify({ summary: 'You keep mornings for focus.', questions: [] }); };
    await owner(async ({ storage, send, act }) => {
      const sql = storage.sql, transaction = <T,>(work: () => T) => storage.transactionSync(work);
      let n = 0;
      const at = Date.parse('2026-11-30T09:00:00Z');
      const claims = claimStore(sql, transaction), loops = loopBook(sql, { newId: () => `loop${n++}`, now: () => at });
      const book = jobBook(sql, { now: () => at, newId: () => (n += 1).toString(16).padStart(12, '0'), newToken: () => `tok-${n += 1}` });
      worker = setupFollowUps({ sql, book: () => book, claims, loops, goal: () => null, healthMemory: () => false, now: () => at,
        newId: () => `fu${n++}abcdefgh`, transaction, wake: async () => undefined, log: () => undefined, ready: () => undefined });
      const jobs = () => sql.exec<{ id: string }>('SELECT id FROM task_jobs WHERE origin = ? ORDER BY created_at', SETUP_FOLLOW_UPS_ORIGIN).toArray().map(row => book.get(row.id)!);
      const result = (proposals: unknown[]) => ({ status: 'done', summary: 'Thought about it.', findings: [], proposals, left: [] }) as unknown as TaskResult;
      const follow = (item: string, text: string) => ({ tool: SETUP_FOLLOW_UP_PROPOSAL, why: 'narrows their answer', args: { item, text, basis: 'answers' } });
      await act({ action: 'start' });
      await act(agree);
      const rounds = [
        { body: { matters: { picked: ['schedule'], own_words: 'Too many meetings' } }, words: 'Too many meetings', item: 'help', next: 'Which of those meetings could go first?' },
        { body: { day: { shape: 'focus', own_words: 'Mornings are for deep work' } }, words: 'Mornings are for deep work', item: 'rhythm', next: 'Do meetings ever land in your mornings?' },
        { body: { slips: { picked: ['replies'], own_words: 'Invoices too' } }, words: 'Invoices too', item: 'breaks', next: 'Which invoices slip most?' },
      ];
      for (const [index, round] of rounds.entries()) {
        expect((await send('/app/v1/onboarding/answers', { request_id: `one-at-a-time-${index}`, ...round.body }, 'POST', 'approvals=4,onboarding=6')).status).toBe(200);
        await Promise.all(starts);
        // The profile holds the answer the moment it is given.
        expect(claims.claims().map(claim => claim.text).join('\n')).toContain(round.words);
        // One look per answer, read from everything said so far and every follow-up already asked.
        expect(jobs()).toHaveLength(index + 1);
        const job = jobs().at(-1)!;
        const brief = worker!.brief(job);
        for (const said of rounds.slice(0, index + 1)) expect(brief).toContain(said.words);
        for (const asked of rounds.slice(0, index)) expect(brief).toContain(asked.next);
        book.cancel(job.id, 'owner');
        await worker!.applier.apply(job, result([follow(round.item, round.next)]), { trace: 't', current: async () => undefined, settle: () => {} });
        const listed = await (await send('/app/v1/onboarding/follow-ups')).json() as { follow_ups: { item: string; text: string }[] };
        expect(listed.follow_ups.map(followUp => followUp.text)).toEqual(rounds.slice(0, index + 1).map(said => said.next));
      }
      // The summary, written after, is told every question already asked, so it never asks one again.
      await send('/app/v1/onboarding/summary', { request_id: 'summary-after-follow-ups' });
      for (const round of rounds) expect(inputs.at(-1)).toContain(round.next);
    }, { summarise, loops: { open: () => ({ id: 'l1' }) as never }, followUps: () => { starts.push(worker!.start()); } });
  });
});

describe('the meals answer (onboarding revision 6)', () => {
  it('is kept as the owner\'s own words, refused below revision 6, and cleared with null', () => owner(async ({ storage, send, act }) => {
    await act({ action: 'start' }); await act(agree);
    const said = 'I log lunch in an app, nothing else';
    const early = await send('/app/v1/onboarding/answers', { request_id: 'meals-answer-0', meals: { own_words: said } }, 'POST', 'approvals=4,onboarding=5');
    expect(early.status).toBe(400);
    const kept = await send('/app/v1/onboarding/answers', { request_id: 'meals-answer-1', meals: { own_words: said } }, 'POST', 'approvals=4,onboarding=6');
    expect(await kept.json()).toMatchObject({ held: { meals: true } });
    const facts = () => claimStore(storage.sql).claims().filter(claim => claim.source_ref === 'owner, first run: meals').map(claim => claim.text);
    expect(facts()).toHaveLength(1);
    expect(facts()[0]).toContain(`"${said}"`);
    const cleared = await send('/app/v1/onboarding/answers', { request_id: 'meals-answer-2', meals: null }, 'POST', 'approvals=4,onboarding=6');
    expect(await cleared.json()).toMatchObject({ held: { meals: false } });
    expect(facts()).toEqual([]);
  }));
});

describe('the goal reaches the summary', () => {
  it('a goal given as an answer is in what the summary call reads, in the owner\'s words', async () => {
    const inputs: string[] = [];
    let held: string | null = null;
    const goal = { set: (value: { own_words: string; by: string | null } | null) => { held = value ? `Working toward, in their own words: "${value.own_words}"${value.by ? `, by ${value.by}` : ''}.` : null; },
      held: () => held !== null, line: () => held };
    await owner(async ({ send, act }) => {
      await act({ action: 'start' }); await act(agree);
      await send('/app/v1/onboarding/answers', { request_id: 'goal-summary-0', goal: { own_words: 'Run a half marathon', by: '2027-03-14' } }, 'POST', 'approvals=4,onboarding=6');
      await send('/app/v1/onboarding/summary', { request_id: 'goal-summary-1' });
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toContain('[goal] Working toward, in their own words: "Run a half marathon", by 2027-03-14.');
    }, { goal: goal as never, loops: { open: () => ({ id: 'l1' }) as never },
      summarise: async (input: string) => { inputs.push(input); return JSON.stringify({ summary: 'You are training for a half marathon.', questions: [] }); } });
  });
});

// The owner's memory or notes file (onboarding revision 7): staged on the chat upload route, then named here. It is kept whole
// as their own upload and announced to the loop as one memory_import fact pointing at read_import; the file's words never
// travel in the fact. Synthetic text only.
describe('a memory or notes file (onboarding revision 7)', () => {
  const NOTES = `# About me\n\n${'I keep mornings for deep work and train in the evenings.\n\n'.repeat(4000)}`;
  const setup = (kept: KeptUpload = { status: 'saved', path: 'uploads/ab12cd34/about-me.md', file_id: 'file-1', revision: 1 }) => {
    const keeps: KeepFile[] = [], facts: InboxFactInput[] = [];
    return { keeps, facts, fakes: { keepUpload: async (file: KeepFile) => { keeps.push(file); return kept; }, appendFacts: async (inputs: readonly InboxFactInput[]) => { facts.push(...inputs); return inputs.length; } } };
  };
  const stage = (storage: DurableObjectStorage, name: string, mime: string, text = NOTES) => {
    const staged = stageAppUpload(storage, { owner: 'owner-name', kind: 'file', mime, name, data: new TextEncoder().encode(text) }, 1_000);
    if (staged === 'capacity') throw new Error('no room');
    return staged.id;
  };

  it('keeps the whole file as the owner\'s upload, appends one fact that points at it, and answers the same for a retry', async () => {
    const { keeps, facts, fakes } = setup();
    await owner(async ({ storage, send, act }) => {
      await act({ action: 'start' }); await act(agree);
      const id = stage(storage, 'about-me.md', 'text/markdown');
      const first = await send('/app/v1/onboarding/memory-files', { request_id: 'memory-file-1', upload_id: id });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ request_id: 'memory-file-1', file_id: 'file-1', revision: 1, replayed: false });
      expect(keeps).toHaveLength(1);
      expect(new TextDecoder().decode(keeps[0]!.bytes)).toBe(NOTES);
      expect(keeps[0]).toMatchObject({ filename: 'about-me.md', mime: 'text/markdown' });
      expect(facts).toHaveLength(1);
      expect(facts[0]!.body).toMatchObject({ kind: 'onboarding', source: 'memory_import', event: 'page' });
      expect(JSON.stringify(facts[0])).toContain('read_import');
      expect(JSON.stringify(facts[0])).toContain('file-1');
      expect(JSON.stringify(facts[0])).not.toContain('deep work');
      // The staged copy goes once the file is kept.
      expect(() => readAppUpload(storage.kv, id)).toThrow();
      const again = await send('/app/v1/onboarding/memory-files', { request_id: 'memory-file-1', upload_id: id });
      expect(await again.json()).toEqual({ request_id: 'memory-file-1', file_id: 'file-1', revision: 1, replayed: true });
      expect(keeps).toHaveLength(1);
      expect(facts).toHaveLength(1);
    }, fakes);
  });

  it('says what the file is: ChatGPT or Claude memory, or the owner\'s notes by default; a .txt named file is text whatever its type', async () => {
    const { facts, fakes } = setup();
    await owner(async ({ storage, send, act }) => {
      await act({ action: 'start' }); await act(agree);
      expect((await send('/app/v1/onboarding/memory-files', { request_id: 'memory-file-2', upload_id: stage(storage, 'memory.txt', 'application/octet-stream', 'Prefers short replies.'), source: 'chatgpt' })).status).toBe(200);
      expect(JSON.stringify(facts[0])).toContain('source chatgpt');
    }, fakes);
  });

  it('refuses before the agreements, a file that is not text, an upload that is not waiting, and says when the file or workspace is too big', async () => {
    const { keeps, fakes } = setup();
    await owner(async ({ storage, send, act }) => {
      const id = stage(storage, 'about-me.md', 'text/markdown');
      const early = await send('/app/v1/onboarding/memory-files', { request_id: 'memory-file-3', upload_id: id });
      expect([early.status, (await early.json() as { error: string }).error]).toEqual([409, 'agreements_required']);
      await act({ action: 'start' }); await act(agree);
      const photo = stage(storage, 'face.png', 'image/png', 'not really an image');
      const refused = await send('/app/v1/onboarding/memory-files', { request_id: 'memory-file-4', upload_id: photo });
      expect([refused.status, (await refused.json() as { error: string }).error]).toEqual([415, 'unsupported_type']);
      expect(readAppUpload(storage.kv, photo).length).toBeGreaterThan(0);
      const missing = await send('/app/v1/onboarding/memory-files', { request_id: 'memory-file-5', upload_id: 'up_' + 'Z'.repeat(22) });
      expect([missing.status, (await missing.json() as { error: string }).error]).toEqual([404, 'not_found']);
      expect(keeps).toHaveLength(0);
    }, fakes);
    for (const [status, code, error] of [['too_large', 413, 'too_large'], ['workspace_full', 507, 'workspace_full'], ['not_saved', 503, 'unavailable']] as const) {
      const failing = setup({ status });
      await owner(async ({ storage, send, act }) => {
        await act({ action: 'start' }); await act(agree);
        const id = stage(storage, 'about-me.md', 'text/markdown');
        const answer = await send('/app/v1/onboarding/memory-files', { request_id: 'memory-file-6', upload_id: id });
        expect([answer.status, (await answer.json() as { error: string }).error]).toEqual([code, error]);
        expect(failing.facts).toHaveLength(0);
        // A file that was not kept stays staged, so the owner can retry it before it expires.
        expect(readAppUpload(storage.kv, id).length).toBeGreaterThan(0);
      }, failing.fakes);
    }
  });

  it('is not there when this server cannot keep files', () => owner(async ({ storage, send, act }) => {
    await act({ action: 'start' }); await act(agree);
    const answer = await send('/app/v1/onboarding/memory-files', { request_id: 'memory-file-7', upload_id: stage(storage, 'about-me.md', 'text/markdown') });
    expect(answer.status).toBe(404);
  }));
});

// Memory pasted in place (onboarding revision 8): the text goes the memory-file way, kept whole as the owner's upload with one
// fact that wakes a run to read it; the answer says only that it was received. Synthetic text only.
describe('memory pasted in place (onboarding revision 8)', () => {
  const PASTED = `## About me\n\n${'I run a small design studio in Pune and keep mornings for deep work.\n\n'.repeat(3000)}`;
  const setup = (kept: KeptUpload = { status: 'saved', path: 'uploads/ab12cd34/chatgpt-memory.md', file_id: 'file-9', revision: 1 }) => {
    const keeps: KeepFile[] = [], facts: InboxFactInput[] = [];
    return { keeps, facts, fakes: { keepUpload: async (file: KeepFile) => { keeps.push(file); return kept; }, appendFacts: async (inputs: readonly InboxFactInput[]) => { facts.push(...inputs); return inputs.length; } } };
  };

  it('keeps the whole paste as the owner\'s file, wakes a run with one fact that points at it, and answers received with its id', async () => {
    const { keeps, facts, fakes } = setup();
    await owner(async ({ send, act }) => {
      expect(await (await send('/app/v1/memory/import')).json()).toEqual({ version: 1, available: true });
      await act({ action: 'start' }); await act(agree);
      const first = await send('/app/v1/memory/import', { request_id: 'paste-0001', source: 'chatgpt', text: PASTED });
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ request_id: 'paste-0001', status: 'received', import_id: 'file-9:1', replayed: false });
      expect(keeps).toHaveLength(1);
      expect(new TextDecoder().decode(keeps[0]!.bytes)).toBe(PASTED.trim());
      expect(keeps[0]).toMatchObject({ filename: 'chatgpt-memory.md', mime: 'text/markdown', key: 'memory-import:paste-0001' });
      expect(facts).toHaveLength(1);
      expect(facts[0]!.body).toMatchObject({ kind: 'onboarding', source: 'memory_import', event: 'page' });
      expect(JSON.stringify(facts[0])).toContain('read_import (source chatgpt, file_id file-9, revision 1)');
      expect(JSON.stringify(facts[0])).not.toContain('design studio');
      const again = await send('/app/v1/memory/import', { request_id: 'paste-0001', source: 'chatgpt', text: PASTED });
      expect(await again.json()).toEqual({ request_id: 'paste-0001', status: 'received', import_id: 'file-9:1', replayed: true });
      expect([keeps.length, facts.length]).toEqual([1, 1]);
      expect((await send('/app/v1/memory/import', { request_id: 'paste-0001', source: 'claude', text: PASTED })).status).toBe(409);
    }, fakes);
  });

  it('refuses before the agreements and says when the paste or the workspace is too big; without kept files it is not there', async () => {
    const { keeps, fakes } = setup();
    await owner(async ({ send, act }) => {
      const early = await send('/app/v1/memory/import', { request_id: 'paste-0002', text: 'Prefers short replies.' });
      expect([early.status, (await early.json() as { error: string }).error]).toEqual([409, 'agreements_required']);
      await act({ action: 'start' }); await act(agree);
      expect((await send('/app/v1/memory/import', { request_id: 'paste-0003', text: '   ' })).status).toBe(400);
      expect(keeps).toHaveLength(0);
    }, fakes);
    for (const [status, code, error] of [['too_large', 413, 'too_large'], ['workspace_full', 507, 'workspace_full']] as const) {
      const failing = setup({ status });
      await owner(async ({ send, act }) => {
        await act({ action: 'start' }); await act(agree);
        const answer = await send('/app/v1/memory/import', { request_id: 'paste-0004', text: 'Prefers short replies.' });
        expect([answer.status, (await answer.json() as { error: string }).error]).toEqual([code, error]);
        expect(failing.facts).toHaveLength(0);
      }, failing.fakes);
    }
    await owner(async ({ send, act }) => {
      expect(await (await send('/app/v1/memory/import')).json()).toEqual({ version: 1, available: false });
      await act({ action: 'start' }); await act(agree);
      expect((await send('/app/v1/memory/import', { request_id: 'paste-0005', text: 'Prefers short replies.' })).status).toBe(404);
    });
  });
});
