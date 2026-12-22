import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { memoryControl } from '../src/channels/dashboard-memory-actions';
import { claimStore, MEMORY_HEADER, QUIET_NOTE, turnMemoryPrompt } from '../src/memory/claims';

// A claim the owner asked Waldo to bring up less: the memory header names the mark only where a marked line is shown.
const AT = '2026-10-04T00:00:00.000Z';
const owned = (text: string) => ({ kind: 'routine', text, source: 'stated', evidence: text, origin: 'owner', source_ref: 'owner, synthetic' });

describe('the memory header', () => {
  it('is the same text as before the mark existed unless a marked line is shown', () => runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('quiet-header')), async (_instance, state) => {
    const memory = claimStore(state.storage.sql);
    memory.add({ ...owned('Practises Portuguese most evenings'), verification_status: 'owner-grounded' } as never, AT);
    memory.ownerGround(memory.claims()[0]!.id, AT, 'owner, synthetic');
    expect(turnMemoryPrompt(memory, '').startsWith(`${MEMORY_HEADER}\n`)).toBe(true);
    expect(turnMemoryPrompt(memory, '')).not.toContain(QUIET_NOTE);
    memory.bringUpLess(memory.claims()[0]!.id, AT, true);
    expect(turnMemoryPrompt(memory, '').startsWith(`${MEMORY_HEADER} ${QUIET_NOTE}\n`)).toBe(true);
  }));
});

describe('the console', () => {
  it('lists the quiet actions it registers, for the claim in its current state', () => {
    const claim = { id: 4, kind: 'fact', text: 'x', source: 'stated', evidence: 'e', origin: 'owner', status: 'active', seen_count: 1, last_seen_at: AT, pinned: null, area: null, bring_up_less_at: null };
    const view = (row: object) => ({ spots: [row], forgettingSpots: [], nodes: [], retiredSpots: [], statements: [] }) as never;
    expect(memoryControl(view(claim), 's', 's:claim:4')!.actions).toContain('spot.quiet');
    expect(memoryControl(view({ ...claim, bring_up_less_at: AT }), 's', 's:claim:4')!.actions).toContain('spot.unquiet');
  });
});
