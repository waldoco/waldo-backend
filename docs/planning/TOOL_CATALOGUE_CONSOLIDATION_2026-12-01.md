# Tool catalogue consolidation: proposal, 1 December 2026

Status: **proposal**. This PR renames and merges no live tool. It deletes only records that never had a handler. The orchestrator rules on each merge and rename below before any of them is built.

## The take

The catalogue is wide without being deep. It has 132 records against roughly 54 tools in Claude Code and 7 core tools in OpenClaw. The fix is not a lower count for its own sake. It is three structural problems:

1. **Dead surface.** 13 records have no handler. This PR deletes 9. The B15 PR deletes `execute_action`, `delete_message` and `restore_message`, because `owner-turn.ts` names them. `execute_code` stays parked (below).
2. **Reads split by data source instead of by job.** Five health reads cover one health plane. Two inbox reads differ only by default. Two history searches differ only by store. Two calendar reads differ only by where the calendar lives. The model spends description words, and rounds, choosing between near-twins. The descriptions route between them in prose ("For 'what is new' use get_communication").
3. **The groups `find_tools` shows don't match what the tools do.** A tool's `brain` placement is its loader group, and the groups have drifted. `reminders` holds `start_task`, `steer_task`, `end_run` and `offer_replies`. `quests` holds `memory_files`, `read_notes`, `rewrite_notes` and `write_home_card`. `mail` holds `approve_shown` and `person_view`. A model that searches the "reminders" group for a reminder gets background tasks back.

Fix (3) first. It is cheap, it changes no tool, and it decides whether `find_tools` works at all.

## What the guidance asks for

Anthropic's engineering guidance on writing tools for agents, cited from working knowledge rather than re-read today:

- Few, deliberate tools that each do a whole job, rather than one tool per API endpoint.
- Little overlap between tools; namespacing that matches how the work divides.
- Results that are meaningful and token-efficient: pagination, filtering, ids the next call can use.
- Descriptions that say what the tool does and returns, not orders about behaviour.
- Errors the model can act on.

"Token-efficient" here never means cutting. By the owner's ruling of 1 December, nothing is hidden from the model: tool descriptions and results are never cut for length. Efficiency comes from fewer overlapping tools, pagination and ids, never from dropping text.

Two of these bite hardest here:
- **Descriptions carry behaviour orders.** For example, "Use it whenever the owner asks when they are free… never work out free time from query_calendar events", or "Log and nudge, never diagnose".
- **Descriptions carry stale authority claims.** `send_email`, `send_agent_mail` and `send_message` all say "nothing sends until they approve". That is false for an owner-asked send under ADR-0090 D2. Until HEY-385 it was also false in the other direction for `propose_calendar_change`. The model believes these sentences. The 1 December Brief's "Nothing goes on your calendar until you approve it" came straight from that text. A description should say what the tool does and that the result says what happened. It should never predict the card.

## Evidence, and what is missing

**Observed** (source at `claude/rebuild-tools-leaf`):

| Fact | Value |
|---|---|
| Records | 132 before this PR, 123 after |
| Records with no handler | 13 (9 deleted here, 3 in B15, `execute_code` parked) |
| Hidden from Waldo-started runs (`ownerTurnOnly`) | 23, removed in B15 |
| Description text, 82 handlers whose description is a literal | 27,776 characters, about 6,900 tokens |
| Longest descriptions | `propose_calendar_change` 865, `query_phone_calendar` 848, `get_communication` 786, `read_thread` 784, `get_health` 783, `get_device_context` 771, `raise_approval` 744 |
| Core tools (always sent) | 21 |

