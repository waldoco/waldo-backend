# Health plane amendment (beta, staging)

Status: owner-ruled scope, not yet implemented. Applies to ADR-0081, ADR-0024 and the 21 June 2026 meeting note. Implementation lands in separate red-first PRs; migrations are staging-only and apply only after the owner approves the design note.

## Rulings applied
1. Recovery is the only score shipped in the first app stage. Form and Weight report "unavailable" with a reason until their inputs exist (intraday signals, calendar demand). ADR-0081's algorithm is re-versioned as `recovery.v1` (sleep, HRV, resting HR against the owner's own baseline); the view schema and registry change with it.
2. The owner's wearable readings and derived health context may reach model context and owner-channel replies end to end. This replaces the 28 Sep owner-typed-text-only ruling and the ADR-0081 "no numerics in prompts" row for the owner's own data.
3. The consent contract is the beta-mvp one (class, status, integer version, source/purpose evidence). Health ingest and consent tables follow in a migration PR after a design note. Staging only.
4. App Store, DPDP, residency and withdrawal-purge scope stay a hard gate before any outside user.
5. The 21 June note "health stays on-device, never auto-synced" is superseded by consent-bound server storage.

## What changes in the sanitiser (scope the owner approved)
- Structured health objects and health numerics stop hard-denying at model-bound destinations (system_prompt, internal_context, owner_reply) when the source taint is null (owner or system-derived). `health_value_leak` leaves the hard-reason set for those destinations.
- The derived view gets a non-Form schema and carries both `trigger_prompt` and `volatile_run` eligibility.
- A bounded read tool lets the agent pull daily or series readings on demand; the composer still injects only a compact derived view each turn.

## What stays blocked
- Third-party egress (send_message, draft_email, draft_document): health values blocked unless the owner explicitly asks to share a specific item.
- Externally tainted content (mail, web, files): redaction stays.
- Logs, audit records, R2 summaries, browser jobs: no health values.
- Traces: during alpha and beta, by owner ruling (10 October 2026), the staging Langfuse project captures model text for opted-in testers, health included. Production never captures text (enforced in code); revisit before production.
- Secrets, canaries, forget and withdrawal guarantees.
- Long-term memory: no bulk readings. Synced wearable readings and numeric pattern evidence (owner ruling, 10 October 2026) live in the Supabase health plane and are read live; memory holds patterns and pointers. Owner-stated readings are the exception below.
- Provider requests set `store: false`.

## Retention and access (recommendation the owner approved in scope, "90 d raw / 24 mo aggregate")
- Raw readings: 90 days in owner-only tables. Daily aggregates and scores: while the account is active, at most 24 months. All deleted when storage consent is withdrawn or the account is deleted. Withdrawing model use alone stops Waldo using health in conversation and deletes nothing (owner ruling, 10 October).
- Encrypted at rest and in transit; row-level security per owner; writes only from the ingest route with service credentials; agent reads through the signed owner-scoped RPC; raw reads leave count-only receipts.
- No health values in analytics, traces or error text.
- **Sleep debt in the model read.** `health_context_read` returns the row's `sleep_debt`, `debt_minutes` included, to the Worker, and only while the owner's model-use consent is live for the row's basis; what reaches the prompt is words alone, one for how much is owed and, when the row names one, one for its direction, never the minutes.


