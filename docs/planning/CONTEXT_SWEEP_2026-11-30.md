# Context sweep: where code still limits Waldo as an agent

Read at `origin/claude/rebuild-integration` a4cf1f05f (fetched 30 Nov 2026), with `git show` and `git grep` only. Paths are under `packages/runtime/src` unless they start with `contracts/`. "Staging-live" means the rule bites with the env.staging switches in `packages/runtime/wrangler.jsonc`. The 13 items already found are not repeated here.

Method. I grepped for cap constants (`MAX_`, `_LIMIT`, `PER_DAY`, `_CHARS`, `_TOKENS`, `_DAYS`, `.slice(`) across runtime and contracts, then read the context, memory, tool-loop, connector and schema files that hold them. Two read-only subagents swept regex and keyword judgment rules, tool hiding, and prompt hold-back text. I re-read their key lines: `owner-turn.ts:679`, `async-tools.ts:8`, `tools/live/google.ts` (the primary-only query), `mcp-tools.ts:135`, `inbox/views.ts:41`, `health/trigger.ts:268`, `browser.ts:172` and `messaging-behavior.ts` lines 179-213. I did not re-read every subagent line; rows that rest on the subagent alone say "(subagent)".

## 1. Summary

Findings: 52 new rows (N1-N52). Verdicts: 27 FIX, 15 KEEP, 10 ASK. Of the 52, 49 are staging-live, 1 bites only in production (N6), and 2 are dead or dormant (N29, N49).

The biggest new finding is the size of the window, not any one filter. Staging runs Sonnet 5.5, which has a 1M-token window (`contracts/model/context-budget.ts`). Yet:
- A chat's history is held to about 31k tokens.
- Everything older collapses into a summary of at most 2k tokens.
- Every request is bounded near 140k tokens by one 400k-character constant.

The 31k budget may be a deliberate cost and cache choice against the $15 per owner per month target: input is paid per token, not per window. Any larger budget needs a cost check first (see N1).

Top 15 FIX items, ranked by what the owner loses:

1. **N1. Chat history is held to 31,429 tokens.** Source: `conversation/context-budget.ts:26` (staging `WALDO_CALL_CEILINGS=1`). In a busy chat, Waldo forgets what was said a few days ago.
2. **N2. The compaction summary is capped at 2,000 tokens.** Source: `conversation/compaction.ts:18`. Everything older than the window becomes about a page, and decisions and promises thin out with each re-compaction.
3. **N8. One 400,000-character constant bounds every model's input.** Source: `contracts/memory/sanitise.ts:43`. That is about 142k tokens on a 1M model.
4. **N11. The pinned profile and facts blocks are capped at 1,500 and 3,000 characters.** Source: `memory/claims.ts:95-96`. "Who the owner is" is about 1,100 tokens in every run.
5. **N15. The memory workers can only read memory.** Source: `tasks/profiles.ts:22, 56-59`, which I re-read. This covers the weekly review, the nightly pass, the sources pass and the constellation join. They cannot check calendar, mail or health before they strengthen or retire a claim.
6. **N14. The weekly review reads only the last 150 items, each clipped to 300 characters.** Source: `memory/weekly-review.ts:50, 57`. A busy week loses its earliest feedback silently.
7. **N5. Large tool outputs lose their tail.** Source: `conversation/tool-output-store.ts:27, 31`. Past 64k characters per item, the rest "is NOT retrievable".
8. **N35. The health inventory covers only the last 30 days.** Source: `channels/health-context.ts:338`. The model never learns that older history exists.
9. **N30. Calendar event descriptions are cut at 2,000 characters.** Source: `connectors/google.ts:1320`. Agendas and pre-read links past that point are lost before prep.
10. **N38. Standing orders and quests are capped at 3,000 characters each.** Source: `context-budget.ts:27` (`WALDO_CONTEXT_CAPS=1`). Some of the owner's own scheduled instructions drop out of the run.
11. **N28. The chat-turn "what came in" read covers only Gmail's Primary tab.** Source: the `get_communication` handler in `tools/live/google.ts` (about line 547). Loop runs still see every mail as an inbox fact, minus Spam and Trash, so the gap is in chat turns.
12. **N20. The connected-app tool search hides any tool with no literal word overlap.** Source: `connectors/mcp-tools.ts:135`.
13. **N50. The live V2 prompt still holds fixed counts.** Source: `prompt/messaging-behavior.ts:180, 182, 184, 195`, for example "one number at most" and "ask at most one question". This contradicts its own line 198, "Don't ration messages by a count".
14. **N22. Task counts are capped per turn and in total.** Source: `tasks/jobs.ts:110-114`: 3 per turn, 10 open, 5 steers. Research cannot fan out.
15. **N12. At most 12 health patterns, inside 1,200 characters, reach a turn.** Source: `owner-turn.ts:615`.

