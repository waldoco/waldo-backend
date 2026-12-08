import type { ToolEligibility } from '@waldo/contracts';
import type { InventoryLine } from '../prompt/run-context';

type Offered = Readonly<{ name: string; eligible?(): ToolEligibility | Promise<ToolEligibility> }>;
export type RunSource = Readonly<{ what: string; tools: readonly string[]; shows?: () => boolean | Promise<boolean>; count?: () => number | null }>;

// The sources a run is told exist beyond mail, calendar, health, memory and open loops, each with the tools that read it
// (ADR-0088 D2.4), so the first run knows what it can look at. A tool that reads a source is listed only while it is offered
// and its own eligibility holds (a Google feature connected, an app server added). Where the owner object keeps a consent
// (the look-up) or an account (contacts read every connected Google account), the line also waits for it. The phone's place
// and screen time are consented on the health plane, which the tool asks on every call, so those lines show while the tool
// is offered and the tool answers whether they are shared.
// sleepPlans: the phones' kept sleep plans (DEVICE_SIGNALS), counting none while the owner does not share health; absent while off.
// health: whether the owner lets Waldo use their health (the consent ledger's health row); absent, no health line shows.
// approvals: how many of Waldo's approval cards still wait on the owner; none, or absent, leaves the line out.
export const runSources = (deps: Readonly<{ lookup: () => boolean; findings: () => number; google: () => Promise<boolean>; sleepPlans?: () => number; health?: () => boolean; approvals?: () => number }>): readonly RunSource[] => [
  { what: 'Drive and Docs', tools: ['read_drive', 'read_document'] },
  { what: 'look-up findings about the owner from the web (outside content)', tools: ['list_owner_findings'], shows: deps.lookup, count: deps.findings },
  { what: 'memory the owner imported from another assistant', tools: ['read_import'] },
  { what: 'apps the owner connected', tools: ['search_mcp_tools'] },
  { what: "the phone's place, time zone and weather, where the owner shares them", tools: ['get_device_context', 'get_weather'] },
  { what: 'screen time, where the owner shares it', tools: ['get_screen_time'] },
  { what: 'location points the owner shares, with coordinates (their own turn only)', tools: ['get_location_history'] },
  { what: 'contacts and the people the owner has emailed', tools: ['search_contacts'], shows: deps.google },
  ...(deps.sleepPlans ? [{ what: "the phone's next alarm and bedtime, while the owner shares health", tools: ['get_device_context'], count: deps.sleepPlans }] : []),
  { what: 'mail attachments', tools: ['read_mail_attachment'] },
  { what: 'past conversations with the owner on every surface', tools: ['search_history', 'search_episodes'] },
  { what: 'every fact Waldo was told, back to the first, by cursor', tools: ['whats_new_since'] },
  { what: 'one person across contacts, mail and calendar', tools: ['person_view'] },
  { what: "one day of the owner's phone: places, weather, device events and app opens", tools: ['device_day'] },
  { what: 'files the owner shared and artifacts Waldo made', tools: ['workspace_list', 'list_artifacts'] },
  { what: "the owner's standing orders", tools: ['list_standing_orders'] },
  { what: 'background tasks Waldo started and their results', tools: ['check_task'] },
  { what: 'memory topic files on people, projects and health threads', tools: ['memory_files'] },
  { what: 'skills Waldo can load', tools: ['skills_list'] },
  ...(deps.approvals ? [{ what: 'approval cards Waldo raised that still wait on the owner (raise_approval list shows each with its exact words)', tools: ['raise_approval'], count: deps.approvals }] : []),
  { what: "the owner's Google Tasks", tools: ['get_tasks'] },
  { what: 'health history back as far as it exists, and the owner\'s usual ranges', tools: ['query_health', 'get_health_baselines'], shows: () => deps.health?.() === true },
  { what: 'meals and workouts the owner logged', tools: ['list_health_logs'], shows: () => deps.health?.() === true },
  { what: 'medicines the owner tracks', tools: ['list_medications'], shows: () => deps.health?.() === true },
];

// A check that throws keeps its tool, as the turn's own eligibility pass does: the call itself is still gated. A source
// that counts none is left out.
export const inventoryOf = async (handlers: readonly Offered[], sources: readonly RunSource[]): Promise<InventoryLine[]> => {
  const byName = new Map(handlers.map(handler => [handler.name, handler]));
  const ready = async (name: string): Promise<boolean> => {
    const handler = byName.get(name);
    if (!handler) return false;
    try { const verdict = handler.eligible ? await handler.eligible() : undefined; return !verdict || verdict.ok; } catch { return true; }
  };
  const lines = await Promise.all(sources.map(async (source): Promise<InventoryLine | null> => {
    try { if (source.shows && !(await source.shows())) return null; } catch { return null; }
    const tools = (await Promise.all(source.tools.map(async name => (await ready(name) ? name : null)))).filter((name): name is string => name !== null);
    if (!tools.length) return null;
    let count: number | null = null;
    try { count = source.count?.() ?? null; } catch { count = null; }
    return count === 0 ? null : { what: source.what, count, read_with: tools.join(' or ') };
  }));
  return lines.filter((line): line is InventoryLine => line !== null);
};
