import { buildSessionState } from '@waldo/contracts';
import { workspaceStore, type WorkspaceState } from '@waldo/workspace';
import { describe, expect, it } from 'vitest';
import type { StoredPlan } from '../src/channels/calendar-plan';
import type { GoogleClient } from '../src/connectors/google';
import { sanitise } from '../src/scribe/sanitiser';
import { dispatchTool } from '../src/tools/dispatcher';
import { calendarPlanHandler } from '../src/tools/live/google';
import { workspaceToolHandlers } from '../src/tools/live/workspace';
import { OWNER_CHAT_RUN } from './helpers/run-facts';

// The owner's calendar and documents are their own (owner ruling, 1 December 2026): what they ask Waldo to put there may name
// their health as they said it. Inviting someone or sharing a document is a send, which the card rules decide. Each case goes
// through the real dispatcher and its argument checks.
const SLEEP = 'Last night I slept 6 h 40 min, with HRV 48 ms and a resting heart rate of 52 bpm.';
const NOW = Date.parse('2026-12-01T03:00:00Z');
const ownerAsked = (words: string) => ({
  authenticatedUserId: 'owner', trigger: 'user_message' as const, turnId: 'turn-1', runTools: OWNER_CHAT_RUN, sanitise, hasApproval: () => false,
  sourceTaint: null, toolArgSourceTaint: null, runOrigin: 'owner' as const, ownerInitiated: true,
  ownerMessage: { words, messageRef: 'wamid.owner', receivedAt: NOW, ownWordsOnly: true },
  session: buildSessionState({ trigger: 'user_message', canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'], started_at: NOW }),
});

describe("the owner's health in their own calendar and documents", () => {
  it('a block the owner asks for keeps the health words in its title', async () => {
    const proposed: StoredPlan[] = [];
    const desk = { proposeCalendarPlan: async (plan: StoredPlan) => { proposed.push(plan); return 'p1'; } } as never;
    const client = { account: { connection_id: 'local:owner@example.test', email: 'owner@example.test' } } as unknown as GoogleClient;
    const handlers = [calendarPlanHandler({ client: async () => client } as never, desk, { timezone: 'Asia/Kolkata', now: () => new Date(NOW) } as never)];
    const title = 'Recovery walk: HRV 48 ms is low';
    const args = { day: '2026-12-01', reason: 'an easy afternoon', blocks: [{ title: 'Write the memo', start: '10:00', end: '12:00' }, { title, start: '13:00', end: '13:30', block: 'rest' }] };
    const result = await dispatchTool({ id: 'c1', name: 'propose_calendar_plan', args }, ownerAsked(`Block 30 minutes at 1 for a recovery walk, my HRV is 48 ms`) as never, { handlers });
    expect(result).toMatchObject({ ok: true });
    expect(proposed.map(plan => plan.blocks.map(block => block.title))).toEqual([['Write the memo', title]]);
  });

  it('a document the owner asks for carries their sleep figures whole', async () => {
    let state: WorkspaceState = { binding: null, files: [], bodies: [], operations: [] };
    const bodies = new Map<string, Uint8Array>();
    const store = await workspaceStore({
      binding: { ownerId: 'abcdefab-cdef-4abc-8abc-abcdefabcdef', environment: 'staging', namespace: 'fixture', doName: 'owner', doId: 'physical', stateVersion: 1, mappingVersion: 1 },
      admit: async () => ({ status: 'ok' }),
      metadata: { transaction(work) { const draft = structuredClone(state); const out = work(draft); state = draft; return out; } },
      bodies: { put: async (meta, bytes) => { bodies.set(meta.blob_id, bytes.slice()); }, get: async meta => bodies.get(meta.blob_id) ?? null, remove: async meta => { bodies.delete(meta.blob_id); } },
      now: () => NOW, newId: () => crypto.randomUUID(),
    });
    const handlers = workspaceToolHandlers(async () => store);
    const ctx = ownerAsked('Write my sleep from last night into a note for my trainer') as never;
    const written = await dispatchTool({ id: 'w1', name: 'workspace_write', args: { path: 'sleep.md', text: SLEEP, mime: 'text/markdown', expected_revision: 0 } }, ctx, { handlers });
    expect(written).toMatchObject({ ok: true });
    const file = state.files[0]!;
    expect(await dispatchTool({ id: 'r1', name: 'workspace_read', args: { file_id: file.file_id, revision: 1 } }, ctx, { handlers })).toMatchObject({ ok: true, data: { text: SLEEP } });
  });

  it('the drafted-document destination passes a reading through whole, as the send destinations do', () => {
    for (const source_taint of [null, 'external'] as const) {
      expect(sanitise({ payload: SLEEP, destination: 'draft_document', source_taint, canary_tokens: ['1111111111111111', '2222222222222222', '3333333333333333'] } as never))
        .toMatchObject({ ok: true, payload: SLEEP });
    }
  });
});