Next after the top 15: **N6** (production only). Decisions and memory writes run on the auxiliary model with 4k output and no cache unless `WALDO_STRONG_ROLES=1`.

These moved to ASK because they touch a ruling or a fence:
- **N19:** long tools are hidden from brain runs, by the ruled Claude Code pattern.
- **N3:** the compaction summary drops health numbers, which the synced-readings fence touches.

## 2. Findings

Status: S = staging-live; P = production only; D = dead or dormant.

### Context window, history and tool results

| # | file:line | Quote (at most 20 words) | What it blocks, in user terms | Status | Verdict | Replacement |
|---|---|---|---|---|---|---|
| N1 | conversation/context-budget.ts:26; compaction.ts:43 | `historyTokens: 31_429, chatCeilingTokens: 57_143, jobCeilingTokens: 35_714` | A chat's history is held to about 31k tokens on a 1M model; older turns survive only in the summary. This may be a cost choice: input is paid per token. | S (`WALDO_CALL_CEILINGS=1`) | FIX | [proposed] Derive the budget from the active model's window (for example 100-200k on Sonnet 5.5), in stepped cuts so the cache holds. First measure cost per turn with caching against the $15 target; that cost is unverified here. |
| N2 | conversation/compaction.ts:18 | `maxOutputTokens: 2_000,` | Everything compacted becomes at most about 1,500 words. Decisions and promises thin out across re-compactions. | S (`WALDO_COMPACTION=on`) | FIX | Raise to about 8-16k tokens. Keep the fixed sections. The memory flush and `search_episodes` stay the route to verbatim text. |
| N3 | conversation/compaction.ts:58 | `Health: only the owner's own qualitative statements, never a number, score or measurement.` | An owner who says "my resting HR is 48 now" loses the number after compaction. The 22 Oct ruling allows keeping owner-stated numbers. But the summary is a stored copy, and the chat also holds synced readings Waldo quoted back. | S (`WALDO_COMPACTION=on`) | ASK | Keep owner-stated numbers only through a source-aware path: the memory flush writes dated owner statements from owner rows, not from Waldo's replies. A prompt cannot tell the two sources apart. |
| N4 | owner-turn.ts:832-833; context-budget.ts:27 | `clearToLatest: { atChars: access.contextCaps.clearAtChars, keep: access.contextCaps.keepLatest }` | Past 120k characters of results, older results in a turn are cleared to a note. They are stored and re-readable. | S | KEEP | Matches Anthropic's tool-result clearing. Raise the threshold with N1 and N8. |
| N5 | conversation/tool-output-store.ts:27, 31; tool-loop.ts:28-29 | `the tail is NOT retrievable - re-run the tool with narrower arguments` | A long document, export or page past 64k characters per item, or 512k per turn, cannot be read to the end. | S, P | FIX | Spill whole outputs to R2, keyed by owner and call. `read_tool_output` pages by offset. Delete with the turn's forget path. |
| N6 | llm/owner-routes.ts:87; owner-turn.ts:378 | `{ provider: PROVIDER_OF[model], model, cache: 'none', max_tokens: 4096 }` | Without strong roles, decisions and memory writes run on the auxiliary model with 4k output and no cache. | P (staging `STRONG_ROLES=1`) | FIX | One model everywhere (28 Nov ruling): turn strong roles on in production, or delete the auxiliary role for judgment. |
| N7 | tasks/one-loop.ts:22, 113 | `RUN_CONTEXT_CAP = Math.floor(Math.min(...(Object.keys(MODEL_CONTEXT_SPECS)` | A loop run's page of new facts is sized for the smallest model (Gemma, 128k), halved, even on Sonnet 1M. It pages and never drops. | S (`ONE_LOOP=1`) | FIX (low). This mitigates already-found #5: the page is sized so the job prompt is never middle-cut. | Size the page from the model that will run it. Keep `INBOX_PAGE=50` with a cursor. |
| N8 | contracts/memory/sanitise.ts:43; conversation/window.ts:22 | `export const MODEL_CONTEXT_MAX_CHARS = 400_000;` | Caps every request near 140k tokens, whatever the model. | S, P | FIX | Make it a per-model value from `MODEL_CONTEXT_SPECS`. Keep it as a schema bound only for sanitiser preflight. |
| N9 | llm/time-budget.ts:37, 44 | `TURN_TIME_BUDGET_MS = 120_000` … `TOOL_ROUNDS_PER_TURN_BUDGET = 25` | A reply or an unalarmed job gets 2 minutes and 25 rounds. | S, P | KEEP | Loop breaker. Long work belongs in task workers (ruling 1). |
| N10 | channels/now-frame.ts:12, 21-22 | `...own.slice(0, MAX_REMINDERS)` … `and ${own.length - MAX_REMINDERS} more` | Shows 15 reminders and counts the rest. | S | KEEP | Paging with a count; a tool lists all. |

