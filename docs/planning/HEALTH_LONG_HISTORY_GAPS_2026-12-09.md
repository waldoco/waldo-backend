# Long health history with consent: what exists, what is missing (9 December 2026)

Status: plan for the owner's review. Nothing here is applied, merged or deployed. No code ships before the owner's go.

Question asked: can Waldo keep an owner's health history beyond 90 days, with consent, so a first-day read covers years of
Apple Health or Health Connect history?

Short answer: the backend can, and has been able to since 30 November. The 90-day cap the brief describes is the old
`main` checkout (`08ec7401e`, 30 November). Current work is on `beta-mvp` (`29bbc2bab`). There, long history is built,
tested, applied on staging and in force in the amendment. What stops a first-day read today is the app. It has no consent
screen, never calls the long-history route, and its live sync reads 89 days.

## 1. What already exists on beta-mvp

| Piece | Where | State |
|---|---|---|
| Consent, one row per owner, with copy version, epoch, and granted and withdrawn times | `supabase/migrations/20261129110000_health_long_history.sql:23` (`waldo.health_long_history`) | Written and tested. Recorded as applied on staging in the 30 Nov one-loop cutover (138 applied, last `20261130020000`). Not re-checked against hosted history today. |
| Grant or withdraw: epoch-checked, idempotent on request_id; a grant needs live storage consent | same file, `health_long_history_change`; route `POST /app/v1/health/long-history` (`packages/contracts/src/app/health-history.ts:64`) | Live, unused by any app build (`docs/app/APP_INTEGRATION_GUIDE_2026-12-02.md:127`) |
| Horizon: no limit while granted, 90 days otherwise | `waldo.health_raw_horizon`, same file `:65` | Live |
| Ingest drops readings older than the horizon | `health_ingest`, latest `20261202100000_health_more_kinds.sql:227` | Live |
| Retention sweep deletes raw readings older than the horizon | `health_retention_apply` / `health_retention_sweep`, `20261129110000:292`, `:315` | Live, daily at 03:17 UTC (`packages/runtime/wrangler.jsonc:262-263`) |
| Onboarding history upload: chunked, resumable per kind, never moves the live anchor | `health_ingest` history mode, `health_history_progress`, `/app/v1/health/history{,/chunk,/finish}` | Live, unused |
| Reads over long history: per-day aggregates in 400-day pages, and aggregates over any window | `health_daily_read`, `health_aggregate` (`20261202110000_health_more_kinds_query.sql`); runtime `packages/runtime/src/tools/live/health.ts:26-28`, `deep-reads.ts:79` | Live |
| Amendment section "Long history with consent" | `docs/app/HEALTH_PLANE_AMENDMENT.md:33-43` | Accepted by the owner, 30 November |
| pgTAP: grant needs storage; 90 days without grant; ten-year reading kept with grant; withdrawal returns to 90 days at the next sweep; cursors dropped; epoch and idempotency | `supabase/tests/waldo_health_long_history.sql` | In the suite |

The amendment already answers the brief's three questions: what consent looks like, what withdrawal and account deletion do,
and what stays at 90 days:
- **Consent:** a separate, optional choice in the onboarding health step, with an on/off control.
- **Withdrawal:** returns the owner to 90 days at the next sweep.
- **Storage withdrawal or account deletion:** deletes everything.
- **Still at 90 days:** request receipts, tombstones and medication doses.

The open items are below.

## 2. Remaining 90-day caps, and whether each should move

