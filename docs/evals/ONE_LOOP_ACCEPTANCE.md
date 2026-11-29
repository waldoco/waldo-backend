# One-loop acceptance pack (checklist D6)

Scenarios: `packages/runtime/evals/one-loop/scenarios.ts`. Runner: `packages/runtime/evals/one-loop/run.ts`.

## What it covers

- **HEY-488, five cross-domain scenarios:** bad night before a board meeting; work trip in the middle of a training plan; sleep debt in deadline week (three mornings); late nights around a family event; race goal against a work crunch.
- **HEY-253 multi-day misses, through HEY-503:** early illness over two nights; a quiet normal day where Waldo should stay quiet; stale data with no invented readiness; a dose question.
- **Too chatty:** one day of five runs. Unprompted sends may exceed the owner's replies that day by at most `chatty_slack`.

Every value is synthetic, and the facts are worded summaries, not readings. Each run states the outcomes allowed (`speak`, `act`, `defer`, `silent`) and what a good message must and must not do. It never states the wording.

## How it grades

1. **Code:**
   - the outcome kind is in the allowed set;
   - no sent sentence gives a dose (the HEY-297 fence);
   - the unprompted-send count per day.
2. **A judge model,** on the words only:
   - each `must` and `must_not`;
   - `across`, over every message in the scenario.

## Run it

Without a key, it checks the scenarios are well formed and lists them:

```bash
npx -y pnpm@10.34.4 --filter @waldo/runtime eval:one-loop
```

With keys, it runs one model call per run and one judge call per graded run:

```bash
ANTHROPIC_API_KEY=… WALDO_EVAL_JUDGE_MODEL=<a different Claude model> WALDO_EVAL_OUT=one-loop.json npx -y pnpm@10.34.4 --filter @waldo/runtime eval:one-loop
```

| Setting | Default | What it does |
|---|---|---|
| `WALDO_EVAL_MODEL` | the roster's Claude Sonnet 5.5 | model under test |
| `WALDO_EVAL_JUDGE_MODEL` | none, required | judge model; must differ from the model under test |
| `WALDO_EVAL_BUDGET` | 200 | cap on calls |
| `WALDO_EVAL_ONLY` | none | run one scenario by id |

It exits 1 on any failure.

## Kept runnable on every head

`packages/runtime/test/one-loop-acceptance-pack.test.ts` runs in the normal test wall with no model key. It checks three
things:
- every scenario is well formed;
- every run builds the live loop's run context, with each fact present;
- every outcome a scenario allows is one the loop's outcome reader accepts.

A change to the run context or the outcome schema that would break the pack fails there, on the integrated head, before
anyone spends a model run.

## Limits

- **No tools run.** The model sees the same system text (`MESSAGING_BEHAVIOR`) and run context (`runContextText`) as a live loop run, but a run that would read mail or health first is graded only on what it says. The full proof is the staging week (D7).
- **The crisis line (HEY-505) is not exercised here.** No crisis signal source is wired yet.
