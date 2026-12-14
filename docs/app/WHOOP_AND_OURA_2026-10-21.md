# WHOOP and Oura (21 October 2026)

Health Connect and HealthKit stay the main path. WHOOP is a cloud source behind the same health-source seam. Oura stops at pure
record mappers. Read this before registering a developer app, setting a secret, or enabling either source.

## Terms that decide what is built

Quoted from the vendors' own pages, read on 21 October 2026. Vendors can change both documents; re-read before launch.

**WHOOP API Terms of Use**, effective October 6, 2026: https://developer.whoop.com/api-terms-of-use/ (§4, WHOOP Data)

> Prohibitions on WHOOP Data. Unless expressly authorized by the WHOOP Data owner or by applicable law, Company will not, and will not permit Company's End Users or others acting on Company's behalf to, do any of the following:
> Expose WHOOP Data to other users or to third parties without explicit opt-in consent from the user that provided the WHOOP Data and in accordance with the Terms;
> Scrape, build databases, or otherwise create permanent copies of WHOOP Data, or keep cached copies longer than permitted by the cache header;
> Use any API or WHOOP Data to create, develop, test, train, fine-tune or improve any large language model or any other machine learning or artificial intelligence model, application, or system;

How the build meets it:

- Storage in the health plane and use by the AI model are authorized by the owner, expressly, through the two grants every source
  has, for source `whoop`: `storage_compute` (Waldo stores the data) and `model_processing` (AI models process it to plan the owner's
  day). Both must be live before a connection starts, before the callback code is traded for tokens, and before every sync or
  webhook fetch. The notice a WHOOP grant rests on is WHOOP's own, copy version 6 (see "WHOOP consent copy" below); the database
  accepts a new WHOOP grant on version 6, or 4 from an older app build, and a device grant only on version 2, and stores the version.
  WHOOP's own scores are stored only under a grant on copy 6. The database refuses a WHOOP reading while `storage_compute` is not
  live. Withdrawing `storage_compute` withdraws the source and purges what it stored (see below for what it leaves); withdrawing
  `model_processing` stops sync and model use and deletes nothing.
- WHOOP data is never used to create, develop, test, train, fine-tune or improve any model, prompt or eval. The tests, fakes and
  eval cases for WHOOP use synthetic values only (`packages/runtime/test/fixtures/whoop-synthetic.ts`). No recording of a real
  account is committed, and none may be used for a model or prompt change.