### Memory and the life model

| # | file:line | Quote | What it blocks | Status | Verdict | Replacement |
|---|---|---|---|---|---|---|
| N11 | memory/claims.ts:95-96, 1569-1586 | `PROFILE_BLOCK_MAX_CHARS = 1_500; FACTS_BLOCK_MAX_CHARS = 3_000;` | Every run sees about 1,100 tokens of pinned "who the owner is". Pins past that are named "more pinned" and dropped from view. | S | FIX | One living profile page, budgeted in tokens (for example 6-10k). Past it, the life-model inventory plus `read_memory`. |
| N12 | memory/claims.ts:1549; owner-turn.ts:615; context-composer/admission.ts:284-285 | `fittingLines(shown.slice(0, HEALTH_PATTERNS_MAX), CONSTELLATION_BLOCK_MAX_CHARS)` | At most 12 health patterns of 182 characters, inside 1,200 characters, reach a turn. Other departments' spots are unseen. | S (`MEMORY_BODY_PATTERNS=1`) | FIX | List patterns by department in the inventory. Read each department whole by tool. |
| N13 | memory/claims.ts:446, 642 | `const RECALL_CAP = 24;` | One recall returns at most 24 claims. `read_memory` names the omitted ids. | S | KEEP | Pagination. |
| N14 | memory/weekly-review.ts:50, 57, 82 | `return [...messages, ...declined].slice(-ITEMS_MAX);` | The weekly review reads only the last 150 sends and reactions, each clipped to 300 characters, and keeps 40 proposals. | S | FIX | Give the worker the week as paged facts with a cursor. Read lines whole. Drop the 40-proposal cut; spend bounds it. |
| N15 | tasks/profiles.ts:22, 56-59 (re-read) | `WEEKLY_REVIEW_READER: readonly ToolName[] = ['read_memory', 'read_tool_output']` | The weekly review, nightly pass, sources pass and constellation join cannot read calendar, mail or health. Spots cannot be checked against evidence. | S | FIX | A read-only reader profile: memory, inbox facts, calendar, mail search, `query_health` under consent. Workers still hold no write, send or approve tools. |
| N16 | owner-turn.ts:679 (memory clause, subagent) | `activeOwnerTurn ? activeOwnerTurn.memoryWrites !== false : handler.name === 'remember' && !ownerTurnActive` | Loop runs and jobs cannot forget. Some background runs cannot remember. | S | ASK | Forget stays the owner's act. Waldo's own revise and retire should be offered on every run as life-model ops (ruling 11). |
| N17 | memory/worker-brief.ts:12-13, 28 | `const NAMED_MAX = 20; const TEXT_MAX = 600;` … `claim.origin !== 'untrusted'` | A task names at most 20 entries, each clipped to 600 characters. Notes learned from mail are left out of the brief. | S | FIX (low) | Whole named entries. Include outside notes labelled, as recall already does under `MEMORY_OUTSIDE_NOTES`. |
| N18 | output/told-today.ts:27, 59 | `TOLD_TEXT_MAX = 8_000;` | A told-today row longer than 8k characters is cut. | S | KEEP | A sound row bound. A Brief is shorter. |

