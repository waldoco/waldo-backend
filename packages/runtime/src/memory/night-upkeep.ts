import { CONSTELLATION_DIGEST_KEY, type EpisodeIndex } from '../channels/episodes';
import { barrierMemory } from '../context-composer/forget-barrier';
import type { InboxPort } from '../inbox/store';
import type { OwnerAct, ToldRow } from '../output/told-today';
import type { JobBook, JobRow } from '../tasks/jobs';
import { localDay } from '../tasks/loop-jobs';
import type { MachineEnqueued, MachineHandler } from '../tasks/machine';
import type { InventoryLine } from '../prompt/run-context';
import type { MemoryReview } from './review-timers';
import type { ClaimStore } from './claims';
import { constellationJoinApplier, startConstellationJoin } from './constellation-join';
export { joinLifeModelHandler } from './constellation-join';
import { heldTopicsOf, holdsIn } from './forget-guard';
import { memoryPassApplier, startMemoryPass } from './memory-pass';
import { memorySourcesApplier, startMemorySources } from './memory-sources';
import { memoryBriefFor } from './worker-brief';
import { startWeeklyReview } from './weekly-review';
import type { OpenQuestion } from './memory-files-context';

type Kv = Pick<SyncKvStorage, 'get' | 'put'>;
type UpkeepLog = (entry: Readonly<{ trace: string; hop: string; ms: number; ok: boolean; code?: string; detail?: string; error?: string }>) => void;
const WEEK_MS = 7 * 86_400_000;

// Memory upkeep: the brain starts each worker and applies what it proposes once. The night reads in order: the day's
// turns (memory_pass), then mail and calendar facts (memory_sources, behind its switch), then the join (constellation_join);
// each applier starts the next step once its backlog is read, so a long backlog drains a bounded chunk at a time. The loop's
// life_review timers call review('night' | 'week'); the model may move or skip them.
export type NightUpkeepDeps = Readonly<{
  book(): JobBook; kv: Kv; transaction<T>(work: () => T): T; memory: ClaimStore; episodes: EpisodeIndex; inbox: InboxPort;
  now(): number; zone(): string; health(): boolean; setup(): string | undefined; told(since: number): readonly ToldRow[]; acts(since: number): readonly OwnerAct[]; unseen(since: number): ReadonlySet<string>;
  wake(due: number): Promise<void>; log: UpkeepLog;
  flags: Readonly<{ validity: boolean; sources: boolean; people: boolean }>;
  // Onboarding's follow-up worker reads its own brief (onboarding/follow-ups.ts).
  setupBrief?(row: Pick<JobRow, 'brief_json'>): string;
  // The night's questions for the owner go to the open-questions file while memory files are on.
  openQuestions?(questions: readonly OpenQuestion[], outside: boolean): void;
}>;