- **Legal basis (owner ruling, 7 November 2026, waldoco/waldo-backend#1980):** each user's own consent, given when they connect
  WHOOP, is the express authorization WHOOP's terms require. That consent is the two grants above, asked together on WHOOP's
  notice. Copy version 4 says so in words. WHOOP data may feed imports and the workout trigger on that basis.

**Oura API and MCP Agreement**, effective June 8, 2026: https://cloud.ouraring.com/legal/api-agreement

> (d) To the extent you seek to use any Oura Data or User Data in connection with a large language model, you may (unless you are an Aggregator) access and process such Oura Data or User Data solely through the MCP Server subject to the provisions of this Agreement. You shall not use, and shall not permit any third party to use, the Oura API to develop, train, fine-tune, evaluate, prompt, or otherwise provide input or data to any AI Model or AI Platform. (§4(d))

> (xx) aggregating, caching, or storing geographic location information or other User Data accessible via the Oura API or MCP Server. (§4(a)(xx), a Prohibited Use "unless Oura provides prior written consent")

> (c) With respect to User Data, the foregoing Prohibited Uses shall apply regardless of whether a User has purportedly consented to any such use (§4(c))

> (m) Unless and until you are authorized to do so by the Company in a separate written agreement or consent, you shall not store or cache any data accessed or obtained through the MCP Server. (§3(m))

So an Oura connection that stores readings and shows them to a model is a Prohibited Use that owner consent does not cure. Nothing
in the live path reads from Oura: no OAuth, no sync, no webhook, no `oura` entry in the source enum the app can send or the
database accepts. `oura-map.ts` and its tests are pure functions over synthetic records.

Owner decision for Oura (pick one):

1. Ask Oura for prior written consent or a partnership that covers storage and model use. Then the OAuth, sync and webhook slice
   is the WHOOP one with Oura's differences (PKCE, single-use refresh token, signature encoding, `410` cancels a subscription).
2. Oura owners reach Waldo through Apple Health or Health Connect on the device. The ring app writes there; no Oura API is used.
3. Use Oura's MCP server at model time with nothing stored. This loses per-source baselines, so the trigger has nothing to compare against.

## WHOOP consent copy (version 7)

A device source's consent screen is copy version 2. WHOOP's is its own: copy version 7 from health revision 25, copy 6 asked as one
yes (the Connect tap sends `POST /app/v1/health/consents/both`, which records both grants on copy 7; owner ruling, 14 December 2026).
A new grant for WHOOP carries `version: 7`, or `6` or `4` from an app build that still shows that copy (a new grant must name a version its source is
granting on, in the contract and in the health plane, which stores it, so a stored grant shows which notice it rested on; reading one
back accepts every version its source has had, WHOOP's being 2, 3, 4, 6 and 7, so a later copy change does not break a stored grant).
Copy 7 stores, keeps and sends exactly what copy 6 does.
Copy 6 names every kind Waldo reads, says the readings themselves reach the AI providers, says the import reads the whole WHOOP history and keeps it
while the account is active (owner ruling, 13 December 2026: no separate long-history step for WHOOP), and names Langfuse while staging capture stays on. Its wording is in
`docs/app/ONBOARDING_AND_CONSENT_2026-10-21.md`. The wording is the app and onboarding lane's; the backend fixes what it must say, taken from
WHOOP's terms (§3 and §4 above):

1. Waldo stores the owner's WHOOP data (every kind under "What Waldo reads from WHOOP", with WHOOP's scores on copy 6) in its health store,
   from the history WHOOP holds back to the owner's history horizon.
2. AI models process that data to plan the owner's day. The notice must say who does it: the data goes to the AI model providers
   an owner turn can route to (today OpenAI and Anthropic), which are third parties, and only under the model-processing grant, which
   is the owner's explicit opt-in that WHOOP's §4 asks for before WHOOP data is exposed to a third party.
3. Waldo never uses WHOOP data to create, develop, test, train, fine-tune or improve any model, prompt or eval. WHOOP's §4 also
   binds anyone acting for Waldo, so zero-retention and no-training terms with every model provider an owner turn can route to are a
   precondition for WHOOP, not optional wording. The notice may say the providers keep nothing and train on nothing only once those
   terms are in place with each of them.
4. Who else sees it: the data, and Waldo's replies drawn from it, are shown only to the owner, on the surfaces the owner chooses,
   unless the owner asks Waldo to share a specific item. A reply on WhatsApp, Telegram or iMessage passes through that channel's
   provider (Meta, Telegram, Apple), so the notice names them.
   Staging trace capture (Langfuse) is a further recipient while testing; the owner accepted that on 22 October 2026, so the notice
   names it for as long as staging capture stays on. Waldo's notes about the data are not medical advice.
5. How to stop: withdrawing storage stops the sync and deletes what was stored; withdrawing AI use stops the sync and AI use; disconnecting
   ends WHOOP's access.
6. The two yeses are the owner's express authorization, as WHOOP's terms require, for Waldo to store the data and use it with the AI
   models named. This line is what copy 4 added to copy 3 (owner ruling, 7 November 2026), and copy 6 keeps it.

Both grants (storage, then AI use) are asked on this notice. The copy changes only with a new version number, which asks the owner again.
Set no WHOOP secret and enter no client for the edge until all three hold: the app ships that notice (copy 6, or copy 4 on older
builds), the migrations `20261021170000_health_consent_copy_version.sql`, `20261107090000_health_whoop_consent_copy_4.sql` and
`20261210100000_health_whoop_depth.sql` are applied, and the provider
terms in item 3 are in place. The owner's ruling of 7 November settles the legal reading of "expressly authorized"; it does not
change item 3.

## WHOOP in the build

- Connect: the app `POST /app/v1/health/providers/connect` (health revision 2) returns a WHOOP authorize URL. The `state` WHOOP
  requires to be eight characters is a random base62 string resolved through the existing connect-session table (hash only,
  single use, 30 minutes), so it carries no owner identity.
- Callback: `GET /oauth/whoop/callback` on the Worker resolves the attempt, then calls the owner object over the signed provider
  route (it binds owner, operation and body digest). The owner object hands the code to the `oauth-proxy` Edge Function, which
  trades it with the client secret it holds, reads the WHOOP account id (`user_id`), and saves the tokens in Vault.
- Tokens: the owner object never receives a token, a code's result or the client secret. The `oauth-proxy` Edge Function holds
  them (WHOOP is registered to it in `waldo.connection_custody`), makes every WHOOP request under the pinned API base, and
  refreshes and rotates WHOOP's single-use refresh token with a compare-and-set on the stored secret. The object keeps only the
  connection id, the WHOOP account id, the version of the token last used and its expiry. It is the one retry owner: it refreshes
  once, single-file, before a token lapses or after the edge reports one expired or refused (passing the version that failed),
  then retries once. A second refusal means the owner revoked access at WHOOP: the object marks the connection `needs_reconnect`
  and stops calling until the owner connects again. An edge that could not save a rotated token fails the sync for a retry; the
  next refresh then meets a spent token and asks the owner to reconnect.
- Sync: a `provider_sync` schedule entry (a daily interval, no model turn). On connect it walks the owner's WHOOP history backwards a
  month at a time (sleep, recovery, workouts, and cycles where granted), as far as the owner's history horizon allows: the whole
  history under a copy-6 grant or the long-history consent, else the 90 days raw retention keeps. A month with no records costs one more request per
  kind (sleep, and cycles where granted) that finds the newest older record, so the walk jumps a gap and ends where WHOOP has
  nothing older. WHOOP's limits (100 requests a minute, 10,000 a day) are the whole client's, shared by every owner: a pass stops
  after about 60 requests of its own or when WHOOP's `X-RateLimit-Remaining` says fewer than 25 are left, and the walk resumes about
  a minute later (or after WHOOP's `X-RateLimit-Reset`, if longer) from the month it reached (`whoop:history`). The walk belongs to
  one storage grant on one copy: a new epoch (a withdrawal and a new grant) or a move to copy 6 starts it over; under copy 4, a long-history
  consent given later carries it on from where it stopped. Every later pass reconciles the last three days and reads the body
  measurements. A webhook only makes the owner object fetch; the fetch uses the owner's own token.
- Facts: a pass or webhook that commits readings from the last three days writes a `health_landed` fact (source `whoop`, the
  newest day, the kinds, never a value) to the owner's inbox while model use is granted, and the walk writes one more when it
  finishes, naming the oldest day it reached. `spo2` is left off the kind list (the fact's names take no digit); the reading is
  still stored and readable.
- Each pass logs one bounded word for the fewest requests WHOOP said were left (`rate_remaining_high|mid|low`) and one for its
  `Cache-Control` (`cache_no_store|no_cache|private|max_age|public|other`); the `oauth-proxy` edge forwards only those headers.
  WHOOP's terms bar keeping cached copies "longer than permitted by the cache header"; the header is logged to learn what WHOOP
  sends before anything relies on it.
- Webhook: `POST /events/whoop`, signature `X-WHOOP-Signature` = base64(HMAC-SHA256(timestamp + raw body, client secret)), checked against the
  raw body; deduped on `trace_id`. The route answers 200 as soon as the signature holds and hands the hint to the owner object
  after it, as WHOOP asks (a 2XX within about a second), so WHOOP never delivers a hint twice. A hint whose fetch fails brings the
  owner's next pass forward (15 minutes, or when WHOOP's rate limit resets), and an owner object that could not be reached
  (`hint_undelivered`) catches up on its daily pass. WHOOP can also miss a webhook, which the daily sync reconciles.
- Disconnect: `POST /app/v1/health/providers/disconnect` revokes at WHOOP (`DELETE /v2/user/access`, through the edge), has the edge
  mark the connection revoked and delete the Vault secret, and cancels the sync entry.
- Withdrawing a grant is a separate act in the health plane. Withdrawing `storage_compute`: the database refuses new WHOOP readings and
  purges the stored ones. Withdrawing either grant: the owner object's next sync reads `consent_required` and only re-checks daily.
  Neither revokes at WHOOP or removes the saved token; the owner disconnects for that. Having withdrawal disconnect as well is a follow-up.
- A connect request that finds a grant missing answers `consent_required` with `missing` naming the grants that are not live
  (`storage_compute`, `model_processing`), so the app sends the owner to exactly those. A callback that finds one missing shows a page
  saying so and leaves the code unused.
- Workout notice (`WORKOUT_WAKE`): a sync or a webhook that commits a WHOOP workout which ended within the last three hours tells the
  owner object so, exactly as an app upload does. Only the yes leaves the WHOOP code, never the time, sport or detail.
- Every reading goes through the same `waldo.health_ingest` the app uses. The producer ranks one source per day and keeps a
  baseline per source and per HRV method; WHOOP's `hrv_rmssd_milli` is RMSSD. Apple Health's copy of WHOOP's data (written by
  WHOOP's iOS app, bundle `com.whoop.*`, marked `whoop_writer` by the series read) is dropped for each kind WHOOP's API also
  supplies while WHOOP is connected, so a night or a workout is never counted twice.
- A connection made with the earlier scopes (no `read:cycles`, no `read:body_measurement`) keeps syncing sleep, recovery and
  workouts, and the provider status names what a reconnect adds (`reconnect_for: ["day_strain","body_measurements"]`).

## What Waldo reads from WHOOP (health revision 24)

Checked against WHOOP's live OpenAPI document (https://api.prod.whoop.com/developer/doc/openapi.json) on 27 November 2026. A field
WHOOP has not scored, or does not state, makes no reading, never a zero. The model reads every stored kind on demand through
`get_health` (by the read names below) and `query_health` (by the stored names, for aggregates over the long history); the run's
inventory names what exists. WHOOP's own scores are always labelled WHOOP's, never Waldo's, and a nap is never the night.

| WHOOP field | Stored as | Read as |
|---|---|---|
| Sleep `start`, `end`, `timezone_offset` | the night's waking day and offset on every reading of the night | every read |
| Sleep stage light + slow wave + REM | `sleep_duration` (time asleep) | `sleep` |
| Sleep midpoint (from start and end) | `sleep_midpoint` | `sleep_midpoint` |
| `sleep_efficiency_percentage` | `sleep_efficiency` (ratio) | `sleep_efficiency` |
| `stage_summary` light, slow wave, REM, awake, no data, in bed, `sleep_cycle_count`, `disturbance_count` | `stage_totals` on `sleep_duration` (method `provider_totals`) | `sleep_light`, `sleep_deep`, `sleep_rem`, `time_in_bed`, `sleep_cycles`, `sleep_disturbances` |
| `respiratory_rate` | `respiratory_rate` | `respiratory_rate` |
| `sleep_performance_percentage` | `provider_sleep_performance` (method `whoop`) | `whoop_sleep_performance` |
| `sleep_consistency_percentage` | `provider_sleep_consistency` (method `whoop`) | `whoop_sleep_consistency` |
| `sleep_needed` baseline, debt, strain, nap | `provider_sleep_need` (value the sum; the four parts) | `whoop_sleep_need`, `whoop_sleep_baseline`, `whoop_sleep_debt`, `whoop_sleep_need_strain`, `whoop_sleep_need_naps` |
| Sleep with `nap: true` | `nap` (minutes asleep, or the span while unscored), never the night | `naps` |
| Recovery `recovery_score` | `provider_recovery` (method `whoop`) | `whoop_recovery` |
| Recovery `user_calibrating` | `calibrating` on `provider_recovery` | `calibrating` on `whoop_recovery` |
| Recovery `hrv_rmssd_milli` | `overnight_hrv` (RMSSD) | `hrv` |
| Recovery `resting_heart_rate` | `resting_heart_rate` (`provider_resting_daily`) | `resting_hr` |
| Recovery `spo2_percentage` (4.0+) | `spo2` | `spo2` |
| Recovery `skin_temp_celsius` (4.0+) | `skin_temperature` (absolute °C, apart from a watch's wrist temperature) | `skin_temperature` |
| Cycle `score.strain` | `provider_day_strain` (method `whoop`; `open` while the cycle runs) | `whoop_strain` |
| Cycle `kilojoule`, `average_heart_rate`, `max_heart_rate`, `step_count` | on `provider_day_strain` (kcal, bpm, steps) | `whoop_energy`, `whoop_day_avg_hr`, `whoop_day_max_hr`, `whoop_steps` |
| Workout span and `sport_name` | `workout` (minutes, activity) | `workouts` and sessions |
| Workout `kilojoule` | `energy_kcal` on `workout` | sessions |
| Workout `average_heart_rate`, `max_heart_rate` | `avg_hr_bpm`, `max_hr_bpm` | sessions |
| Workout `distance_meter`, `altitude_gain_meter`, `altitude_change_meter` | `distance_m`, `elevation_gain_m`, `elevation_change_m` | sessions |
| Workout `zone_durations` zero to five | `hr_zones` (basis `provider`, no bounds; zone zero folds into zone 1) | sessions `zone_minutes` |
| Workout `strain` (copy 6) | `strain` on `workout` (method `whoop`) | sessions `strain` |
| Workout `percent_recorded` | `percent_recorded` on `workout` | sessions |
| Body `weight_kilogram` | `body_mass` | `body_mass` |
| Body `height_meter` | `height` | `height` |
| Body `max_heart_rate` | `max_heart_rate` (method `provider_estimate`) | `max_hr` |

Not stored: the profile's name and email (only the numeric `user_id` routes webhooks), record ids beyond each reading's
`sample_id`, and `created_at`. A cycle that WHOOP deletes is not signalled by any webhook; it stays until it ages out. The live
test with real members is `docs/ops/WHOOP_LIVE_TEST.md`.

## Owner steps (nothing here is done by the build)

1. Register a WHOOP developer app (Sandbox tier lets 10 members connect; Build lets 100). Scopes requested:
   `offline read:profile read:body_measurement read:cycles read:recovery read:sleep read:workout`.
2. Set the redirect URL to `https://<worker host>/oauth/whoop/callback` and the webhook URL to `https://<worker host>/events/whoop` (v2 webhooks).
3. Only once the three conditions under "WHOOP consent copy" hold, set Worker secrets `WHOOP_CLIENT_ID`, `WHOOP_CLIENT_SECRET` and
   `WHOOP_REDIRECT_URI` (the redirect URL above, exactly). The Worker
   uses the client secret only to verify `X-WHOOP-Signature`; the owner object uses the client id and redirect address only. Without all
   three the routes answer `not_configured` and nothing is sent to WHOOP.
4. Enter the client for the edge once, with the same id, secret and redirect address. The edge reads it by issuer and redirect address,
   the client id must match, and its secret is sent only to the pinned token endpoint. Use `oauth_client_seed`; seeding again rotates
   the secret. Steps are in `docs/ops/PRE_REGISTERED_OAUTH_CLIENTS.md`:
   `select waldo.oauth_client_seed('https://api.prod.whoop.com', '<worker host>/oauth/whoop/callback', '<client id>', 'client_secret_post', :'client_secret', 'https://api.prod.whoop.com/oauth/oauth2/token', null);`
5. Apply migrations `20261021150000_health_wearables_zone_change.sql`, `20261210100000_health_whoop_depth.sql`,
   `20261210110000_health_whoop_depth_query.sql` and `20261214100000_health_whoop_one_yes.sql` to the health plane before the deploy that reads them, and deploy the `oauth-proxy`
   Edge Function from the same merge (it forwards WHOOP's `Cache-Control`). The first registers WHOOP
   with the `oauth-proxy` custodian, so it needs the connections migration that creates `waldo.connection_custody`, and the `oauth-proxy`
   Edge Function must be deployed before a connection can start.
6. The terms question was decided on 7 November 2026 (see "Legal basis" above). The app shows WHOOP's notice at copy 6 (copy 4 on older builds), worded in
   `docs/app/ONBOARDING_AND_CONSENT_2026-10-21.md`; the grants are `storage_compute` and `model_processing` on source `whoop`.
7. One bundled deploy, then connect a WHOOP account on an owner account through the app.
