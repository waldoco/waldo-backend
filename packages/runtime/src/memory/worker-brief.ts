import type { JobRow } from '../tasks/jobs';
import { CONSTELLATION_JOIN_ORIGIN, MEMORY_PASS_ORIGIN, MEMORY_SOURCES_ORIGIN, SETUP_FOLLOW_UPS_ORIGIN } from '../tasks/profiles';
import { memoryPassBrief, type MemoryPassViewDeps } from './memory-pass';
import { memorySourcesBrief, type MemorySourcesViewDeps } from './memory-sources';
import type { Claim, ClaimStore } from './claims';
import { joinBrief } from './constellation-join';

// What a task worker is told of the life model, built fresh for each attempt and never stored with the job: an inventory of
// what Waldo knows (how many entries in each area of life) and, whole, the entries the task names by their ids (c12). Code
// chooses nothing by relevance: the brain names what the task is about, and the worker reads more with read_memory.
// Notes learned from outside content are in it, labelled, as recall shows them.
const NAMED_MAX = 20;
const setBy = (claim: Claim) => claim.origin === 'owner' ? 'set by the owner' : claim.origin === 'untrusted' ? 'learned from outside content (mail, calendar, the web), not the owner\'s words' : 'set by Waldo';

export const namedClaimIds = (text: string): readonly number[] =>
  [...new Set([...text.matchAll(/\bc(\d{1,9})\b/g)].map(match => Number(match[1])))].slice(0, NAMED_MAX);

export const workerMemoryBrief = (claims: readonly Claim[], taskText: string): string => {
  const areas = new Map<string, number>();
  for (const claim of claims) areas.set(claim.area ?? 'unfiled', (areas.get(claim.area ?? 'unfiled') ?? 0) + 1);
  const byId = new Map(claims.map(claim => [claim.id, claim]));
  const named = namedClaimIds(taskText).flatMap(id => { const claim = byId.get(id); return claim ? [claim] : []; });
  const inventory = [...areas].sort(([a], [b]) => a.localeCompare(b)).map(([area, count]) => `${area} ${count}`).join(', ');
  return [
    `What Waldo knows about the owner: ${claims.length ? `${claims.length} entries (${inventory})` : 'nothing yet'}. Read any of it with read_memory (by search terms, area, or ids such as c12).`,
    ...(named.length ? ['Entries this task names:', ...named.map(claim => `- c${claim.id} (${claim.kind}${claim.area ? `, ${claim.area}` : ''}, ${setBy(claim)}${claim.confidence ? `, ${claim.confidence} confidence` : ''}): ${claim.text}`)] : []),
  ].join('\n');
};

// Which brief a worker gets: the join reads its spots and constellations here, the nightly pass its day's turns beside memory
// the night's source read its mail and calendar facts (only on a deploy that offers them), and onboarding's follow-ups the
// owner's setup answers as they are now; every other worker gets the inventory above.
export const memoryBriefFor = (deps: Readonly<{ claims(): readonly Claim[]; visible(): ClaimStore; setup?(): string | undefined; memoryPass?: MemoryPassViewDeps; memorySources?: MemorySourcesViewDeps; setupFollowUps?(row: Pick<JobRow, 'brief_json'>): string }>, taskText: string, row: Pick<JobRow, 'origin' | 'brief_json'>): string =>
  row.origin === CONSTELLATION_JOIN_ORIGIN ? joinBrief(deps.visible(), deps.setup?.())
    : row.origin === SETUP_FOLLOW_UPS_ORIGIN && deps.setupFollowUps ? deps.setupFollowUps(row)
    : row.origin === MEMORY_PASS_ORIGIN && deps.memoryPass ? memoryPassBrief(deps.memoryPass, row as JobRow)
    : row.origin === MEMORY_SOURCES_ORIGIN && deps.memorySources ? memorySourcesBrief(deps.memorySources, row as JobRow)
      : workerMemoryBrief(deps.claims(), taskText);