| Cap | Where | Recommendation |
|---|---|---|
| App live sync reads 89 days | waldo-app `src/agent/healthIngestRunner.ts:22` (`BACKFILL_DAYS = 89`) | Leave it. The history runner in app #324 reads the older history; the live runner stays as it is. |
| iOS refuses a cursor older than 90 days | waldo-app `modules/health/ios/HealthKitManager.swift:186` | Leave it for live reads. #324 adds `earliest()` and a separate history path. |
| Health Connect serves 30 days without the history permission | waldo-app `AndroidManifest.xml:31` declares and asks for `READ_HEALTH_DATA_HISTORY` | Already handled; #324 uses no floor when the permission is held. |
| WHOOP backfills 30 days on connect, whatever the grant | `packages/runtime/src/health/providers/whoop-owner.ts:20`, `:256` | **Change** (backend change 1 below), after checking WHOOP's API for how far back it serves. |
| Backfilled score rows only for days 2 to 90 back | `20261201040000_health_app_consent.sql:286` (`health_context_write`); producer `packages/runtime/src/health/producer.ts:576` | Leave it. A first-day read runs on raw aggregates (`health_aggregate`), not on stored daily scores. Owner question 3. |
| Daily context and basis rows kept 733 days | `20261129110000:294`, `:301`, `:303` | Leave it. These are derived scores; the amendment keeps them at 24 months, and raw readings remain. Owner question 3. |
| Screen-time days kept 90 days | `packages/contracts/src/app/screen-time.ts:10`; `20261129110000:306` | Leave it. Screen time has its own consent, is not wearable history, and Android keeps only days of events. |
| Requests, tombstones and medication doses kept 90 days | `20261129110000:297-305` | Leave them, as the amendment says. |
| Get-health reading tool: at most 31 days per call | `packages/contracts/src/tools/schemas/reads.ts:56` | Leave it. The model reaches long spans through the aggregate and the daily read. |

## 3. Proposed changes

### Critical path: app lane (Ashish for wiring, Suyash for the screen)

1. **Rebase waldo-app #324** ("Health history at onboarding (P5)"). It is open, CONFLICTING and last touched 29 November. It still says "shut until A18 is deployed", but A18 has been live since 30 November. It holds:
   - `earliest()` per kind on iOS and Android;
   - the day planner;
   - the resumable runner on `/app/v1/health/history/*`;
   - SQLCipher state with no readings.
2. **Long-history consent screen**, one tap and revocable, in the onboarding health step after storage and model use, none of them pre-ticked:
   - Copy: what it is for (your normal and how it has changed over the years), how long it is kept (while your account is active), and that turning it off deletes readings older than 90 days within a day.
   - The copy has its own `version` integer, sent on grant.
   - A matching control in Settings calls `withdraw`.
3. **Run gate:** the runner reads full history only while storage, model use and long history are all live. #324 already gates this way. It reads `horizon` from `GET /app/v1/health/history` and never reads further back.
4. **Finish:** call `/history/finish` once after the last chunk (`done`, `skipped` or `no_data`).

### Backend (small, after the owner's go)

1. **WHOOP follows the grant.**
   - In `whoop-owner.ts`, when long history is granted, page back from the oldest stored day in the existing 7-day windows until WHOOP returns nothing.
   - Keep 30 days otherwise.
   - Read the grant through the existing signed progress read (no new RPC).
   - Tests: granted pages past 30 days; not granted stays at 30; a withdrawal mid-backfill stops the paging.
   - First check WHOOP's API documentation for history limits and rate limits. Until checked, do not promise "years" from WHOOP.
2. **Deletion bounded at multi-year volume.** Two deletes are single statements over one owner's readings:
   - storage withdrawal (`20261201040000_health_app_consent.sql:114`);
   - the sweep's horizon delete (`20261129110000:296-297`).

   Five years of window summaries could be about a million rows per owner [inference: roughly 25 signals of hourly windows]. If either delete hits the role's statement timeout, a withdrawal fails or the whole sweep page fails every day. First, measure: add a synthetic owner with years of readings (locally on PGlite), time grant, upload, `health_aggregate` over the whole span, the long-history withdrawal sweep and the storage withdrawal. Fix only if the measurement shows a problem:
   - the sweep deletes in bounded batches per owner and reports `more`;
   - storage withdrawal marks the source withdrawn at once, and the sweep deletes the rest of the readings in batches. Ingest and reads already refuse once consent is withdrawn.
