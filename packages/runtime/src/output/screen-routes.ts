import { healthDepartment } from '../memory/claims';
import { appFeelTapRequestV1Schema, appFeelTapResultV1Schema, appPauseRequestV1Schema, appPauseStateV1Schema, appKnowsEditRequestV1Schema, appKnowsHistoryV1Schema, appKnowsPageV1Schema, appOnboardingProgressV1Schema, appSkillEditRequestV1Schema, appSkillsPageV1Schema } from '../../../contracts/src/app/screens';
import { appRunningPageV1Schema, appRunningStopRequestV1Schema } from '../../../contracts/src/app/activity';
import type { SourceProgress } from '../inbox/onboarding';
import { healthHistoryProgressV1Schema } from '../../../contracts/src/app/health-history';
import { claimConfidence, evidenceRefsOf, type Claim } from '../memory/claims';
import { setByOwner } from '../memory/life-view';
import type { Revision } from '../memory/revisions';
import type { OwnerSkills } from '../skills/owner-skills';
import type { JobRow } from '../tasks/jobs';
import { isMachine, taskBrief } from '../tasks/jobs';
import { endpointLimit } from './endpoint-limits';
import { ownerPause } from './pause';
import { APP_FORM_FEEL_PATH, APP_FORM_PATH, formRoute, type FormRouteDeps } from './form-route';
import type { ToldTodayStore } from './told-today';

// The rebuild's app screens over the stores other lanes own: background work (the job book), the life model (claims), the owner's
// skills and onboarding progress (the inbox). Reads are served here; a change to the life model is the brain's to apply (it is the
// only writer), so a "What Waldo knows" edit is told as the owner's words and wakes the loop. The owner edits their own skills directly.
export const APP_RUNNING_PATH = '/app/v1/running';
export const APP_RUNNING_STOP_PATH = '/app/v1/running/stop';
export const APP_KNOWS_PATH = '/app/v1/knows';
export const APP_KNOWS_EDIT_PATH = '/app/v1/knows/edit';
export const APP_KNOWS_HISTORY_PATH = '/app/v1/knows/history';
export const APP_SKILLS_PATH = '/app/v1/skills';
export const APP_SKILLS_EDIT_PATH = '/app/v1/skills/edit';
export const APP_ONBOARDING_PROGRESS_PATH = '/app/v1/onboarding/progress';
export const APP_FIRST_REPORT_PATH = '/app/v1/onboarding/first-report';
export const APP_PAUSE_PATH = '/app/v1/pause';
export const SCREEN_APP_PATHS: readonly string[] = [APP_FORM_PATH, APP_FORM_FEEL_PATH, APP_RUNNING_PATH, APP_RUNNING_STOP_PATH, APP_KNOWS_PATH, APP_KNOWS_EDIT_PATH, APP_KNOWS_HISTORY_PATH, APP_SKILLS_PATH, APP_SKILLS_EDIT_PATH, APP_ONBOARDING_PROGRESS_PATH, APP_FIRST_REPORT_PATH, APP_PAUSE_PATH];

export type ScreenPorts = Readonly<{
  jobs(): Readonly<{ open(): readonly JobRow[]; cancel(id: string, reason: 'owner'): boolean }>;
  claims(): readonly Claim[];
  // One entry's versions (memory/revisions.ts), null for no such entry; absent where the owner object does not offer it yet.
  revisions?(id: number): readonly Revision[] | null;
  skills(): OwnerSkills;
  onboarding(): readonly OnboardingRow[];
  healthHistory(): Promise<unknown>;
  form(): Omit<FormRouteDeps, 'now'>;
  told(): ToldTodayStore;
  firstReport(): ReturnType<typeof import('./first-report').firstReport>;
  kv: Readonly<{ get<T>(key: string): T | undefined; put(key: string, value: unknown): void; delete(key: string): unknown }>;
  wakeLoop(): void;
  now(): number;
}>;