### Tools and workers

| # | file:line | Quote | What it blocks | Status | Verdict | Replacement |
|---|---|---|---|---|---|---|
| N19 | owner-turn.ts:679; async-tools.ts:8 | `!(asyncTools() && OWNER_TURN_LONG_TOOLS.has(handler.name))` | `read_drive`, `browse_page`, `browse_act` and `delegate_task` are hidden from brain runs. To glance at one link, Waldo must start a task and answer later. | S (`WALDO_ASYNC_TOOLS=1`) | ASK | This is the ruled Claude Code pattern: the brain never does long work. The open question is whether reading one link or one short file is long work. If not, offer a bounded inline read under `READ_TOOL_TIMEOUT_MS`. |
| N20 | connectors/mcp-tools.ts:127-135; mcp-connections.ts:764 | `scored.filter((row) => row.score > 0).sort(...)` | Connected-app tool search hides every tool with zero word overlap once any tool matches. | S (`WALDO_MCP_SERVERS` set) | FIX | Return all tools ranked, or the list of names and descriptions, and let the model pick. |
| N21 | owner-do.ts:5362 | `Result (external content, bounded): ${JSON.stringify(out.result).slice(0, 300)}` | After the owner approves a connected-app call, Waldo keeps only 300 characters, and the result never re-enters context. Waldo cannot report what came back. | S | ASK | Return it as an external-labelled fact to the next run (taint carried), not cut. |
| N22 | tasks/jobs.ts:103, 110-114, 121; conversation/subagent.ts:19 | `TASK_MAX_OPEN = 10; TASK_MAX_PER_TURN = 3;` | At most 3 tasks per turn, 10 open and 5 steers. "Research these 5 suppliers" cannot fan out. | S | FIX | Keep `TASK_MAX_RUNNING=3` and `MACHINE_MAX_RUNNING=2` as concurrency (queue, never refuse). Replace the open, per-turn and steer counts with a per-owner spend budget and the loop breaker. |
| N23 | channels/opened-files.ts:6, 18 | `if (... opened.size >= OPENED_FILES_PER_TURN ...) return 'limit_reached'` | Waldo can open two files per turn. "Compare these three PDFs" fails. | S | FIX | Bound by total attachment bytes or tokens per call, not by count. |
| N24 | tools/dispatcher.ts:207, 218, 221 | `const HANDLER_ERROR_CHARS = 500;` | A tool that throws shows 500 characters of its error. Typed tool errors get 2,000, stored when longer. | S | KEEP | Enough for retry hints (ruling: errors stay in the transcript). |
| N25 | owner-do.ts:5751; tools/loader.ts:68 (subagent) | `this.env.ONE_LOOP === '1' ? [...(this.appBound() ? PHONE_TOOLS : []), ...HEALTH_READ_TOOLS]` | Non-core tools need a `find_tools` hop. | S | KEEP | This is the one-catalogue design. Track how often the model misses a tool it needed. |
| N26 | conversation/tool-loop.ts:333 (subagent) | `!(browsingWithheld && BROWSE_TOOLS.has(tool.name))` | After `auth_failed`, browse tools are withheld for the rest of a worker's attempt. | S (workers) | KEEP | A configuration fact that cannot clear mid-turn. |
| N27 | tasks/profiles.ts:62; profile-tools.ts:41 (subagent) | `holdsPrivateAndEgress(tools) && outsideInstructions(row) ? withoutEgress(tools) : tools` | A task briefed from outside text loses web tools unless the owner approved. | S | KEEP | The egress fence after outside content. |

### Mail, calendar and connectors