**Missing.** No evidence says which tool real runs pick:
- The nightly scorecard runs in recorded mode: fixed model text, `find_tools` 0 on every scenario.
- Staging traces need the owner's Langfuse sign-in.
- The tool-selection replay (HEY-295, assigned to EcoFresh on #2283) is not built yet.

So every merge below is ranked by structural overlap, not by observed misses. **Falsifier:** if the replay shows the model already picks correctly between a pair, in one round, on at least 95% of the turns that need one of them, leave that pair split.

## Proposals by namespace

"Same authority" means every operation of the merged tool shares one record row: claim, taint exemption, owner-word fence and probe strip. Those merges change nothing in the per-call checks. Merges across different authority need the record to carry authority per operation first (see Sequencing).

### Calendar (9 records; 7 after this PR)

| Proposal | Same authority? | Why |
|---|---|---|
| `query_phone_calendar` becomes `query_calendar`'s `source: google, phone, all` (default `all`) | yes (reads, both external-origin) | Today the model must remember a second read to see the work calendar. `day-shaping` spends a whole step on "know what you can see". One read returns every calendar, with the iCal-UID dedupe already in code. |
| `propose_calendar_plan` becomes `propose_calendar_change` with `changes: [...]` | yes (both `own_card`, `calendar_*_proposed`) | One verb for one job. The plan exists only because one call carried one change. |
| Rename `propose_calendar_change` to `change_calendar` | n/a | After HEY-385 the name is wrong: most calls make the change. It is a live rename, so it goes last. |
| `get_tasks` + `propose_google_task_change` | keep split | A read and a carded write. Merging would mix authority for little gain. |
| `propose_standing_grant` moves to the `settings` group | n/a | It is a grant, not a calendar change. Group fix only. |

### Mail (9 records; 6 after this PR and B15)

| Proposal | Same authority? | Why |
|---|---|---|
| `get_communication` becomes `search_communication` with an empty query (the inbox page by date range) | yes (reads, external-origin) | Two listings of the same inbox. The descriptions route between them in prose. |
| `send_agent_mail` becomes `send_email` with `from: owner, waldo` | yes (`own_card`, same desk, same recipient guard) | One send tool. The sender is a parameter, not a second tool. |
| `read_mail_attachment` | keep, move into the `mail` group (it sits in `inbox`) | A distinct object, with its own paging. |
| `approve_shown` and `person_view` move out of `mail` (`approve_shown` to actions, `person_view` to memory) | n/a | Group fix only. |
| Descriptions: drop "nothing sends until they approve" from `send_email`, `send_agent_mail` and `send_message` | n/a | Lands with F13 in the B15 PR, when the owner-asked send goes card-free through the tool path. |

### Health (9 records, plus 4 medicines and 3 quest/experiment tools)

| Proposal | Same authority? | Why |
|---|---|---|
| `get_health`, `get_health_baselines`, `query_health`, `get_crs` and `get_master_metrics` become `get_health` with `view: readings, baseline, history, scores` | yes (reads under one health consent gate) | Five reads over one plane. This is the largest overlap in the catalogue, and the descriptions repeat the signal list across them. |
| `log_meal`, `log_workout`, `list_health_logs` and `delete_health_log` become `health_log` (`op: add, list, remove`; `kind: meal, workout`) | no (`owner_inward`; list has no claim; delete has its own claim) | Needs per-operation authority first. |
| `track_medication`, `log_medication`, `stop_medication` and `list_medications` become `medications` (`op`) | no (three owner-word ops, one free read) | Needs per-operation authority, and `runToolRefusal` must read the op. Lowest priority: the dosing fence is a hard boundary and is clearest per tool. |

### Memory (9 records, plus the memory tools placed in `quests` and `core`)

| Proposal | Same authority? | Why |
|---|---|---|
| `search_episodes` + `search_history` become `search_history` with `scope: conversation, runs, all` | yes (reads, varying origin) | Two searches of the past, split by store. |
| `read_notes` and `rewrite_notes` are retired once `memory_files` is the store (ADR-0091; `MEMORY_FILES` is 0 in staging until the forget wiring lands) | n/a | Sequenced after lane A's migration, not before. |
| `read_memory` and `memory_files view` | revisit after the migration | They overlap once the files hold the life model. |
| `create_thread` and `update_thread_topics` | deleted in this PR | No handler. |
| Move `memory_files`, `read_notes`, `rewrite_notes` and `write_home_card` from `quests` to `memory`; `owner_message_heard` to actions | n/a | Group fix only. |

### Reminders (10 records)

The group holds three different jobs. Fix the group first:
- reminders and loops: `set_reminder`, `list_reminders`, `cancel_reminder`, `open_loop`, `close_loop`;
- background tasks: `start_task`, `steer_task`, `cancel_task`, `check_task`;
- run control: `end_run` and `offer_replies`.

| Proposal | Same authority? | Why |
|---|---|---|
| `track_responsibility`, `list_responsibilities`, `close_responsibility` and `update_todo` are retired | n/a | Three of the four are already outside the live `user_message` ACL (the B15 widening table calls them retired). `track_responsibility` overlaps `open_loop` and `start_task`. Each still has a handler, so retirement is a deprecation (expand, migrate, contract), not a record deletion. |
| `set_reminder`, `list_reminders` and `cancel_reminder` become `reminders` (`op`) | no (`owner_inward` and `narrows`) | Needs per-operation authority. |
| `set_standing_order`, `cancel_standing_order` and `list_standing_orders` become `standing_orders` (`op`) | no (owner-word set, `narrows` cancel) | Needs per-operation authority. |

## `execute_code` stays parked

`execute_code` keeps its record and schema with no handler. ADR-0050 gives it zero ACLs, so it cannot be dispatched. `PRIVILEGED_ACTION_TOOLS` pins that exclusion with a coupling test. The owner has a sandbox decision pending, and the schema is that decision's starting contract. Deleting it now would only mean re-adding it then. Its record's replay note already says it has no handler.

## Sequencing

1. **This PR:** delete the 9 records with no handler. HEY-385's description fixes land too.
2. **B15 PR:** delete `execute_action`, `delete_message` and `restore_message`, fix the send descriptions with F13, and widen to one catalogue.
3. **Group fix:** move records between `brain` groups so each group is one job, and rewrite `BRAIN_NAMESPACES` to state capability. No tool changes, but the cached tool prefix changes once.
4. **Same-authority read merges**, behind the replay: calendar sources, inbox listing, history scopes, health views.
5. **Per-operation authority on the record** (`ops: { add: {...}, remove: {...} }`), with `runToolRefusal` and the taint gate reading the op from the frozen arguments. Then the operation merges: health logs, reminders, standing orders, medications last.
6. **Renames last** (`propose_calendar_change` to `change_calendar`). A tool name is a contract:
   - it is persisted in the tool-output ledger, the why-trail and frozen `tainted_action` cards;
   - it is mapped in `TOOL_ACTIVITY`, which the app reads (app.v1 is additive only);
   - so each rename keeps the old name as an alias that dispatches to the new tool for one release.

## Decisions for the orchestrator

1. Accept the group fix (step 3) as the next tool-engineering PR?
2. Which read merges (step 4) to build once the replay exists, and is the replay a precondition (recommended) or a follow-up?
3. Per-operation authority on the record (step 5): build it, or keep authority strictly per tool and leave the operation merges undone?
4. The rename of `propose_calendar_change`: yes or no.
