// How a live run is cut up and what it may spend. This file is the one place the workflow's trials, shards and call caps
// live: the workflow asks it (`tsx evals/nightly/live-plan.ts`, with WALDO_EVAL_SUBSET set) from the checked-out tree, so the
// default-branch copy of the workflow holds no numbers to drift from the plan a test holds these to.
//   all        the whole catalogue: 3 trials in 4 shards, under one total cap. A job on a hosted runner stops at 360 minutes
//              and a stopped job loses its scorecard, so the run is cut into jobs of about a quarter of it.
//   live / ids the subset or the named scenarios: 2 trials in one shard, under its cap.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { NIGHTLY_SCENARIOS } from './catalogue';
import { callPlan } from './plan';
import type { NightlyScenario } from './scenarios';
import { shardOf } from './shard';
import { selectScenarios } from './subset';
import { oneLoopPlan, oneLoopSubset } from '../one-loop/run';

export const LIVE_RUNS = {
  all: { trials: 3, total_cap: 5_900, shards: 4 },
  subset: { trials: 2, total_cap: 600, shards: 1 },
} as const;

export type LiveShard = Readonly<{ index: number; shard: string; cap: number }>;
export type LiveRunPlan = Readonly<{ subset: string; trials: number; shards: readonly LiveShard[] }>;

export const liveRunPlan = (spec: string | undefined, scenarios: readonly NightlyScenario[]): LiveRunPlan => {
  const subset = (spec ?? '').trim() || 'live';
  const picked = selectScenarios(subset, scenarios);
  const run = subset === 'all' ? LIVE_RUNS.all : LIVE_RUNS.subset;
  const label = (index: number) => `${index}/${run.shards}`;
  const needs = Array.from({ length: run.shards }, (_, at) => { const plan = callPlan(shardOf(picked, label(at + 1)), run.trials); return plan.candidate_calls.high + plan.judge_calls; });
  const total = needs.reduce((sum, need) => sum + need, 0);
  if (total > run.total_cap) throw new Error(`the plan needs ${total} calls and the run may spend ${run.total_cap}`);
  // The total is shared out in proportion to each shard's own estimate, so no shard's cap is under its plan and the caps sum to no more than the total.
  return { subset, trials: run.trials, shards: needs.map((need, at) => ({ index: at + 1, shard: label(at + 1), cap: Math.floor((need * run.total_cap) / total) })) };
};

// The workflow's plan for a subset: the one-loop pack's when it names only pack ids (one shard, graded once), else the
// nightly catalogue's.
export const workflowPlan = (spec: string | undefined): LiveRunPlan => {
  const pack = oneLoopSubset(spec);
  return pack ? oneLoopPlan((spec ?? '').trim(), pack) : liveRunPlan(spec, NIGHTLY_SCENARIOS);
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const plan = workflowPlan(process.env.WALDO_EVAL_SUBSET);
  // The planner has already refused anything it does not know, so what it writes to the job's outputs is its own.
  const lines = `subset=${plan.subset}\ntrials=${plan.trials}\nmatrix=${JSON.stringify(plan.shards)}\n`;
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines); else process.stdout.write(lines);
}