| # | file:line | Quote | What it blocks | Status | Verdict | Replacement |
|---|---|---|---|---|---|---|
| N28 | tools/live/google.ts (get_communication, about line 547); connectors/google.ts:1084 | ``const query=`in:inbox category:primary after:...` `` | The chat-turn "what came in" read skips the Updates, Promotions, Social and Forums tabs: bills, bank alerts, flights, school mail. Inbox facts for loop runs drop only Spam and Trash, so the gap is the chat read. | S, P | FIX | Ruling 7: every mail is a fact, minus Spam and Trash. Query `in:inbox -in:spam -in:trash`, page with a cursor, and show Gmail's category as a label. |
| N29 | connectors/google.ts:1365, 1392 (subagent) | `const NOT_NEWS = ['DRAFT', 'SENT', 'SPAM', 'TRASH', 'CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_UPDATES'` | Category deny-list in `mailDelta`. Its only caller passes `mailDelta(null, 1)`. | D | FIX | Delete it so it cannot come back. |
| N30 | connectors/google.ts:1320 | `{ description: event.description.trim().slice(0, 2000) }` | A meeting agenda, dial-in block or pre-read list past 2,000 characters is lost before prep. | S, P | FIX | Keep the whole description (store-offloaded like a mail body), paged by offset. |
| N31 | tools/live/google.ts:125 | `export const MAX_ACCOUNTS_PER_READ = 5;` | One read covers 5 accounts and names the rest. | S | KEEP | Request budget; names what was not read. |
| N32 | inbox/views.ts:41, 46; tools/live/deep-reads.ts:27 | `(!!name && name.length > 2 && text.toLowerCase().includes(name))` | The person view matches by name substring: "Sam" pulls in "Samsung review". Nicknames are missed. | S | FIX | Match by People-map ids and email addresses. Let the model judge borderline items, which it sees labelled. |
| N33 | contracts/tools/schemas/reads.ts:255 | `days: z.array(weatherToolDaySchema).min(1).max(2),` | Weather covers today and tomorrow only. A week plan or trip cannot use the forecast. | S (`DEVICE_WEATHER=1`) | FIX (low) | Accept a range up to the provider's forecast horizon. |
| N34 | contracts/tools/schemas/reads.ts:43, 56, 58 | `HEALTH_READ_MAX_DAYS = 31` … `HEALTH_READ_MAX_HOURLY_DAYS = 2` | One health read spans 31 days (hourly: 2). A six-month trend takes six calls. | S | FIX | Keep the bounds per granularity, and add weekly and monthly aggregates over long ranges, so month-scale Form planning is one call. |
| N35 | channels/health-context.ts:338, 556-564 | `the owner's live sources sent in the last thirty local days` | The inventory shows only the last 30 days. The model never learns older history exists. | S (`HEALTH_INVENTORY=1`) | FIX | Add the earliest date and day count per kind. The model reads what it needs. |
| N36 | contracts/tools/schemas/reads.ts:185-189 | `PHONE_CALENDAR_TOOL_MAX_EVENTS = 100;` … `at most sixteen days` | Phone calendar reads are paged at 100 events and 16 days, with counts of what lies past the page. | S | KEEP | Pagination with counts. |

### Health consent and judgment-by-keyword