export const nightUpkeep = (deps: NightUpkeepDeps) => {
  const held = () => heldTopicsOf(deps.memory), visible = () => barrierMemory(deps.memory, held), heldText = () => holdsIn(held());
  // A question that carries a topic a forget still holds is not kept. (fence: forget)
  const openQuestions = deps.openQuestions && ((questions: readonly OpenQuestion[], outside: boolean) => {
    const kept = questions.filter(each => !heldText()(`${each.question} ${each.why}`));
    if (kept.length) deps.openQuestions!(kept, outside);
  });
  const woke = async (made: MachineEnqueued | Readonly<{ code: string }>) => { if (made.code === 'enqueued' && 'job' in made) await deps.wake(made.job.due_at ?? deps.now()); };
  const failed = (trace: string, hop: string) => (error: unknown) => deps.log({ trace, hop, ms: 0, ok: false, error: String(error) });
  const startJoin = async () => {
    const made = await startConstellationJoin({ book: deps.book(), now: deps.now(), surface: 'app', held: held(), visible: visible(), setup: deps.setup(),
      last: deps.kv.get<string>(CONSTELLATION_DIGEST_KEY) ?? null });
    deps.log({ trace: 'memory:join', hop: 'constellation', ms: 0, ok: true, code: made.code });
    await woke(made);
    return made;
  };
  const startSources = async () => {
    if (!deps.flags.sources) return startJoin();
    const made = deps.transaction(() => startMemorySources({ book: deps.book(), kv: deps.kv, inbox: deps.inbox, now: deps.now(), night: localDay(deps.now(), deps.zone()),
      timezone: deps.zone(), surface: 'app', held: held(), heldText: heldText(), people: deps.flags.people }));
    deps.log({ trace: 'memory:sources', hop: 'nightly_memory', ms: 0, ok: true, code: made.code });
    if (made.code === 'quiet' || made.code === 'skipped') await startJoin(); else await woke(made);
  };
  const startNight = async () => {
    const made = deps.transaction(() => startMemoryPass({ book: deps.book(), kv: deps.kv, episodes: deps.episodes, now: deps.now(), night: localDay(deps.now(), deps.zone()),
      surface: 'app', held: held(), validity: deps.flags.validity }));
    deps.log({ trace: 'memory:night', hop: 'nightly_memory', ms: 0, ok: true, code: made.code, ...('turns' in made ? { detail: `skipped ${made.turns} turns` } : {}) });
    if (made.code === 'quiet' || made.code === 'skipped') await startSources(); else await woke(made);
  };
  const viewOf = () => ({ held: heldText, timezone: deps.zone(), visible, health: deps.memory.keepsHealth?.() !== false });
  return {
    // The join on the model's call (join_life_model), outside the night's order.
    join: startJoin,
    // inventory: the run's own list of what exists and the tool that reads each, for the weekly review's brief.
    review: async (which: MemoryReview, inventory?: readonly InventoryLine[]): Promise<void> => {
      if (which === 'night') return startNight();
      await woke(deps.transaction(() => startWeeklyReview({ book: deps.book(), now: deps.now(), surface: 'app', held: held(), told: deps.told(deps.now() - WEEK_MS), acts: deps.acts(deps.now() - WEEK_MS), unseen: deps.unseen(deps.now() - WEEK_MS), timezone: deps.zone(),
        ...(inventory ? { inventory } : {}) })));
    },
    brief: (text: string, row: Parameters<typeof memoryBriefFor>[2]) => memoryBriefFor({ claims: () => [...deps.memory.claims(), ...deps.memory.claims('promoted')], visible, setup: deps.setup,
      memoryPass: { episodes: deps.episodes, ...viewOf() }, memorySources: { inbox: deps.inbox, people: deps.flags.people, ...viewOf() }, ...(deps.setupBrief ? { setupFollowUps: deps.setupBrief } : {}) }, text, row),
    openQuestions,
    appliers: {
      constellation_join: constellationJoinApplier({ visible, setup: deps.setup, now: deps.now, transaction: deps.transaction,
        joined: digest => deps.kv.put(CONSTELLATION_DIGEST_KEY, digest), log: detail => deps.log({ trace: 'memory:join', hop: 'constellation', ms: 0, ok: true, detail }) }),
      memory_pass: memoryPassApplier({ claims: deps.memory, kv: deps.kv, episodes: deps.episodes, held: heldText, now: deps.now, transaction: deps.transaction, health: deps.health, validity: deps.flags.validity, ...(openQuestions ? { openQuestions } : {}),
        after: more => { void (more ? startNight() : startSources()).catch(failed('memory:night', 'nightly_memory')); },
        log: (detail, refused) => deps.log({ trace: 'memory:night', hop: 'nightly_memory', ms: 0, ok: true, detail: `${detail}${refused.length ? ` refused${refused.length}` : ''}` }) }),
      memory_sources: memorySourcesApplier({ claims: deps.memory, kv: deps.kv, inbox: deps.inbox, held: heldText, timezone: deps.zone(), now: deps.now, transaction: deps.transaction,
        health: deps.health, people: () => deps.flags.people,
        after: more => { void (more ? startSources() : startJoin()).catch(failed('memory:sources', 'nightly_memory')); },
        log: detail => deps.log({ trace: 'memory:sources', hop: 'nightly_memory', ms: 0, ok: true, detail }) }),
    } satisfies Readonly<Record<'constellation_join' | 'memory_pass' | 'memory_sources', MachineHandler>>,
  };
};
