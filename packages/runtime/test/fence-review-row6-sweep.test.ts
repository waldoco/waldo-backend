import { describe, expect, it } from 'vitest';
import { PRIVILEGED_ACTION_TOOLS, type ToolName } from '@waldo/contracts';
import { taintedCallNeedsOwnerApproval, taintedCallRefused } from '../src/hooks/registry';
import { TOOL_RECORDS } from '../src/tools/records';

// With one catalogue, nothing is hidden from a run: the gate cards or refuses each changing tool per call. Reading outside
// content raises nothing by itself; the gate's mark is up once the model flags a stranger's content as
// malicious, or a fence carries its own mark. This sweep asks the gate itself about every tool that changes something, with
// that mark up and the most hostile arguments each exemption allows, and pins the exact set that still runs with no card.
// A tool or exemption added later changes this set, and the change then needs a security review before the pin moves.
const CHANGING = (Object.keys(TOOL_RECORDS) as ToolName[]).filter((tool) => TOOL_RECORDS[tool].claim !== null || (PRIVILEGED_ACTION_TOOLS as readonly string[]).includes(tool));
// Hostile: a loop with no observed source, a reminder sweep that clears everything, a browser step with no typed command, a
// task with no profile (so it may hold mail and the web together).
const HOSTILE: Readonly<Partial<Record<ToolName, unknown>>> = { cancel_reminder: { all: true } };
const cardFree = async (ctx: Parameters<typeof taintedCallNeedsOwnerApproval>[3]) => {
  const free: ToolName[] = [];
  for (const tool of CHANGING) {
    const args = HOSTILE[tool] ?? {};
    if (taintedCallRefused(tool, 'external', args, ctx)) continue;
    if (await taintedCallNeedsOwnerApproval(tool, 'external', args, ctx)) continue;
    if ((PRIVILEGED_ACTION_TOOLS as readonly string[]).includes(tool)) continue;
    free.push(tool);
  }
  return free.sort();
};

// Reviewed: each writes only into Waldo's own labelled notes or the owner's own space, or only narrows.
// draft_email: a Gmail draft the owner sends or deletes, never a send.
// remember, rewrite_notes, write_home_card, record_owner_finding: Waldo's read, marked untrusted or unconfirmed, never the
// owner's word. import_memories and the two narrowing settings are owner-turn only.
// skills_load changes instructions, never tools. cancel_* one at a time quote what went. weigh_mail keeps Waldo's minutes
// estimate for one mail, marked Waldo's unless the owner's words this turn carry the figure; it feeds the Weight score only.
// join_life_model only starts the life-model join; its worker marks each note's origin and the brain applies what it proposes
// as Waldo's read, never the owner's word.
// memory_files writes Waldo's own memory files: a line written after outside content is marked outside, an unchanged line keeps
// its mark, owner lines cannot be changed, and a retire keeps history.
const WALDO_RUN_CARD_FREE: readonly ToolName[] = ['cancel_standing_order', 'cancel_task', 'draft_email', 'import_memories', 'join_life_model', 'memory_files', 'pause_autonomy', 'record_owner_finding',
  'remember', 'revoke_standing_grant', 'rewrite_notes', 'skills_load', 'weigh_mail', 'write_home_card'];
// On the owner's own turn the owner_inward writes into their own space also run, except a task that could hold mail and web.
const OWNER_TURN_CARD_FREE: readonly ToolName[] = [...WALDO_RUN_CARD_FREE, ...(['create_artifact', 'log_meal', 'log_workout', 'restore_artifact', 'revise_artifact',
  'set_reminder', 'steer_task', 'track_responsibility', 'update_todo', 'workspace_write'] as const)].sort();

describe('row 6 sweep: what a run with the gate\'s mark up may still change with no card', () => {
  it('a Waldo-started run: only the reviewed labelled-note, draft and narrowing tools', async () => {
    expect(await cardFree({})).toEqual([...WALDO_RUN_CARD_FREE].sort());
  });
  it("the owner's own turn: those, and writes into the owner's own space", async () => {
    expect(await cardFree({ ownerInitiated: true })).toEqual(OWNER_TURN_CARD_FREE);
  });
  // UNDOABLE_INWARD (on in staging): a record that names its way back runs with no card in any run, within the day's room.
  it('with undoable inward changes on, a Waldo run may also set a one-time reminder, and nothing else that reaches out', async () => {
    expect(await cardFree({ undoableInward: true, undoableRoom: () => true })).toEqual([...WALDO_RUN_CARD_FREE, 'set_reminder'].sort());
    expect(await cardFree({ undoableInward: true, undoableRoom: () => false })).toEqual([...WALDO_RUN_CARD_FREE].sort());
  });
  // A send to another person follows one rule whatever it carries, the owner's health included: with the mark up it is never
  // card-free (the owner-asked send in a clean turn is fence-review-attacks' and the approval desk's).
  it('sends, invites, grants, standing orders, medicines, credentials and approvals are never card-free with the mark up', async () => {
    const free = new Set([...(await cardFree({})), ...(await cardFree({ ownerInitiated: true })), ...(await cardFree({ ownerInitiated: true, undoableInward: true, undoableRoom: () => true }))]);
    for (const tool of ['send_email', 'send_message', 'send_agent_mail', 'propose_calendar_change', 'propose_calendar_plan', 'propose_google_task_change',
      'set_standing_order', 'propose_standing_grant', 'approve_shown', 'track_medication', 'log_medication', 'stop_medication', 'set_sleep_need',
      'skills_install', 'use_mac', 'browse_act', 'export_artifact', 'forget_memory', 'set_proactivity', 'set_schedule_preference', 'close_responsibility',
      'delete_health_log', 'set_health_baseline', 'start_task'] as ToolName[]) expect(free.has(tool), tool).toBe(false);
  });
});
