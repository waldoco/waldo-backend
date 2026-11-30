import type { JobRow } from '../tasks/jobs';
import { CONSTELLATION_JOIN_ORIGIN, MEMORY_PASS_ORIGIN, MEMORY_SOURCES_ORIGIN, SETUP_FOLLOW_UPS_ORIGIN } from '../tasks/profiles';
import { memoryPassBrief, type MemoryPassViewDeps } from './memory-pass';
import { memorySourcesBrief, type MemorySourcesViewDeps } from './memory-sources';
import type { Claim, ClaimStore } from './claims';
import { joinBrief } from './constellation-join';

// What a task worker is told of the life model, built fresh for each attempt and never stored with the job: an inventory of
// what Waldo knows (how many entries in each area of life) and, whole, the entries the task names by their ids (c12). Code
// chooses nothing by relevance: the brain names what the task is about, and the worker reads more with read_memory.
// Untrusted notes stay out, as they do from recall.
const NAMED_MAX = 20;
const TEXT_MAX = 600;

export const namedClaimIds = (text: string): readonly number[] =>
  [...new Set([...text.matchAll(/\bc(\d{1,9})\b/g)].map(match => Number(match[1])))].slice(0, NAMED_MAX);

export const workerMemoryBrief = (claims: readonly Claim[], taskText: string): string => {
  const kept = claims.filter(claim => claim.origin !== 'untrusted');
  const areas = new Map<string, number>();
  for (const claim of kept) areas.set(claim.area ?? 'unfiled', (areas.get(claim.area ?? 'unfiled') ?? 0) + 1);
  const byId = new Map(kept.map(claim => [claim.id, claim]));
  const named = namedClaimIds(taskText).flatMap(id => { const claim = byId.get(id); return claim ? [claim] : []; });
  const inventory = [...areas].sort(([a], [b]) => a.localeCompare(b)).map(([area, count]) => `${area} ${count}`).join(', ');
  return [
    `What Waldo knows about the owner: ${kept.length ? `${kept.length} entries (${inventory})` : 'nothing yet'}. Read any of it with read_memory (by search terms, area, or ids such as c12).`,
    ...(named.length ? ['Entries this task names:', ...named.map(claim => `- c${claim.id} (${claim.kind}${claim.area ? `, ${claim.area}` : ''}, set by ${claim.origin === 'owner' ? 'the owner' : 'Waldo'}${claim.confidence ? `, ${claim.confidence} confidence` : ''}): ${claim.text.slice(0, TEXT_MAX)}`)] : []),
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