| # | file:line | Quote | What it blocks | Status | Verdict | Replacement |
|---|---|---|---|---|---|---|
| N37 | ingress/health-consent.ts:17; tools/loaded.ts:41 | `return { consent: 'unasked', readable: healthSharedLately(kv, now) };` | An owner never asked about model use of health can be read only if health was seen in the last 3 days. After a 4-day gap, health goes dark. | S | ASK | The owner rules what "never asked" means. Then delete the 3-day stand-in, which is the ruled "3-day health-tool window". |
| N38 | conversation/context-budget.ts:27; standing-orders.ts:101-112 | `standingOrdersChars: 3_000, questsChars: 3_000, whatsNewChars: 1_200` | Past 3,000 characters, scheduled standing orders drop from context (every-turn ones are kept); quests likewise. | S (`WALDO_CONTEXT_CAPS=1`) | FIX | Owner instructions are standing files (ruling 3). Show them whole, or show the inventory with ids and a read tool. |
| N39 | health/trigger.ts:268, 276-279, 474, 605; owner-do.ts:5588 | `const HEALTH_SUBJECTS = ['recovery', 'form', 'load', 'health', 'sleep', 'hrv', 'readiness', 'strain'];` | Calendar proposals whose title or fields contain these words, or zone words, are refused. "Light lunch", "Fill in form" and "Load the van" can never be moved by the health trigger or the planning Brief. | S (`PLANNING_BRIEF=1`) | ASK | The fence is real (no health reasons in Google fields, ADR-0081). The keyword test is judgment. The model writes the field, and a fence refuses only stated health readings or the owner's private labels. |
| N40 | tools/live/browser.ts:172, 178, 236 | `/\b(submit|pay|payment|purchase|checkout|order|book|buy|send|post|publish|delete|remove|...` | A click on "Order history", "Book reviews" or "Remove filter" stops research cold. | S | ASK | Card-before-commit is a fence. Detect commits structurally (form submit, payment fields, method) plus the model's declared intent, not by link text. |
| N41 | tools/why-trail.ts:32-33, 77 (subagent) | `\b(?:...|slept|readiness|strain|hr|bpm|heart|kg|kcal|calories)\b` | A "why" step with a digit and a health word disappears from the owner's explanation, for example "Moved 2 meetings to protect your form". | S (`WHY_TRAIL=1`) | FIX | The trail is the owner's own app view; owner-channel health is allowed (beta ruling). Scrub only where it leaves for logs. |
| N42 | memory/claims.ts:2092, 2211 (subagent) | `(body && BODY_DIGIT.test(text))` | Any body or mind pattern with a digit is refused, for example "Runs 5k on Sundays" or "Sleeps badly before 6am flights". | S | ASK | Synced readings stay out (fence). Owner-stated numbers may be kept (22 Oct). Refuse by source, not by digit. |
| N43 | channels/app-calendar-day.ts:84 (subagent) | `category: guests > 0 ? 'meeting' : 'other',` | The app never shows a solo event as training or travel. | S | FIX (low) | Category from the event's own type or a model label. |
| N44 | tasks/loop-run.ts:41, 51; output/first-report.ts:41; home-card.ts:36; waldo-notes.ts:48 (subagent) | `if (topics.some(topic => line.toLowerCase().includes(topic)))` | Forget matches by substring and over-deletes ("Ann" also clears "annual"). | S | KEEP | The erase-safe direction. |

### Outreach counts and prompt text

| # | file:line | Quote | What it blocks | Status | Verdict | Replacement |
|---|---|---|---|---|---|---|
| N45 | channels/loops.ts:25, 51 | `You have set ${today} follow-ups of your own today, the most allowed` | 48 self-set follow-ups per rolling day. | S | KEEP | Backstop. Fold it into the ruled breaker of about 60 runs an hour, which pages us. |
| N46 | channels/reminders.ts:30 | `OUTSIDE_REMINDERS_PER_DAY = 48;` | Past 48 reminders set after outside text, a reminder goes on a card. | S | KEEP | Backstop after outside content. |
| N47 | output/live-sync.ts:16, 119; channels/expo-push.ts:47 | `if (sent >= SILENT_PUSH_DAILY_MAX) { deps.log('silent_daily_max', 0); return 'daily_max'; }` | After 48 silent pushes, or 60 reply pushes, in a day, the closed app stops hearing about new data or replies. | S | ASK | APNs throttles silent push, so a provider bound is fair. Confirm the numbers against Apple and Expo guidance, and let reply pushes fall back to a coalesced push rather than none. |
| N48 | owner-do.ts:6129 | `takeWakeTurn(storage.kv, local.slice(0, 10), wakeTurnsPerDay(this.env.WAKE_BRIEF_TURNS_PER_DAY))` | 3 wake-Brief turns per day. | S [inference: may be held under `ONE_LOOP`] | FIX | Ruling 2: no daily cap. Delete with the old path. |
| N49 | channels/day-cards.ts:417, 479 (subagent) | `CARD_RETRIES_PER_DAY = 3;` | 3 card retries per day. | D (day cards held by `ONE_LOOP`) | FIX | Delete at retirement. |
| N50 | prompt/messaging-behavior.ts:180, 182, 184, 195 | `One dry line at most, one number at most and only when it explains what you did.` | Fixed counts on numbers, teases, length and questions. They contradict line 198, "Don't ration messages by a count". | S (`WALDO_PROMPT_V2=1`) | FIX | State the intent (brief, one clear point, ask only what is theirs) and drop the counts. |
| N51 | prompt/messaging-behavior.ts:211, 179, 213 | `Raise a health signal unprompted only when it changes what they should do today, they asked` | Waldo mentions health unprompted only under listed conditions, in the health vertical. | S | ASK | The owner decides how forward health talk is; then an eval, not a rule list. |
| N52 | prompt/messaging-behavior.ts (about 35 live V2 lines); tasks/lane.ts:112, 118; tasks/loop-jobs.ts:88-90 (subagent) | `give one suggestion, not a menu` | Style guidance: one move, say-once, silence as an outcome. | S | KEEP | Judgment guidance, not a cap. Review it with N50. |