### Long history with consent (owner rulings 29 November 2026; accepted by the owner 30 November 2026)
Status: accepted by the owner on 30 November 2026. It takes effect per owner: raw readings past 90 days are kept only for an owner whose newest long_history row is granted. Every other owner keeps the 90-day limit above, which `retention-sweep.ts` enforces.
- **Why.** Waldo is a health agent: at onboarding it reads the owner's whole phone and wearable history once, to learn their baseline, with room for exploratory analysis (owner ruling, 29 November). Baselines need history: the owner's normal (28 days), how today sits against it, and the same week last year. Decision 6 of the rebuild rulings allows raw history beyond 90 days with the owner's consent.
- **Consent.** A separate, optional "long health history" consent per owner, asked in its own onboarding step (decision 22): what it is used for (baselines and year-over-year comparison), how long it is kept, an on/off, and delete. It is held in `waldo.health_long_history` (one row per owner, copy version, granted and withdrawn times), apart from `storage_compute` and `model_processing`, and a grant needs live storage consent; withdrawing it deletes raw readings older than 90 days at the next sweep and changes nothing else. The app changes it through `POST /app/v1/health/long-history` (grant or withdraw, epoch-checked, idempotent on request_id).
- **Retention.** With `long_history` granted: raw readings are kept while the account is active, with no age limit. Ingest accepts readings of any age and the sweep keeps them (`waldo.health_raw_horizon`, migration `20261129110000_health_long_history.sql`). Without it: 90 days, as above. Daily aggregates and scores keep their 24-month limit. Withdrawing storage consent or deleting the account still deletes everything.
- **Reads.** Long history is read through `waldo.health_daily_read` (per-day count, mean and sum per source, signal and method; no samples, times or methods blended), router-signed and turn-only like the other health reads. The values never reach logs, memory, R2 or third parties.
- **Deletion and withdrawal.** The owner can delete their health history at any time; withdrawing storage consent or deleting the account deletes everything, as above. Withdrawing `long_history` alone returns the owner to 90 days: the next sweep deletes every raw reading older than 90 days, and ingest stops accepting older ones.
- **What Waldo keeps from it.** What Waldo learns from the history goes to the owner's life model in words; numeric baselines stay in the health plane. Health consent is a core onboarding step; declining keeps the one-tap check-in and never blocks the owner.
- **Oura.** Oura's terms allow AI use only through its own connector, with no caching, so Oura history is not taken through the bulk upload.
- **Backfill.** After the consent step, the app uploads history as far back as the phone or provider holds, in chunks, idempotent and resumable; each chunk and the end of the upload are onboarding events in the owner's inbox (counts only). The backend takes it through the existing ingest; nothing is pulled without the grant.
- **Sweep.** `retention-sweep.ts` keeps raw readings past 90 days only for owners whose newest `long_history` row is granted, and for WHOOP readings under a copy-6 grant (below), and deletes the rest as today.

### WHOOP's whole history under copy 6 (owner ruling, 13 December 2026)
Status: ruled by the owner on 13 December 2026: one health consent covers WHOOP's whole history, without the separate long-history step.
- **Consent.** WHOOP's storage notice at copy 6 (`ONBOARDING_AND_CONSENT_2026-10-21.md`) tells the owner that Waldo reads their whole WHOOP history and keeps their WHOOP readings while the account is active. A live `storage_compute` grant for `whoop` on copy 6 or later is that consent; no `long_history` row is needed.
- **Retention.** WHOOP readings under that grant have no age limit: ingest accepts them at any age and the sweep keeps them (`waldo.health_raw_horizon(owner, source)`, migration `20261210100000_health_whoop_depth.sql`). Daily aggregates and scores keep their 24-month limit.
- **Scope.** WHOOP alone. Phone sources (Apple Health, Health Connect, Samsung) and WHOOP under copy 4 keep the owner's horizon: 90 days, or no limit with `long_history`.
- **Withdrawal.** Withdrawing WHOOP storage consent deletes every WHOOP reading, as for every source. There is no separate step that returns WHOOP to 90 days.

## Addendum: continuous ingest (owner decisions of 10 October 2026)
Design: `docs/app/HEALTH_INGEST_DESIGN_2026-10-10.md`. Contract: `packages/contracts/src/app/health-ingest.ts`.
- **Intraday window summaries.** The app may upload point records and window summaries (heart-rate min/mean/max, an RMSSD or SDNN value with its beat count, SpO2, respiratory rate, step and energy windows, workouts). They are raw readings under the retention above. Beat-to-beat series and the 24 h heart-rate stream stay on the phone. This reverses the app's earlier decision that intraday data never leaves the device. Consent copy version 2 names it.
- **Scores.** The backend computes the official scores from stored readings and is the only writer of `public.health_context_daily`. A phone may show a provisional score; a device score cannot become canonical by upload (ADR-0081 stands). Candidate-labelled scores may reach owner replies with their algorithm version.
- **HRV.** RMSSD is canonical. SDNN is accepted only as a labelled fallback with its own baseline and lower confidence, never blended.
- **Time.** Every upload carries an IANA zone and each reading its UTC offset. A day holding two zones is allowed and flagged. The owner-settings timezone stays the agent's default.
- **Zone vocabulary.** The stored row keeps `low|moderate|good|high|unknown` for every pillar, mapped by `packages/contracts/src/health/zone-bridge.ts`, direction by meaning (the heavier the day, the higher the stored word). Reads for the app use the meaning-bearing words.

