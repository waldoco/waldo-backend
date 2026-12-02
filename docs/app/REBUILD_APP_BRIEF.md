# Rebuild app brief: live sync, silent push, version handshake, new screens

For the app lane (screens: Suyash; app-to-backend sync: Ashish). Backend contracts live in `packages/contracts/src/app/` and are pinned verbatim like the rest of that directory. Rulings: `docs/planning/REBUILD_RULINGS_2026-11-29.md` decisions 8, 17, 18, 20, 22, 23.

Status of the backend side, branch `claude/rebuild-output-bef594`: the contracts and the backend modules exist and are tested. The HTTP routes and the socket upgrade are not wired yet; they land when the loop session wires `OwnerDO`. Do not ship app code that assumes a route answers until the staging deploy says so.

## 1. Declare what you read

Send `x-waldo-app-contract` on every request, as today. Add the new names when you build each screen:

`health=15,chat=11,approvals=9,auth=2,autonomy=1,controls=27,onboarding=6,activity=1,cards=1,sync=1,screens=1`

The current build pins `health=5,chat=7`. The backend now answers that with a handshake (section 3) instead of serving old shapes silently.

## 2. Live sync while the app is open

- Open one WebSocket to `/app/v1/sync/socket` (`APP_SYNC_SOCKET_PATH`) when the app comes to the foreground, with the same session auth and contract header as any app request. Close it on background.
- First message from the server: `{ type: 'hello', handshake }` (`appSyncHandshakeV1Schema`).
- Then `{ type: 'sync', topics, at, seq }`: repeat the reads those topics name (`appSyncTopicV1Schema`: chat, approvals, cards, today, health, form, activity, knows, skills, consent, settings). The topics device, location and screen_time ask the app to send what it holds now; it re-reads nothing for them. The socket never carries content, only "read this again".
- Send `{ type: 'ping' }` every 30 s; the server answers `pong`. Reconnect with backoff (1 s, 2 s, 4 s, capped at 30 s) on close.
- Send `{ type: 'ack', seq }` after finishing a sync's reads. It is optional now; later the server will use it to resend missed syncs.
- On reconnect, do one full read of what is on screen. Seq gaps mean you missed a sync.

## 3. Version handshake

`hello.handshake.contracts[]` lists each contract with `app`, `server`, `state` (current, behind, ahead, unknown_to_server) and, when behind, `changes[]` with one line per missing revision. A `summary` of `null` means the backend has no record of what that revision changed. Treat that shape as unknown. When `update_recommended` is true, show an update prompt. The same handshake will be served at `GET /app/v1/sync/handshake` for builds without the socket.

## 4. Silent push while the app is closed

- The backend sends an Expo push with no title, body or sound: `_contentAvailable: true` on iOS, data-only on Android. Its `data` is `{ waldo_sync: 1, topics, seq }` (`appSyncPushDataV1Schema`).
- At most one every 20 minutes (Apple asks for two or three background pushes an hour); the topics in between are merged into the next, so nothing is dropped and there is no daily count.
- Handle it in a background task:
  - iOS: `expo-notifications` background notification handler plus `expo-task-manager`.
  - Android: a headless task. Read the topics named, then complete within about 25 s.
- iOS `Info.plist`: `UIBackgroundModes` with `remote-notification`, `fetch` and `processing`. Add `BGTaskSchedulerPermittedIdentifiers` with the app's refresh identifier for `expo-background-task`, which runs a periodic health sync even with no push. Expect iOS to throttle silent pushes; they are a hint, not a guarantee. The periodic task is the floor.
- Android: no new permission for data messages. `POST_NOTIFICATIONS` is already requested for visible pushes.
- A token that Expo reports dead is retired by the backend, so re-register the push token on every launch.

### Android

- The silent push reaches Android as an FCM data message through Expo (no notification block). In its handler, enqueue a WorkManager expedited one-time work request that does the reads named in `topics`. Expedited work is required because a data message gives only a few seconds of execution.
- Register for Health Connect change notifications (changes token) and run the same WorkManager job when a change arrives, so health syncs without a push.
- Add a periodic WorkManager job (15 min minimum) as the floor, the same role `expo-background-task` plays on iOS.
- Data messages need no new permission. Battery optimisation can delay them; the periodic job covers that.

## 5. Every synced fact carries its age

Synced data carries `appFactAgeV1Schema`: `{ observed_at, synced_at, age_ms }`. Show stale data as stale, for example "as of 2 h ago", instead of as current.

## 6. New screens and their contracts