Fences confirmed and not counted as findings: the dosing fence, the sanitiser's secret and health-number detection, the egress guard and canaries, `owner-words.ts` unit checks, the recipient extraction in `approvals.ts:2065`, `/stop` as an exact command, and `withoutEgress` after outside text.

## 3. ASK items (need an owner ruling)

1. **N37. What "never asked" means for health model use.** Today the rule is readable only if health was seen in the last 3 days. Options: (a) treat "never asked" as off and ask at onboarding (ruling 22, one consent step per source); (b) treat sharing health with the app as consent. I recommend (a), then delete the stand-in.
2. **N39. Health words in calendar proposals.** Keep the ADR-0081 fence (no health reasons in Google fields). Should the check move from a keyword list to "no stated readings, no private body labels", with the model writing the title? I recommend yes.
3. **N40. How the browser decides a click commits something.** Today it matches link text. I recommend structural detection plus the model's declared intent, with a card for declared commits.
4. **N42. Body patterns that contain digits.** Should owner-stated ones be kept ("Runs 5k on Sundays")? The 22 Oct ruling suggests yes. Synced-reading digits stay out.
5. **N16. Memory tools on Waldo-started runs.** Waldo's revise and retire ops on all runs (ruling 11), with forget kept as the owner's act. Agree?
6. **N21. Results of approved connected-app calls.** Should they return to the brain as an external-labelled fact? Today 300 characters land in the receipt only.
7. **N47. Silent and reply push daily limits (48 and 60).** Are these provider rules or our own caps? If ours, replace them with coalescing.
8. **N51. Unprompted health talk.** How forward should Waldo be about health in the health vertical? Decide the intent, then evaluate it instead of encoding conditions.
9. **N19. Is reading one link or one short Drive file "long work"?** The ruling sends long work to task workers. I recommend an inline read bounded by the read timeout, with the model choosing a task for anything bigger.
10. **N3. Owner-stated health numbers across compaction.** Keep them as dated statements written from the owner's own rows by the memory flush. The summary itself stays number-free, because it cannot tell owner-stated numbers from synced ones.

## 4. How other harnesses handle this

**Prompt and context ceilings.**
- Claude Code and the Agent SDK run close to the model's full window. They auto-compact only when usage nears the limit (by default high-80s to 90-some percent [inference on the exact threshold]), and the user can run `/compact` at will.
- Anthropic's API gives Sonnet- and Opus-class models 200k by default and 1M on the long-context models (Waldo's roster records 1M for Sonnet, Opus and Haiku 5.5).
- OpenAI's Responses API offers `truncation: "auto"`, which drops middle items only when the window overflows.
- LangGraph imposes nothing: the checkpointer keeps full state, and trimming (`trim_messages`) is opt-in.
- Hermes compresses only when near the limit: it summarises the middle and protects the head and the latest turns [inference on details].
- None of them holds history to a few percent of the window as policy. Waldo's 31k-token history budget is the outlier.

**Tool output size.**
- Claude Code truncates shell output at about 30,000 characters (`BASH_MAX_OUTPUT_LENGTH`).
- It caps MCP output at about 25,000 tokens by default (`MAX_MCP_OUTPUT_TOKENS`), and its file reads page by line offset and limit.
- In newer versions, large outputs are written to a file the model can read in parts [inference].
- The pattern is to keep a head inline and page the rest. Waldo's `capToolOutput` and `read_tool_output` match this, apart from the 64k-per-item tail loss (N5).

