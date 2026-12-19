# Fence-review probes awaiting their pull request

Each file here holds a probe written against an open pull request. It is named `<name>.test.ts.pending` so the runtime suite (`test/**/*.test.ts`) does not run it before that code lands.

To run a probe on the pull request's head, copy it into that worktree's `test/` folder as `<name>.test.ts`. Once the pull request merges, move it into `test/` here.

| Probe | Pull request | Finding |
|---|---|---|
| fence-review-pending-mark | waldoco/waldo-backend#2520 (merged; F36 open) | Pending outside facts shown in the owner's turn do not mark it, so a note saved from them is stored as Waldo's inference from the owner's message. |
| fence-review-skill-index | none (pre-existing, from #2476) | F37: a skill summary Waldo wrote after outside content enters every run's skill index unquoted and unlabelled. Fails on integration until fixed. |