3. **Account deletion test.**
   - Add to `waldo_health_long_history.sql`: after `delete from waldo.owners`, no `health_long_history`, `health_history_kinds` or old `health_samples` row remains.
   - The cascade exists (`20261011230000_delete_owner_identity.sql:38`, `on delete cascade` throughout), but no test asserts it.
4. **Storage withdrawal and the long-history row** (owner question 2).
   - Today the long-history row stays granted when the owner withdraws storage. Re-granting storage later resumes keeping old readings without asking again.
   - Recommendation: when the last live storage scope is withdrawn, also withdraw long history, in `health_consent_withdraw`.
   - Test: withdraw storage, re-grant it, and long history reads withdrawn.
5. **Stale text:**
   - `packages/runtime/src/health/baselines.ts:15` ("until the longer-retention amendment ships");
   - the amendment's "Retention and access" bullet (`HEALTH_PLANE_AMENDMENT.md:27`), which should point to the long-history section below it.

Merge check when code lands: typecheck, both halves of `verify:guards`, the health tests and pgTAP for the area, owner-ingress.
Migrations follow the staging apply path with the owner's go.

## 4. Draft amendment text

These go into `docs/app/HEALTH_PLANE_AMENDMENT.md`, under "Long history with consent", once the owner rules.

> - **Withdrawal timing.** Withdrawing `long_history` stops ingest keeping older readings at once. The daily retention sweep (03:17 UTC) deletes readings older than 90 days, so they are gone within a day. Withdrawing storage consent for a source deletes that source's readings in the same request.
> - **Withdrawing storage consent.** When no source keeps a live storage grant, `long_history` is withdrawn too, and a later storage grant asks for it again. *(Only if the owner accepts question 2.)*
> - **Providers.** With `long_history` granted, Waldo's WHOOP sync reads back as far as WHOOP serves; without it, 30 days. Oura stays excluded from bulk history (its terms).
> - **Derived rows.** Daily scores and context rows keep their 24-month limit, and backfilled score rows cover the last 90 days only. Long history is read from raw readings through the aggregate and daily reads.
> - **Conversation stores.** *(Owner to rule; this closes the open item at the end of the 1 December addendum.)* Recommended: compaction summaries, carried tool rounds and approved-call results keep their own rule, as long as the chat history, ending at a forget or account deletion. They are conversation context, not bulk readings, so `long_history` does not govern them. A synced health read already keeps no result in carried rounds.

And in "Retention and access", the raw-readings bullet becomes:

> - Raw readings: 90 days in owner-only tables, or longer with the owner's long-history consent (section below). ...

## 5. Impact surface

- **Contracts:** none changed. `health-history.ts` routes are already released. The WHOOP change is internal.
- **Migrations:** possibly one, re-creating `health_consent_withdraw` (question 2) and, only if the volume test calls for it, bounded deletes in `health_retention_apply` and `health_retention_sweep`. Each re-creates the latest definition with the smallest change.
- **App sync:** #324 rebase, the consent screen, the Settings control and the flag. The live runner is unchanged.
- **Privacy policy copy:** must say that with consent raw readings are kept while the account is active, and that withdrawing returns to 90 days within a day. Where it lives (app or site) is for the app lane to confirm.
- **Tests:** pgTAP for account deletion and the storage-withdrawal question; runtime tests for WHOOP paging; the synthetic multi-year volume run.
- **Privacy and authority:** raw readings stay in the Supabase health plane. No new reader. Nothing goes to DO memory, logs or R2. What Waldo learns goes to the life model in words, as the amendment says.

## 6. Owner questions

1. Go for the backend items above: WHOOP paging, the deletion test, the volume measurement (with bounded deletes only if measured), and the stale text.
2. Should withdrawing the last storage consent also withdraw long history? Recommended: yes.
3. Should derived score rows stay at 90 days backfilled and 24 months kept, with a first-day read running on raw aggregates? Recommended: yes, no change.
4. Should conversation stores keep their own rule, rather than follow `long_history`? Recommended: yes.
5. App lane: who rebases #324 and who builds the consent screen (Ashish wiring, Suyash screen?), and the order relative to the current watch and check-ups work.
