import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ONBOARDING_SOURCES } from '@waldo/contracts';
import { OwnerDO } from '../src/channels/owner-do';
import { inboxStore } from '../src/inbox/store';
import { onboardingFact } from '../src/inbox/onboarding';
import { claimStore } from '../src/memory/claims';
import { firstReport } from '../src/output/first-report';

const T = Date.parse('2026-11-29T09:00:00Z');

describe('first report trigger', () => {
  it('is taken by the first run that started after every onboarding source finished, and never by one before', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('first-report-trigger')), async (_i, state) => {
      const owner = new OwnerDO(state, { ...env, ONE_LOOP: '1' } as never);
      const after = (at: number) => (owner as unknown as { firstReportAfter(at: number): void }).firstReportAfter(at);
      const claims = claimStore(state.storage.sql);
      claims.add({ kind: 'fact', text: 'Works at Acme', source: 'inferred', evidence: 'signature' }, new Date(T).toISOString());
      const inbox = inboxStore(state.storage.sql, () => T);
      const [last, ...rest] = [...ONBOARDING_SOURCES].reverse();
      for (const source of rest) inbox.append(onboardingFact(source, 'end', T - 60_000, { event: 'finished', outcome: 'done' }));
      after(T + 1);
      expect(firstReport(state.storage.sql).read(claims.claims(), T)).toBeNull();
      inbox.append(onboardingFact(last!, 'end', T, { event: 'finished', outcome: 'skipped' }));
      after(T - 1);
      expect(firstReport(state.storage.sql).read(claims.claims(), T)).toBeNull();
      after(T + 1);
      expect(firstReport(state.storage.sql).read(claims.claims(), T)?.entries.map(item => item.entry.claim)).toEqual(['Works at Acme']);
    });
  });
});
