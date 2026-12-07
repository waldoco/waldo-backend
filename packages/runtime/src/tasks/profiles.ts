import type { ToolName } from '@waldo/contracts';
import { TOOL_REPLAY_CLASS } from '../hooks/tool-replay-class';
import { EGRESS_READ_TOOLS } from '../tools/records';
export { EGRESS_READ_TOOLS };
import { isMachine, MACHINE_ORIGIN, type JobRow } from './jobs';
import { MACHINE_READER, TASK_PROFILE_SPECS } from './profile-tools';
export { holdsPrivateAndEgress, MACHINE_READER, TASK_PROFILE_SPECS, type ProfileSpec } from './profile-tools';

// The owner look-up's worker: the one machine job with egress reads. It holds no private read (no mail, calendar, memory or
// health), and its brief holds no time zone, so the only owner data it can carry out in a query is the name and address the
// owner agreed to be searched by. Its web search is the owner's without a location (lookupToolHandlers in the owner object),
// so the search provider is sent no country either. It writes nothing but unconfirmed findings, each grounded in a page this
// attempt read.
export const LOOKUP_READER: readonly ToolName[] = ['list_owner_findings', 'web_search', 'browse_page', 'record_owner_finding', 'read_tool_output'];
export const LOOKUP_ORIGIN = `${MACHINE_ORIGIN}owner_lookup`;
// The health intake's worker (onboarding/health-intake.ts): the turn-only health reads and nothing else, so it holds no way
// out and no other private read.
export const HEALTH_INTAKE_READER: readonly ToolName[] = ['query_health', 'get_health_baselines'];
export const HEALTH_INTAKE_ORIGIN = `${MACHINE_ORIGIN}health_intake`;
// The memory workers' reader (owner ruling, 30 November 2026): the weekly review, the nightly passes and the constellation
// join read what Waldo knows and check it against the sources (mail with its files, both calendars, health under the owner's
// consent) before they strengthen or retire a claim. No write, send, approve or way out: what they learn comes back as a
// proposal the brain applies.
export const MEMORY_READER: readonly ToolName[] = [
  'read_memory', 'read_tool_output', 'get_communication', 'search_communication', 'read_thread', 'read_mail_attachment',
  'query_calendar', 'query_phone_calendar', 'query_health', 'get_health_baselines',
];
export const WEEKLY_REVIEW_ORIGIN = `${MACHINE_ORIGIN}weekly_review`;
// The weekly review's worker (memory/weekly-review.ts): once a week it reasons across every source the owner shares, so it
// holds every read in the catalogue (a read added later reaches it too), each still gated per call by its own consent, less
// the reads whose arguments leave the account (EGRESS_READ_TOOLS) and what is not a worker's: the run's own controls and
// delegation, an ask to the phone, and the owner's location points, which reach a model only in the owner's own turn
// (tools/live/location.ts). Like every memory worker it has no write, send, approve or way out; its week and the inventory
// of what exists are in its brief.
const NOT_A_WORKER_READ: ReadonlySet<ToolName> = new Set(['end_run', 'check_task', 'delegate_task', 'flag_stranger_content', 'search_tools', 'search_mcp_tools', 'request_phone_sync', 'get_location_history']);
export const WEEKLY_REVIEW_READER: readonly ToolName[] = (Object.keys(TOOL_REPLAY_CLASS) as ToolName[])
  .filter(name => TOOL_REPLAY_CLASS[name].replay === 'safe_read' && !EGRESS_READ_TOOLS.includes(name) && !NOT_A_WORKER_READ.has(name));
// The join's worker (memory/constellation-join.ts) reads the same way: its spots are in its brief at each attempt.
export const CONSTELLATION_JOIN_ORIGIN = `${MACHINE_ORIGIN}constellation_join`;
// So does the nightly memory pass (memory/memory-pass.ts): the day's turns are in its brief at each attempt.
export const MEMORY_PASS_ORIGIN = `${MACHINE_ORIGIN}memory_pass`;
// And the night's read of mail and calendar (memory/memory-sources.ts): the facts are in its brief at each attempt.
export const MEMORY_SOURCES_ORIGIN = `${MACHINE_ORIGIN}memory_sources`;
// Waldo's onboarding follow-ups (onboarding/follow-ups.ts): the setup answers are in its brief at each attempt, and it reads
// the owner's mail, calendar, health and memory with the machine reader's private reads, with no way out.
export const SETUP_FOLLOW_UPS_ORIGIN = `${MACHINE_ORIGIN}setup_follow_ups`;
// The browser host serves one active run scope per owner, so these run in the brain's serial lane under the job's scope.
export const BROWSER_TOOLS: ReadonlySet<ToolName> = new Set(['browse_page', 'browse_act']);

// The worker's own tool that hands its result to Waldo. It runs in the worker and changes nothing outside it.
export const FINISH_TASK = 'finish_task';

// Tools whose effect cannot be told apart from a crash (TOOL_REPLAY_CLASS): a resumed attempt must not run one again
// blind. A job that crashed after starting one parks with that effect named as uncertain.
export const unreplayable = (name: string): boolean => {
  if (name === FINISH_TASK) return false;
  const row = TOOL_REPLAY_CLASS[name as ToolName];
  return row === undefined || (row.replay !== 'safe_read' && row.replay !== 'provider_idempotent');
};

// The tools a job's worker may call: its profile's, or the machine reader's for a job the brain started itself. A worker that
// read outside text keeps the web (owner ruling, 2 December 2026): the way out is refused only for the model's malicious-intent
// flag, credentials and canaries, and the dispatcher's per-call checks.
export const jobTools = (row: Pick<JobRow, 'profile' | 'origin' | 'brief_json' | 'checkpoint_json'>): readonly ToolName[] => {
  if (row.origin === LOOKUP_ORIGIN) return LOOKUP_READER;
  if (row.origin === HEALTH_INTAKE_ORIGIN) return HEALTH_INTAKE_READER;
  if (row.origin === WEEKLY_REVIEW_ORIGIN) return WEEKLY_REVIEW_READER;
  if (row.origin === CONSTELLATION_JOIN_ORIGIN || row.origin === MEMORY_PASS_ORIGIN || row.origin === MEMORY_SOURCES_ORIGIN) return MEMORY_READER;
  if (isMachine(row)) return MACHINE_READER;
  if (row.profile === null) return [];
  const tools = TASK_PROFILE_SPECS[row.profile].tools;
  // Every task's worker may flag stranger content it reads as malicious (tasks/brain.ts jobFlag).
  return [...tools, 'flag_stranger_content'];
};