**History clearing and compaction.**
- Anthropic's context editing (`clear_tool_uses_20250919`) clears old tool results past a trigger (default 100k input tokens). It keeps the latest 3 tool uses by default, with `exclude_tools` and `clear_at_least` options.
- A thinking-clearing strategy exists alongside it.
- Server-side compaction is now offered for recent models [inference on name and defaults].
- OpenClaw prunes old tool results in a cache-TTL-aware way. Before it compacts, it runs a "memory flush" turn that asks the model to write durable notes [inference on details].
- OpenAI's Agents SDK has Sessions (SQLite and others) that store full history. Trimming or summarising sessions are cookbook patterns, not defaults [inference].
- Waldo already has the right pieces: clearing that keeps the latest 3, a memory flush, structured compaction and the stepped window. Only the sizes are wrong.

**Memory recall.**
- Anthropic's memory tool (`memory_20250818`) is a client-side `/memories` directory. The model lists, reads and edits files on its own, with no relevance scoring in code.
- Claude Code loads `CLAUDE.md` files whole at start and the first part of its auto-memory index [inference: about 200 lines]. The rest is read on demand.
- LangGraph's Store gives namespaced long-term memory with optional semantic search (`search(..., limit=10)` by default), which the agent calls as a tool.
- OpenClaw keeps `MEMORY.md` plus daily notes and a hybrid BM25 and vector `memory_search` tool [inference].
- Hermes keeps small bounded `MEMORY.md` and `USER.md` files that it curates itself, plus FTS5 search over past sessions [inference on the char bounds].
- Common shape: a small always-loaded index or profile, everything else by model-driven search and read. Waldo's 4.5k-character pinned blocks fit this shape. They need a token budget large enough for a real profile page, plus an inventory.

**Caps.**
- The Agent SDK exposes `maxTurns` and a USD budget option [inference on the exact name, `maxBudgetUsd`].
- The OpenAI Agents SDK has `max_turns` (default 10) and raises `MaxTurnsExceeded`.
- LangGraph has `recursion_limit` (default 25 super-steps).
- None ships daily message caps or per-kind counts. Bounds are turns, money and time, with the model deciding inside them.

**Best fit for Waldo on Workers and Durable Objects:**
- **History.** Keep the conversation whole in DO SQLite. Size the model view from the active model's spec: start at about 200k tokens on Sonnet 1M, in stepped cuts so the cached prefix holds. Compact at about 70% of that budget into a structured summary of up to about 16k tokens, after a memory flush. `search_episodes` (FTS5) stays the verbatim route.
- **Tool results.** Use Anthropic-style clearing (keep the latest 3, trigger near 100-150k). Spill every result past the inline head to R2 under `owner/{id}/tool-output/{call}`, page it with `read_tool_output`, and delete it with forget.
- **Memory.** Use the memory-tool shape over the life model: an always-loaded profile page of about 8k tokens plus an inventory (counts per kind and department, with date ranges), and FTS5 or semantic `read_memory` for the rest. No relevance selection in code.
- **Long work.** Task workers (`TaskWorkerDO`) with read-only profiles that can see the evidence. Workflows for backfills. Queues for ingress.
- **Caps.** A per-run and per-owner spend ledger against the $15 target and the $50 stop, plus the hourly loop breaker and per-turn time. Delete the count caps (N22, N23, N48, N49).

## 5. What I did not check

- I read no files outside `packages/runtime/src` and `packages/contracts/src`, and I did not read the Supabase health-plane functions (for example, limits inside `health_inventory_read`).
- I did not read every line of `channels/owner-do.ts` (about 7k lines) or `owner-turn.ts`. Hiding inside large inline expressions may remain.
- I took several rows from subagent reports and re-read only their key lines; those rows say "(subagent)". Line numbers there may be off by a few.
- I did not run anything: no tests, no smoke turn. Every status comes from reading switch values and source, not from staging traces. Whether N48 still runs under `ONE_LOOP` is unverified.
- I did not verify the provider limits named in N47 (APNs and Expo push budgets), and I did not check Brave `web_search` key availability on staging.
- I did not open the iMessage, WhatsApp and Telegram channel transport limits; I treated them as surface rules.
- The "How other harnesses handle this" section is from memory, not fetched docs. Items marked [inference] need checking before an ADR cites them.