## Addendum: the Brief's sleep chip (owner ruling of 13 October 2026)
Ruling: a chip on a Brief card may show last night's raw sleep duration (#1103 comments 6140376774 and 6140220362, item 6). ADR-0081's matrix keeps raw and normalised sleep duration out of the morning Brief DTO. This is the one exception, for one field at one destination.
- **Where it shows.** Only as the label of a `sleep` ref on a card's `latest` in the app's day view (`GET /app/v1/controls?view=day`). It shows for the owner's own authenticated session only.
- **Where it comes from.** It is filled when that view is read, from the Supabase health plane, through the signed `health_series_read`. The read covers one local day and `sleep_duration`, time asleep only. The owner's health storage consent covers it. Model-use consent is not needed, only because no model reads it.
- **When it is gone.** The chip is left out entirely, never shown empty or as zero, in three cases: there is no reading, storage consent is withdrawn, or the health connection is lost (the read fails or reports the owner not linked).
- **What never holds it on this path.** The card text on any surface, including the Telegram copy and push text. The model's input and output for the card, the card delivery record, Durable Object storage, R2, memory, traces, logs and metrics. On this path the number leaves the health plane only into that one response. Other paths keep their own rules: ruling 2's model context, the bounded read tool and the staging trace exception.
- **Proof before it ships.** Tests show that the stored card text and the delivery record never hold the duration. They show the label is absent without storage consent or without a reading, and that the Telegram copy carries no number. Before the chip is emitted, ADR-0081's matrix change and its destination fixtures land in waldo-brain.

## Addendum: what the owner tells Waldo (owner ruling of 22 October 2026)
Ruling on #1379 (comment 6343869643): what the owner tells Waldo about their own health may go into their memory, numbers included.
- **What is kept.** Readings and goals the owner states, through `remember`, the nightly pass, the memory flush before compaction and the notes-file migration. The owner's health notes setting turns this off for every writer but `remember`. A stated reading is kept as a dated statement ("On 22 Oct said resting HR was 52"), a goal as a standing entry the owner can replace. Only what the owner said: never an inferred condition or diagnosis, a government or insurance id, a medication dose, or someone else's health unless the owner asks. What counts as a stated reading or goal is the model's judgment, through its instruction.
- **What stays in the health plane.** Synced wearable readings are never copied into memory. They are read live with `get_health`, which wins for anything current.
- **What stays blocked, keyed on source.** A health number that arrives in externally tainted content (mail, web, MCP output) is not written to memory from that path: `remember` refuses one in a turn that read outside content, and the background writers hold one whose evidence is not the owner's own words, stated. A held reading keeps no fingerprint of its words. Lab values from those sources wait for the health-plane contract review. Logs, production traces, R2, metric labels and third-party sends or drafts still never carry the value.
- **Deletion.** These are ordinary claims: per-claim forget, topic forget and account deletion cover them in the owner's Durable Object.

## Egress: where health goes, under which consent and agreement (HEY-504, 30 November 2026)
Each kind of health data, the outside services it can reach, the consent that gates it and the agreement that covers it. Model provider is set by `WALDO_MODEL_PROVIDER` (Anthropic or OpenAI, the other as fallback when its key is deployed). "Owner to confirm" means this repository holds no signed data processing agreement or zero-retention arrangement for that row; until the owner confirms one, the row's provider sees the data under its standard API terms. Requests never ask a provider to retain data.