const answer = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const read = async (request: Request): Promise<unknown> => { try { return await request.json(); } catch { return undefined; } };
const STATE = { queued: 'queued', running: 'running', awaiting_owner: 'waiting_on_owner', reported: 'running' } as const;
const KIND: Readonly<Record<string, 'profile' | 'projects' | 'spots' | 'constellation' | 'health'>> = {
  fact: 'profile', preference: 'profile', routine: 'profile', goal: 'projects', followup: 'projects', health: 'health', event: 'spots', observation: 'spots', pattern: 'constellation',
};
const ONBOARDING = { health: 'health_history', mail: 'mail', calendar: 'calendar', lookup: 'look_up', contacts: 'contacts', memory_import: 'memory_import', intake: 'intake' } as const;
const time = (iso: string | null | undefined, fallback: number) => { const at = iso ? Date.parse(iso) : NaN; return Number.isFinite(at) ? at : fallback; };

export const runningPage = (rows: readonly JobRow[]) => appRunningPageV1Schema.parse({ items: rows
  .filter(row => row.kind === 'task' && !isMachine(row) && row.status in STATE).slice(0, 20)
  .map(row => { const brief = taskBrief(row); return { id: row.id, title: brief.outside_text ? 'A background task' : (brief.title.slice(0, 200) || 'A background task'),
    started_at: row.created_at, state: STATE[row.status as keyof typeof STATE], progress: null, stoppable: true }; }) });

// B's words for how sure Waldo is, and where it learned the claim. The evidence ref is an internal id and stays out of the app.
const knowsConfidence = (claim: Claim) => {
  const { level, reason } = claimConfidence(claim as Parameters<typeof claimConfidence>[0]);
  return { confidence_level: level, confidence_reason: reason.slice(0, 200),
    evidence: evidenceRefsOf(claim as Parameters<typeof evidenceRefsOf>[0]).map(ref => ({ source: ref.kind, label: ref.label })) };
};
export const knowsPage = (claims: readonly Claim[], now: number, revisions?: (id: number) => readonly Revision[] | null) => appKnowsPageV1Schema.parse({ next_cursor: null, entries: claims
  .filter(claim => KIND[claim.kind] !== undefined).slice(0, 200)
  .map(claim => ({ id: String(claim.id), kind: KIND[claim.kind]!, department: KIND[claim.kind] === 'health' ? healthDepartment(claim.department) : null, claim: claim.text.slice(0, 2_000) || '(empty)', ...knowsConfidence(claim), confidence: null,
    last_checked: time(claim.last_seen_at, now), status: claim.retired_at ? 'retired' : 'active', set_by: setByOwner(claim) ? 'owner' : 'waldo', revisions: revisions?.(claim.id)?.length || null })) });
export const knowsHistory = (id: string, revisions: readonly Revision[], now: number) => appKnowsHistoryV1Schema.parse({ id, revisions: revisions.slice(-100)
  .map(row => ({ revision: row.revision, claim: row.text.slice(0, 2_000) || '(empty)', set_by: row.set_by, at: time(row.at, now), current: row.current })) });

// A progress row as the data lane reports it; kinds is the health upload per kind (A18) when it is reported.
export type OnboardingRow = Readonly<Omit<SourceProgress, 'source'> & { source: string }>;
// history: the health plane's upload progress (GET /app/v1/health/history), read live; null when it could not be read.
export const onboardingPage = (rows: readonly OnboardingRow[], history: unknown = null) => appOnboardingProgressV1Schema.parse({ sources: rows
  .flatMap(row => row.source in ONBOARDING ? [{ source: ONBOARDING[row.source as keyof typeof ONBOARDING], state: row.state, read: row.items, total: null,
    ...(row.source === 'health' ? healthDetail(row.state, history) : {}) }] : [])
    // Health history first, then the intake run, then the other sources, in the onboarding order.
    .sort((a, b) => ORDER.indexOf(a.source) - ORDER.indexOf(b.source)) });