| Screen | Read | Write |
|---|---|---|
| Form view | `appFormViewV1Schema`: Form now, its curve to bedtime, peak and trough windows, Weight by the hour drawn beside it, Recovery, Waldo's one-line note, age | none |
| Activity log | `appActivityPageV1Schema`: everything Waldo did, said first, or chose not to do, newest first, with reason, live undo and the owner's feedback; page with `?before=` | `appActivityUndoRequestV1Schema` |
| Cards | the approval cards as today, plus `appQuestionCardV1Schema` (Waldo asked a question; the same run resumes with the answer) | `appQuestionAnswerRequestV1Schema`, `appCardReplyRequestV1Schema` (reply in words to any card). Editing an approval's draft is the existing approvals edit; the backend now records the edit as feedback |
| What Waldo knows | `appKnowsPageV1Schema`: life-model entries, with health entries by department. Show `confidence_level` and `confidence_reason` as words ("Medium: inferred, seen 3 times"), never a number. Both are optional and nullable. Show nothing for an empty `evidence` array. `revisions` counts an entry's revisions; `GET /app/v1/knows/history?id=` (`appKnowsHistoryV1Schema`) lists them, oldest first, and the current one is marked | `appKnowsEditRequestV1Schema` (correct, confirm, retire, add). The owner's correction wins |
| Skills | `appSkillsPageV1Schema`, with Waldo's proposed edit beside the current text | `appSkillEditRequestV1Schema` |
| Consent | `appConsentPageV1Schema` from `GET /app/v1/consent`: contacts and location, each with its use, retention and `how_to_delete`. Health is not on this page (section 6b) | To turn a source on or off, `POST /app/v1/phone-context/consent` (`phoneContextConsentChangeV1Schema`, with `phone_context.storage_epoch` or `phone_context.model_epoch` as `expected_epoch`, matching the purpose). Re-read the page after withdrawing storage. Turning storage off deletes that source's data |

Reactions count as feedback. The thumbs on a reply already go to `/rating`; keep sending them.

## 6b. Onboarding order, health first, and the first report

Health is core to Waldo (owner ruling, 29 Nov). The onboarding steps, in order:

1. **Health, asked in plain words.** After the phone's own health permission, show three separate choices. None is pre-ticked, and each shows its use, how long data is kept, and how to delete it:
   - **Storage:** Waldo may keep and compute on the readings. Use `POST /app/v1/health/consents`, purpose `storage_compute`.
   - **Model use:** Waldo's model may read them. Use the same route, purpose `model_processing`. The health plane is the only record of it; the owner object follows it.
   - **Long history:** readings older than 90 days are kept, with no time limit while this is on. Use `POST /app/v1/health/long-history` (`healthLongHistoryChangeV1Schema`: `request_id`, `action` grant or withdraw, `version`, `expected_epoch`, which is 0 before any change). It answers `{ long_history, epoch, replayed }`. The errors are `consent_required` (storage is not on), `epoch_conflict` (re-read, then retry) and `idempotency_conflict`.

   Read the current state from `GET /app/v1/health/consents` and the long-history state from `GET /app/v1/health/history` (`long_history` and `horizon`). Withdraw with `POST /app/v1/health/consents/withdraw`.

   Ask the long-history choice **before the upload starts**: without it, a history chunk keeps only the last 90 days and counts the rest as ignored. Then upload the history kind by kind (`/app/v1/health/history/chunk`, resuming from `GET /app/v1/health/history`), and finish with `/history/finish` (done, skipped or no_data).
   - **If the owner declines:** never block onboarding. Say so in plain words, for example: "Without body data Waldo plans from your daily check-in instead. It cannot see your sleep or recovery, so it will not give you a readiness number." Waldo never shows a readiness number it cannot know.
2. **Progress per source** (`GET /app/v1/onboarding/progress`, `appOnboardingProgressV1Schema`):
   - health history first. The row carries `long_history` and one line per kind with the samples the health plane recorded, read live from its upload record, not estimated;
   - then `intake`, Waldo's run that learns the baseline;
   - then mail, calendar, contacts, look-up and memory import.

   Each row shows its state and counts, never content.