| Health kind | Reaches | Consent that gates it | Agreement |
|---|---|---|---|
| Synced wearable readings (phone, WHOOP), read live by `get_health` and the aggregate read | The turn's model provider (Anthropic or OpenAI), inside the owner's own turn | Per source: health `storage_compute` and `model_processing` both granted, checked on every read; the owner object's model-use copy (`healthModelUse`) for the inventory and per-tool gate | Owner to confirm (Anthropic DPA / OpenAI DPA, zero retention) |
| Derived scores and Form (Recovery, Strain, Weight series) | The turn's model provider, in the owner's turn | Same as the readings they are computed from | Owner to confirm |
| Health inbox facts (data landed, onboarding counts) | The turn's model provider | None needed: they carry no values, only that data arrived and counts | Owner to confirm |
| What the owner tells Waldo about their health (stated readings, goals; ruling of 22 October) | The turn's model provider; kept in the owner's memory | The owner's own words in their chat; the health notes setting turns off background writers | Owner to confirm |
| Meal and workout logs (`log_meal`, `log_workout`) | The turn's model provider when listed back | Health `storage_compute` live (HEY-487), else nothing is written | Owner to confirm |
| Long health history (onboarding upload) | Health plane only; aggregates to the model provider in the owner's turn | `long_history` plus storage and model use; for WHOOP, a copy-6 storage grant alone (ruling of 13 December) | Owner to confirm |
| Trace text in staging Langfuse (opted-in testers, ruling of 10 October) | Langfuse (staging project only; production captures no text, enforced in code) | Tester opt-in | Owner to confirm (Langfuse DPA) |
| Voice replies that speak health (ElevenLabs, Smallest) | The voice provider, when the owner asks for a spoken reply | The same per-turn health consent as the reply's text | Owner to confirm |
| A health figure in a web search query (Brave), a browser job (Browserbase, Browser Use) or a connected app's call, when the model puts one there for the owner's own research | That provider | The owner's model-use consent; the call is not fenced (owner rulings of 1 December 2026: the closed fence list in CLAUDE.md has no egress fence for it) | Owner to confirm |
| Third-party sends and drafts | Another person only through the owner's card, with recipient binding, and only an item the owner asks to share | The owner's approval on the card | Not applicable |
| Logs, R2 system archives, audit records, metric labels | Never carry health values | Not applicable: blocked | Not applicable |
| Oura readings | Not taken in bulk: Oura's terms allow AI use only through its own connector, with no caching. Oura readings the phone copied into Apple Health arrive as `apple` with their `origin` kept, for the owner to rule on | Owner to rule | Oura terms |

Withdrawal: withdrawing `model_processing` in the app turns the owner object's copy off before the database records it (fail closed), and the next turn's health read refuses (`test/health-withdrawal-next-turn.test.ts`).

## Addendum: the app source, consent without a device (owner rulings of 30 November 2026)
Status: written for the owner's review, not in force. Migration `20261201040000_health_app_consent.sql` is written and tested, not applied; it needs the owner's go.
- **Why.** An owner with no wearable can still tell Waldo how they feel with the 1 to 5 feel tap, and Form can be computed from the tap alone ("from what you told me"; FORM_SPEC section 7.3). Health storage consent was per device or provider source, so such an owner had no consent to keep a tap under.
- **What it is.** `app` is a health source for the owner's own word in the app, with no device or provider behind it. It takes the same two grants as every source, `storage_compute` and `model_processing`, through the existing consent route (`POST /app/v1/health/consents`) and the one-tap "Turn everything on" step (ruling 13 of 28 November): no new flow. Its grants carry their own copy, version 5. The app owns the wording; the notice must say that Waldo keeps what the owner taps about how they feel and may use it to compute their Form and plan their day. The copy needs the legal read the 28 November ruling asks for before it ships.
- **What it covers.** Feel taps (`waldo.health_logs`, kind `feel`). Like any live storage grant, it also lets meal and workout logs be kept. The derived row Form computes from a tap alone carries `app` as its basis and is never `accepted`: it is a candidate at the lowest source confidence.
- **What it never covers.** No readings are uploaded in its name: the Worker refuses an ingest or history chunk that claims it, `waldo.health_ingest` refuses the source, and `waldo.health_samples` does not admit it.
- **Model use.** The model reads a Form on the `app` basis only while both grants are live, checked on every read as for any source.
- **App revision.** Health contract revision 16 shows `app` consent rows; a build below it is shown none, since it parses the list strictly.
- **First run.** With both grants live, the first run's health step counts as connected, as for a cloud source. Owner to confirm this is wanted for an owner with no wearable.
- **Withdrawal.** Withdrawing its storage grant withdraws both purposes and deletes the owner's derived rows, as for any source. It does not yet delete the taps, or the meals and workouts, in `waldo.health_logs`; that is open and goes with the retention work in HEY-299. Account deletion removes them.