// Per-kind upload counts summed across sources, from the health plane's own record. A kind is done or skipped with its source;
// otherwise reading once any sample landed.
const healthDetail = (state: SourceProgress['state'], raw: unknown) => {
  const parsed = healthHistoryProgressV1Schema.safeParse(raw);
  if (!parsed.success) return {};
  const byKind = new Map<string, number>();
  for (const row of parsed.data.kinds) byKind.set(row.kind, (byKind.get(row.kind) ?? 0) + row.samples);
  return { long_history: parsed.data.long_history, kinds: [...byKind].slice(0, 40).map(([kind, read]) => ({ kind, read,
    state: state === 'done' || state === 'skipped' ? state : read > 0 ? 'reading' as const : 'pending' as const })) };
};
const ORDER = ['health_history', 'intake', 'mail', 'calendar', 'contacts', 'look_up', 'memory_import'];

export const screenRoute = async (ports: ScreenPorts, request: Request, path: string): Promise<Response | null> => {
  if (!SCREEN_APP_PATHS.includes(path)) return null;
  const get = request.method === 'GET', post = request.method === 'POST';
  const limited = (endpoint: Parameters<typeof endpointLimit>[1]) => {
    const verdict = endpointLimit(ports.kv, endpoint, ports.now());
    return verdict.ok ? null : Response.json({ error: 'rate_limited' }, { status: 429, headers: { 'retry-after': String(verdict.retryAfterS), 'cache-control': 'no-store' } });
  };
  if (path === APP_FORM_PATH && get) return formRoute({ ...ports.form(), now: ports.now() });
  if (path === APP_RUNNING_PATH && get) return answer(runningPage(ports.jobs().open()));
  if (path === APP_KNOWS_PATH && get) return answer(knowsPage(ports.claims(), ports.now(), ports.revisions ? id => ports.revisions?.(id) ?? null : undefined));
  if (path === APP_KNOWS_HISTORY_PATH && get) {
    const id = new URL(request.url).searchParams.get('id') ?? '';
    // Only an entry the knows page lists has a history to open.
    const shown = /^[1-9]\d{0,15}$/.test(id) && ports.claims().filter(claim => KIND[claim.kind] !== undefined).slice(0, 200).some(claim => String(claim.id) === id);
    const found = shown ? ports.revisions?.(Number(id)) ?? null : null;
    return found ? answer(knowsHistory(id, found, ports.now())) : answer({ error: 'not_found' }, 404);
  }
  if (path === APP_FIRST_REPORT_PATH && get) { const report = ports.firstReport().read(ports.claims(), ports.now()); return report ? answer(report) : answer({ error: 'not_taken_yet' }, 404); }
  if (path === APP_ONBOARDING_PROGRESS_PATH && get) return answer(onboardingPage(ports.onboarding(), await ports.healthHistory().catch(() => null)));
  if (path === APP_SKILLS_PATH && get) return answer(appSkillsPageV1Schema.parse({ skills: ports.skills().all().filter(skill => !skill.retired).slice(0, 100).map(skill => ({
    name: skill.name, title: skill.summary.slice(0, 120), body: skill.body, provenance: skill.set_by === 'owner' ? 'user' : 'agent_authored', editable: true,
    proposed: skill.proposal ? { body: skill.proposal, why: 'Waldo proposed this edit.', at: ports.now() } : null, updated_at: ports.now() })) }));
  if (path === APP_PAUSE_PATH && get) return answer(appPauseStateV1Schema.parse({ paused_until: ownerPause(ports.kv).until(ports.now()) }));
  if (!post) return answer({ error: 'method' }, 405);
  if (path === APP_FORM_FEEL_PATH) {
    const refused = limited('card_action'); if (refused) return refused;
    const parsed = appFeelTapRequestV1Schema.safeParse(await read(request));
    if (!parsed.success) return answer({ error: 'invalid_request' }, 400);
    const form = ports.form();
    if (!form.feel) return answer({ error: 'unavailable' }, 503);
    const at = ports.now(), day = new Intl.DateTimeFormat('en-CA', { timeZone: form.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
    const outcome = await form.feel.add({ value: parsed.data.value as 1 | 2 | 3 | 4 | 5, day, at: new Date(at).toISOString() });
    if (outcome === 'unavailable') return answer({ error: 'unavailable' }, 503);
    // The tap is kept either way; a recompute that cannot be asked now is asked again by the next upload or tap.
    if (outcome === 'stored') await form.tapped?.().catch(() => console.error(JSON.stringify({ hop: 'feel_tap', ok: false, code: 'recompute_not_asked' })));
    return answer(appFeelTapResultV1Schema.parse({ stored: outcome === 'stored', reason: outcome === 'stored' ? null : 'consent_required' }));
  }
  if (path === APP_PAUSE_PATH) {
    const refused = limited('card_action'); if (refused) return refused;
    const parsed = appPauseRequestV1Schema.safeParse(await read(request));
    if (!parsed.success) return answer({ error: 'invalid_request' }, 400);
    const until = ownerPause(ports.kv).set(parsed.data.until, ports.now());
    ports.told().recordOwner({ id: `pause:${parsed.data.request_id}`, at: ports.now(), surface: 'app', kind: 'reply', text: until === null ? 'Resumed Waldo\'s messages.' : `Paused Waldo's messages until ${new Date(until).toISOString()}.` });
    return answer(appPauseStateV1Schema.parse({ paused_until: until }));
  }
  if (path === APP_RUNNING_STOP_PATH) {
    const refused = limited('running_stop'); if (refused) return refused;
    const parsed = appRunningStopRequestV1Schema.safeParse(await read(request));
    if (!parsed.success) return answer({ error: 'invalid_request' }, 400);
    const row = ports.jobs().open().find(job => job.id === parsed.data.id && job.kind === 'task' && !isMachine(job));
    if (!row) return answer({ state: 'not_found' });
    return answer({ state: ports.jobs().cancel(row.id, 'owner') ? 'stopping' : 'already_finished' });
  }
  if (path === APP_KNOWS_EDIT_PATH) {
    const refused = limited('card_action'); if (refused) return refused;
    const parsed = appKnowsEditRequestV1Schema.safeParse(await read(request));
    if (!parsed.success) return answer({ error: 'invalid_request' }, 400);
    const edit = parsed.data;
    const words = edit.action === 'correct' ? `Correct what you know (spot ${edit.id}) to: ${edit.claim}`
      : edit.action === 'confirm' ? `That is right (spot ${edit.id}).` : edit.action === 'retire' ? `That is no longer true; retire it (spot ${edit.id}).`
        : edit.action === 'undo_revision' ? `Undo your revision ${edit.revision} of spot ${edit.id}.` : `Add to what you know (${edit.kind}): ${edit.claim}`;
    ports.told().recordOwner({ id: `knows-edit:${edit.request_id}`, at: ports.now(), surface: 'app', kind: 'edit', text: words });
    ports.wakeLoop();
    return answer({ state: 'accepted' }, 202);
  }
  const refused = limited('card_action'); if (refused) return refused;
  const parsed = appSkillEditRequestV1Schema.safeParse(await read(request));
  if (!parsed.success) return answer({ error: 'invalid_request' }, 400);
  const skills = ports.skills(), edit = parsed.data;
  if (edit.action === 'reject_proposal') return answer({ state: skills.drop(edit.name) ? 'rejected' : 'not_found' });
  if (edit.action === 'remove') return answer({ state: skills.retire(edit.name, 'owner') ? 'removed' : 'not_found' });
  if (edit.action === 'accept_proposal') { const result = skills.accept(edit.name); return answer({ state: result.ok ? 'accepted' : result.reason }); }
  const current = skills.load(edit.name);
  const result = skills.write(edit.name, current?.summary ?? edit.name, edit.body, 'owner');
  return answer({ state: result.ok ? 'saved' : result.reason });
};