3. The core set, asked in a fixed order: the goal first, then what they want help with, their work rhythm, their training (only if picked) and what breaks a day. Drop the separate setup "day" questions; Waldo's follow-ups under work rhythm cover them. The backend still accepts `day`, which is the work-rhythm answer.
   - **Meals** (revision 6): `meals: { own_words }` on the answers route, how the owner tracks what they eat, kept as they wrote it. `null` clears it; `held.meals` reports it. A build below revision 6 is refused it.
   - **Send each answer as it is given:** one `POST /app/v1/onboarding/answers` per answer, carrying only that field. A partial request is valid. Each answer goes into what Waldo knows (the owner's profile) when the request returns, and starts Waldo's look at it. Batching answers to the end loses the follow-ups.
   - **Not on the app's main branch yet:** main calls none of `POST /app/v1/onboarding/summary`, `POST /app/v1/onboarding/summary/questions` or `GET /app/v1/onboarding/follow-ups` (with the way-out). These are revision 6, still to build in the app.
   - The summary and the follow-ups never ask the same thing twice: each is written knowing every question setup already asked and what the owner said to it.
   - **Waldo's follow-ups** (onboarding revision 6). After each core answer Waldo thinks in the background. Do not wait and show no spinner: move straight to the next fixed question. Read `GET /app/v1/onboarding/follow-ups` (`appOnboardingFollowUpsV1Schema`) on every `activity` sync while onboarding is on screen (the backend sends one when new follow-ups land), and slot a follow-up in after its item when it appears. Waldo starts thinking a merge window (about 2 minutes) after an answer, so expect follow-ups to arrive a few minutes later.
   - A follow-up is one line in Waldo's voice: it shows it understood and asks the next thing. Show it as Waldo's reply. A tapped answer keeps its fixed reply. Waldo asks as many per core item as it judges the item needs (the list is bounded on the wire at 20 per item). `basis` says what it drew on (answers, mail, calendar or health). Never pre-fill a core answer.
   - Answer or leave one for later on `POST /app/v1/onboarding/summary/questions` with its `id`, as for the summary's questions.
   - **Way out:** once `way_out` is true, offer a way out in Waldo's voice. `POST /app/v1/onboarding/follow-ups/way-out` (`appOnboardingWayOutRequestV1Schema`) turns every open question into an open loop Waldo raises in normal use, and answers `deferred` with the count. Before the core set is answered it answers 409 `not_started`. Finishing onboarding (the `complete` action) does the same. A follow-up that arrives after that goes straight to an open loop.
4. The summary with open questions, on the existing onboarding summary paths. When setup's spend budget is used up, the summary POST answers `unavailable`, as before.
5. The tour.
6. The first report (`GET /app/v1/onboarding/first-report`): a dated snapshot of what Waldo knows at the end of onboarding. It returns 404 until Waldo has taken it.

The first report:
- The loop takes it once per setup and sends one notice (the one-time first-report notice).
- Setting up again (`start` on a finished account) has the redo's first run take it afresh: `taken_at` moves later. Key any cached copy by `taken_at`.
- Only the owner's corrections change it, and each corrected entry shows "corrected by you".
- "What Waldo knows" shows the live map, which keeps growing.

**Owners who were never asked:** new owners are always asked at onboarding. Existing owners who were never asked see "not asked" and are asked the next time they open the app. The UI never pre-selects on or off, and a failed change is an error the owner can retry, never shown as on or off.

These come after the core rebuild: the connector-suggestion card, `.md` memory import and the app's contacts permission step.

## 6a. Talk while it works

- The chat stays open and sendable on every surface while background work runs. Nothing blocks on a running task.
- What is running: `appRunningPageV1Schema` (title, state, one line of progress, whether it can stop). Stop with `appRunningStopRequestV1Schema`. Re-read on an `activity` sync.
- When a task finishes, the brain tells the owner in chat on the surface they use. The app needs nothing extra beyond the chat sync.
- Progress over weeks (longevity): `appProgressViewV1Schema`. It holds a band per week and Waldo's words for Form, Recovery, Weight and each health department. It never carries a reading.
- What Waldo knows: each revision is undoable (`undo_revision`).
- Form view: Form is one score and one curve covering body, mind and cognition together (owner ruling, 29 Nov). There is no part breakdown. Weight is drawn beside it.

## 7. Contacts and location sharing (with consent)

- Ask only after the consent step for that source is on. The consent step states the use, how long the data is kept, and how to delete it (`how_to_delete`).
- The shapes for sending contacts and location are the data lane's contracts. Use those; this brief only covers when and how to collect.
- **Contacts:** `expo-contacts`. iOS needs `NSContactsUsageDescription`; Android needs `READ_CONTACTS`. Send names, phones and emails only; no notes or photos. Resend on change, at most daily.
- **Location:**
  - Start with when-in-use plus significant-change updates (`expo-location`).
  - iOS needs `NSLocationWhenInUseUsageDescription`. If background updates are turned on later, it also needs `NSLocationAlwaysAndWhenInUseUsageDescription` and the `location` background mode.
  - Android needs `ACCESS_COARSE_LOCATION`, plus `ACCESS_BACKGROUND_LOCATION` if background updates are used.
  - Send coarse places, not traces.
- After any consent change, show only what a fresh `GET /app/v1/consent` says. A change that fails (a non-2xx answer, a timeout, or 409 `stale_epoch`) is an error the owner can retry. Never show it as "off" or "on".
- A source in `never_asked` is shown as not asked. The UI copy does not pre-select or suggest on or off; what a never-asked owner sees is waiting on the owner's ruling.
- Turning consent off stops collection. Delete removes what is held. Both are backend calls (section 6).

## 8. Open items

- Every new endpoint is rate-limited per owner and answers 429 with `Retry-After`. Back off on it.
- Route paths for section 6 are fixed when they are wired. The schemas are final for revision 1.
- Health revisions 8–12 and chat revisions 4–5 have no backend record of what they changed. The handshake reports them as unknown.