## Addendum: the model sees the Form curve and every health item (owner ruling of 1 December 2026)
The owner, 1 December 2026, verbatim: "leave the privacy review. Just start it… whatever the data, everything Waldo should be able to see it, the model should be able to see it, as simple as that." Asked to confirm the ruling as written here, the owner replied the same day: "yes, everything as I said".
- **What it supersedes.** It supersedes ADR-0081 §4 ("Not shown: the model context", brain line 453) and §5 condition (c) of the 1 December review (calendar day only), for the Form curve and for every health item the model reads added under this ruling. FORM_SPEC C15 is resolved by it.
- **What the model reads.** `query_health` view `form` returns one day's Form curve, live from the health plane (`health_scores_read`): the measured points that have passed and, for today only, the projected points, each labelled `measured` or `projected`. A day that is over shows no projection. Numbers are returned, under ruling 2 above.
- **Consent.** Model-use consent is checked on every read. Once it is withdrawn, the next read returns `unavailable` with reason `consent_withdrawn` and no points (`test/deep-reads-tools.test.ts`).
- **Where it goes.**
  - The result is turn-only: it reaches the model in the run that read it and is never written to memory or a ledger.
  - The owner's own channels (replies, the Brief, the owner's cards) are the model's call.
  - Third-party sends and drafts stay blocked unless the owner asks to share a specific item (What stays blocked, above).
  - Traces follow the ruling of 10 October: staging Langfuse captures text for testers who opted in, production captures none.
  - Logs, audit records, R2 and metric labels never carry it.

## Addendum: health in the conversation the model reads and the stores that keep it (owner ruling of 1 December 2026)
The owner's words, 1 December 2026: "we shoud have nothing to hide form model", and "whatever the data, everything Waldo should be able to see it", confirmed with "yes, everything as I said". On the same day the orchestrator ruled that this covers stored conversation text as well as what the model sees.
Status: the offloaded result keeps readings with the context PR (#2306). The model path, the compaction summary, carried tool rounds, the approved-call result and their forget coverage follow with the context wiring PR.
- **What changes.** Health readings reach the model whole at every taint, including readings in outside content such as the owner's mail, a connected app's result, or a web page. This replaces "Externally tainted content: redaction stays" above for model context (`internal_context`, `owner_reply`). The sanitiser still removes a credential or canary span in place, and still refuses one it can only see in a decoded view.
- **Conversation context, not memory.** Four stores keep readings whole. They are conversation context within the owner's authorization (CLAUDE.md), the same class as the transcript rows that already hold those readings. They are not the memory store, which holds memory files, the life model and Waldo's notes; "no bulk readings" and "synced readings are never copied into memory" still bind it. All four live in the owner's Durable Object.

| Store | Where | What it keeps | How long |
|---|---|---|---|
| Compaction summary | The chat's conversation store in the owner's Durable Object (SQLite, or the per-chat `conv:` store for a chat off the one timeline) | The model's summary of older turns, as written | As long as the chat's history: no age limit, until a forget or account deletion |
| Offloaded tool result (`read_tool_output`) | The responder's memory (`tool-output-store.ts`); never written to storage | A large tool result, credential and canary spans removed | Until the object is evicted, bounded per item and in total |
| Carried tool rounds (`turn_tool_rounds`) | The owner's Durable Object SQLite | Each reply's tool calls and results, for later turns. A synced health read keeps no arguments and no result: it is read again live | No age limit, until a forget or account deletion |
| Approved call's result (`approved_call` inbox fact) | The owner's Durable Object SQLite (`inbox_facts`) | What an approved connected-app call returned, up to the row bound | No age limit, until a forget or account deletion |

- **Forget.** A forget redacts the named text in all three durable stores (`conversation`, `turn_tool_rounds` and `approved_calls` in the owner object's forget list). The offloaded copy is the responder's memory and is never written to storage. Tests: `forget-offloaded-reading`, `forget-health-conversation-stores`, and the forget-reading test in `compaction-post-reply-owner-do`.
- **Account deletion** erases the owner's Durable Object storage, all four stores included.
- **Health consent withdrawal does not yet reach them.** Withdrawing `model_processing` stops new health reads, and withdrawing `storage_compute` deletes health-plane rows. Neither scrubs conversation text yet: not the transcript, compaction summaries, offloaded copies, carried rounds or approved-call results. The transcript already held readings before this ruling. That scrub is post-freeze work, and the owner decides whether and how it is built.
- **Retention past 90 days.** The three durable stores have no age limit, so a reading in them can outlive the 90-day raw limit above. They hold it whether or not the owner granted `long_history`. **Owner to rule**, under the 29 November ruling on longer history with consent, whether conversation stores follow `long_history` or keep their own rule. This addendum must state that rule before longer retention is relied on.
- **Egress unchanged.** None of the four goes to R2: the tool-output spill keeps its health floor (`tool-output-spill.ts`). None goes to logs, audit records, production traces, third-party sends or drafts. Staging trace text follows the 10 October tester opt-in above.
