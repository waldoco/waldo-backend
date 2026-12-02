# Building the app on the backend (2 Dec 2026)

**For:** Suyash and Ashish.
**What it covers:** what the app can build on today without waiting for the backend, and how to ask for what is missing.
**Basis:**
- Backend: `claude/rebuild-integration` at `195943f91`.
- App: `main` at `c5ef6b12`.
- Staging switches: `packages/runtime/wrangler.jsonc` `env.staging`. Staging runs as production.

A route marked **unused** has no caller in app `main` (`src/`, `app/`); the search left out the vendored contracts and tests. `docs/app/REBUILD_APP_BRIEF.md` stays the brief for onboarding order, health consent and the first report; this guide does not repeat it.

## 0. Read this first: eighteen owner-object routes reach the app from deploy 10

The owner object serves these routes:
- the screen routes in `packages/runtime/src/output/screen-routes.ts:20-29`;
- the output routes in `packages/runtime/src/output/owner-output.ts:24-30`.

**From deploy 10, the public Worker forwards them.** #2471 (`435ed3005`) added `SCREEN_APP_PATHS` and `OUTPUT_APP_PATHS` to the forward in `handleApp` (`packages/runtime/src/channels/app-api.ts`). It also carries the WebSocket upgrade for `/sync/socket`. The routes are:
- `/knows`, `/knows/history`, `/knows/edit`;
- `/skills`, `/skills/edit`;
- `/running`, `/running/stop`;
- `/pause`;
- `/form`, `/form/feel`;
- `/onboarding/progress`, `/onboarding/first-report`;
- `/sync/handshake`, `/sync/socket`;
- `/activity`, `/activity/undo`;
- `/cards/answer`, `/cards/reply`.

**Deploy 9 and anything earlier still answer 404 on all of them**, `{ "error": "unavailable" }` at the Worker. Call them only against a deploy that includes #2471. Until then, the app should read a 404 as "not offered".

`packages/runtime/test/app-forward-screens.test.ts` covers the routes through `handleApp`:
- signed out, each is refused;
- signed in, GET and POST reach the owner object;
- the socket upgrades only with `upgrade: websocket`;
- an unknown path stays 404.

The tables below mark these routes **deploy 10**.

## 1. Every `/app/v1` route

**Columns:**
- **Contract:** the schema file under `packages/contracts/src/app/`, at its route-list line where one exists.
- **Gate:** what decides whether the route answers and in what shape. That is either a contract revision the app names (`x-waldo-app-contract`, see section 2) or a Worker switch. A route behind a switch answers 404 while the switch is off. Every switch named here is on in staging.

### Sign-in and session (Worker, `channels/app-api.ts:238-510`)

| Method | Path | Purpose | Contract | Gate | App main |
|---|---|---|---|---|---|
| GET | `/auth/options` | Sign-in methods offered | `core.ts:271` | — | used |
| POST | `/auth/code` | Email a code | `core.ts:272` | — | used |
| POST | `/auth/verify` | Code to session | `core.ts:273` | `auth` 2 shapes the result | used |
| POST | `/auth/id_token` | Apple or Google sign-in | `core.ts:275` | `auth` 2; `APP_ID_TOKEN_SIGNIN` | used |
| POST | `/auth/join` | Create the account (open sign-up) | `core.ts:276` | `auth` 2 | used |
| GET | `/session` | Current session | `core.ts:279` | — | used |
| POST | `/auth/signout` | End the session | `core.ts:280` | — | used |
| POST | `/auth/renew` | Renew the credential | `core.ts:282` | — | unused |
| GET/POST | `/devices`, `/devices/register`, `/devices/revoke` | Push tokens | `devices.ts:22-24` | — | used |

### Chat and threads (owner object, forwarded at `app-api.ts:518`)

| Method | Path | Purpose | Contract | Gate | App main |
|---|---|---|---|---|---|
| GET | `/chat/main` | Main chat page | `core.ts:285` | `chat` 2–12: each revision adds a reply field (contract-history.ts) | used |
| POST | `/chat/main/messages` | Send | `core.ts:286` | `chat` 12: 65,536 characters | used |
| GET | `/chat/main/messages/{client_message_id}` | One send's receipt | `core.ts:287` | — | used |
| POST | `…/{client_message_id}/cancel` | Stop a turn | `core.ts:289` | — | used |
| PUT | `…/{message_id}/rating` | Thumbs | `core.ts:290` | `chat` 6 | used |
| POST | `/chat/uploads` | Stage a file for a send's `attachments` | `core.ts:101` | `APP_CHAT_ATTACHMENTS` | **unused** |
| GET | `/files/{file_ref}` | A file a turn produced (PDF) | runtime `channels/app-files.ts:7` | `chat` 4 | **unused** |
| GET/POST | `/threads` and `/threads/{id}/…` (rename, archive, delete, messages, cancel, rating, operations) | Other threads | `threads.ts:62-72` | `chat` 9 for task cards | used |
| POST | `/channels/imessage/link-code` | iMessage link code | `core.ts:283` | — | used |

### Day, controls and what Waldo is doing (owner object)

| Method | Path | Purpose | Contract | Gate | App main |
|---|---|---|---|---|---|
| GET | `/today` | Today screen | `today.ts:58` | — | used |
| GET | `/controls?view=` | Views: day, connections, activity, account, constellation, phone, days, agent_mail, people | `controls.ts:685` (views at `controls.ts:11`) | `controls` 2–28 (see below) | used |
| POST | `/actions` | Control actions: 36 kinds, including claim, node, person, schedule, phone, Google and agent mail | `controls.ts:686` (kinds at `controls.ts:127`) | per-action `controls` revision | used |
| GET | `/actions/{request_id}` | One action's receipt | `controls.ts:687` | — | used |
| GET | `/watching` | What Waldo is keeping an eye on: open loops and timers | `watching.ts:28` | — | **unused** |
| POST | `/watching/close`, `/watching/move` | Close or move one | `watching.ts:35` | — | **unused** |
| GET | `/home-card` | Home card | `home-card.ts:7` | — | **unused** |
| GET | `/calendar/day` | Calendar day | `calendar-day.ts:72` | — | used |
| POST | `/calendar/proposals` | Propose a calendar change | `calendar-proposal.ts:39` | — | **unused** |
| GET | `/approvals` | Approval cards | `approvals.ts:170` | `approvals` 2–10 | used |
| POST | `/approvals/decisions` | Approve or deny | `approvals.ts:171` | `approvals` 10: undo window | used |
| GET/POST | `/autonomy`, `/autonomy/changes`, `/autonomy/receipts`, `/autonomy/undo` | Standing grants and their receipts | `autonomy.ts:130-133` | — | **unused** |
| GET | `/connections/google/pictures/{key}` | Google avatar | `controls.ts:393` | `controls` 17 | **unused** |
| GET/POST | `/findings`, `/findings/actions` | Look-up findings | `onboarding.ts:437-438` | — | **unused** |
| GET | `/knows`, `/knows/history`; POST `/knows/edit` | What Waldo knows, with history and corrections | `screens.ts` | — | **deploy 10** (section 0) |
| GET | `/skills`; POST `/skills/edit` | Skills, Waldo's marked `agent_authored`; edit actions `edit`, `accept_proposal`, `reject_proposal`, and `remove` (`{action: 'remove', name, request_id}` → `removed` or `not_found`: gone from the list and every run, versions kept, and it stays removed until the owner edits it back) | `screens.ts` | — | **deploy 10** |
| GET | `/running`; POST `/running/stop` | Work in flight | `screens.ts` | — | **deploy 10** |
| GET/POST | `/pause` | Pause Waldo | `screens.ts` | — | **deploy 10** |
| GET | `/form`; POST `/form/feel` | Form curve and the owner's feel | runtime `output/form-route.ts:9-10` | — | **deploy 10** |
| GET | `/activity`; POST `/activity/undo` | What Waldo did, and undo | `activity.ts` | — | **deploy 10** |
| POST | `/cards/answer`, `/cards/reply` | Answer a card | `cards.ts` | — | **deploy 10** |
| GET | `/sync/handshake`; WebSocket `/sync/socket` | Revision handshake and live sync | `sync.ts:9-44` | — | **deploy 10** |

### Onboarding and memory (owner object, the list at `channels/app-onboarding.ts:34`)

| Method | Path | Purpose | Contract | Gate | App main |
|---|---|---|---|---|---|
| GET | `/onboarding` | Onboarding state | `onboarding.ts:421` | — | used |
| POST | `/onboarding/actions` | `start`, `complete` and the other actions | `onboarding.ts:422` | — | used |
| POST | `/onboarding/answers` | One core answer per request | `onboarding.ts:423` | `onboarding` 2–6 (training 4, goal 5, meals 6) | used |
| GET | `/onboarding/channels`; POST `/onboarding/channel-link` | Chat channel linking | `onboarding.ts:424, 433` | — | used |
| GET/POST | `/onboarding/summary`, `/onboarding/summary/questions` | Summary and its questions | `onboarding.ts:425-427` | `onboarding` 6 | **unused** |
| GET | `/onboarding/follow-ups`; POST `/onboarding/follow-ups/way-out` | Waldo's follow-ups and the way out | `onboarding.ts:428, 432` | `onboarding` 6 | **unused** |
| POST | `/onboarding/memory-files` | Import a memory or notes file staged on `/chat/uploads` | `onboarding.ts:429` | `onboarding` 7 | **unused** |
| GET/POST | `/memory/import` | Memory pasted in place | `onboarding.ts:430-431` | `onboarding` 8 | **unused** |
| GET/POST | `/consents`, `/consents/withdraw` | Account agreements | `onboarding.ts:434-436` | `onboarding` 3: `current_version` | used |
| GET | `/onboarding/progress` | Progress per source | `screens.ts` | — | **deploy 10** |
| GET | `/onboarding/first-report` | First report (404 `not_taken_yet` until taken) | `screens.ts:86` | — | **deploy 10** |
| GET | `/consent` | Phone-context consents as one page (JSON) | runtime `channels/app-api.ts:363` | `PHONE_CONTEXT` | **unused** |

### Health (Worker to the health plane, `channels/app-health.ts:398-414`)

| Method | Path | Purpose | Contract | Gate | App main |
|---|---|---|---|---|---|
| GET/POST | `/health/consents`, `/health/consents/withdraw` | Storage and model-use consent | `health-ingest.ts:889-891` | `health` 16: the `app` source rows | used |
| POST | `/health/ingest` | Sample batches | `health-ingest.ts:892` | `health` 3: per-sample receipts; 5–22: kinds (see contract-history) | used |
| GET | `/health/scores`, `/health/scores/history` | Scores, parts, usual, load, curves | `health-ingest.ts:893-894` | `health` 4, 13, 14, 15 | used |
| GET/PUT | `/health/settings` | Coaching settings and sleep need | `health-ingest.ts:895-896` | coaching on (`app-health.ts:413`) | **unused** |
| GET | `/health/history` | Upload progress | `health-history.ts:62` | — | **unused** |
| POST | `/health/history/chunk`, `/health/history/finish` | Onboarding history upload | `health-history.ts:63, 65` | — | **unused** (app #324) |
| POST | `/health/long-history` | History older than 90 days | `health-history.ts:64` | storage consent | **unused** |
| GET/POST | `/health/providers`, `/connect`, `/disconnect` | WHOOP, Oura | `health-providers.ts:51-53` | `health` ≥ provider revision (`health/providers/app-providers.ts:37`) | used |

### Phone and device facts (Worker; each forwards to the owner object or the ledger)

| Method | Path | Purpose | Contract | Gate | App main |
|---|---|---|---|---|---|
| POST | `/device/timezone` | Phone zone | `core.ts:277` | — | used |
| POST | `/device/focus` | Focus or DND state | `core.ts:278` | — | **unused** (app #322) |
| POST | `/device/power`, `/device/app-open`, `/device/sleep-plan` | Charging, app opens, next alarm and bedtime | `device-signals.ts:62-65` | `device` 1; `DEVICE_SIGNALS` (`app-api.ts:390`) | **unused** |
| POST | `/device/unlock` | Phone unlocked, and how long it sat locked | `device-signals.ts:64` | `device` 2; `DEVICE_SIGNALS` | **unused** |
| GET/POST | `/device/calendar`, `/device/calendar/consents…` | Phone calendar snapshot | `device-context.ts:305-309` | `device_calendar` 2: attendees, notes, links, RSVP; `DEVICE_CALENDAR` | used (revision 1 fields) |
| GET/POST | `/device-context/place`, `/device-context/consents…` | Coarse place | `device-context.ts:144-149` | `DEVICE_PLACE` | used |
| GET | `/phone-context/consents`; POST `/phone-context/consent`, `/contacts`, `/location` | Contacts and location points | `contacts-location.ts` | `phone_context` 2; `PHONE_CONTEXT` (`app-api.ts:373`) | **unused** |
| GET/POST | `/screen-time/consents…`, `/screen-time/days` | Android screen time | `screen-time.ts:103-107` | `SCREEN_TIME` | used (#256 merged) |
| GET | `/weather` | Weather for the date card | `weather.ts:40` | `DEVICE_WEATHER` | **unused** |

### Internal (not for the app)

`/app/v1/internal/*` (session-fence, open-owner, health-provider, health-samples, health-zone-change, calendar-demand, place-moved, place-arrived) carry Worker-to-owner-object calls. A request from the app never reaches them.

### App calls with no backend route

App `main` calls these. The backend has no handler for them, so they answer 404:
- `GET /app/v1/check-in` and `POST /app/v1/check-in/{id}/answers` (`src/agent/appRoutesClient.ts:423-427`, contract `src/agent/contracts/proposed/check-in.ts`);
- `/app/v1/health/cycle`, `/health/cycle/consent` and `/withdraw` (`proposed/cycle.ts`).

These are proposals waiting on a backend contract; see section 5.

## 2. Contract revisions

**The header.** Every app call sends `x-waldo-app-contract: name=revision,…` (`core.ts:13`).
- A contract the header leaves out, or a header that does not parse, reads revision 1 (`appContractRevision`, `core.ts:24`).
- A response grows past revision 1 only for a request that names a later one. That keeps an installed build's strict parsers safe.
- Names the backend does not know are kept.

**The handshake.** `GET /app/v1/sync/handshake` and the socket's `hello` (`sync.ts:24-36`) return one standing per contract: `current`, `behind`, `ahead` or `unknown_to_server`.
- For each revision the app is behind on, the standing lists the one-line summary from `APP_CONTRACT_CHANGES` (`contract-history.ts:30`).
- `update_recommended` is true when the app is behind on `health` or `chat`.
- The handshake reaches the app from deploy 10 (section 0).

**Served now** (`APP_SERVED_REVISIONS`, `contract-history.ts:21`):

| Contract | Served | App main names | Constant |
|---|---|---|---|
| health | 22 on integration (21 in deploy 9) | 21 | `health-ingest.ts:907`, the highest `HEALTH_*_REVISION_V1` |
| chat | 12 | 11 | `core.ts:182` |
| approvals | 10 | 9 | `approvals.ts:129` |
| controls | 28 | 17 | `controls.ts:266` |
| onboarding | 8 | 4 | `onboarding.ts:393` |
| auth | 2 | 2 | `core.ts:228` |
| device | 2 | — | `device-signals.ts:26` |
| device_calendar | 2 | — | `device-context.ts:189` |
| phone_context | 2 | — | `contacts-location.ts:81` |
| autonomy, activity, cards, sync, screens | 1 | — | `autonomy.ts:9`, `activity.ts:7`, `cards.ts:8`, `sync.ts:9`, `screens.ts:7` |

The app also names `act_without_asking=1` (`controls.ts:93`). That is a presence flag the controls routes read (`declaresActWithoutAsking`). It is not in `APP_SERVED_REVISIONS`, so the handshake reports it as `unknown_to_server`.

**Bumping a revision.** These rules keep the change additive, per `.claude/rules` and the app.v1 rule:
1. Add a constant `X_REVISION = n` beside the schema, and give each new field a default or make it optional.
2. Gate the new shape on `appContractRevision(header, name) >= n`. An older build must get exactly the old shape.
3. Raise the served number:
   - for health, add the constant to the `Math.max` at `health-ingest.ts:907`;
   - otherwise, point `APP_SERVED_REVISIONS` at the new constant.
4. Add the one-line summary under that contract in `APP_CONTRACT_CHANGES`. Use `null` only where no note was kept.
5. `test/output-handshake-coverage.test.ts` keeps every contract name a route reads in the served list.
6. The app vendors the file verbatim and records its SHA in `src/agent/contracts/README.md`, then raises its `APP_CONTRACT_REVISIONS` (`src/agent/contractRevisions.ts`).

Never remove, rename or retype a field.

## 3. Building without a backend change

Each item below runs on live routes in staging today. The app only has to call them.

- **Memory files.**
  1. Stage the file with `POST /chat/uploads`.
  2. Name its `upload_id` and source with `POST /onboarding/memory-files` (`onboarding` 7).
  - Pasted text goes as a `.md` upload, or as `POST /memory/import` (`onboarding` 8; poll with `GET /memory/import`).
  - What Waldo kept appears in `/controls?view=constellation`, and in `/knows` once that route is forwarded.
- **Controls views.** One route, `GET /controls?view=…`:
  - `day`, with quests at `controls` 18 and schedule controls at 16;
  - `connections`, with the catalogue at 17;
  - `activity`;
  - `constellation`, with its span at 28;
  - `days` (day history, 6);
  - `people` (22);
  - `agent_mail` (10);
  - `phone`, `account`.

  Actions are `POST /actions` with `{ view, action, … }`. Watching is its own route: `GET /watching` and `POST /watching/close|move`.

  Name the `controls` revision whose fields the screen draws. The app names 17 today, so it gets none of the fields from 18 to 28.
- **Facts the brain reads.** Each one becomes a fact on Waldo's next run:
  - unlock (`device` 2);
  - power, app open and sleep plan (`device` 1);
  - focus (`/device/focus`);
  - screen time (`/screen-time/days`);
  - contacts and location points (`/phone-context/*`, `phone_context` 2; a full book can go in pages);
  - phone calendar with attendees, notes, links and RSVP (`device_calendar` 2, consent copy 2).

  Contacts and location points need the consent screen first (`/phone-context/consent`).
- **Opening the app refreshes Home.**
  1. On every foreground, including an open from a notification, send `POST /device/app-open` (`device` 1) with the screen it opened on.
  2. Waldo starts a run within about 15 seconds. The run reads the day and may write the Home card.
  3. When the card is written, the sync socket (or the silent push, when the app is closed) asks for the `today` topic.
  4. On a `today` sync, and on open, re-read `GET /home-card` along with `/today`. `state: 'written'` carries the card's text for the owner's today; `none` means there is no card for today.
  - Opens from one phone within 5 minutes count as one; the extra calls answer `coalesced`. That is a cost backstop, so keep sending every open.
  - In the Worker, these routes need `DEVICE_SIGNALS` on. It is on in staging.
- **Chat uploads.**
  1. `POST /chat/uploads` returns an `upload_id`.
  2. The send carries `attachments: [{ upload_id }]`.

  A file a turn produced comes back as a `file` part (`chat` 4), read at `GET /files/{file_ref}`.
- **Onboarding `start` and redo.**
  - `POST /onboarding/actions { request_id, action: 'start' }` arms Waldo's first run.
  - A `start` after onboarding finished is a redo. It arms a fresh first run and a fresh health read, and the redo's first run takes the first report again with a later `taken_at` (#2435, #2450).
  - Key a cached first report by `taken_at`.
  - The app can read the first-report route from deploy 10 (section 0).
- **Health history.** `/health/history/chunk`, `/finish` and `/long-history` are live and unused (app #324). The first report no longer waits on `finish` (#2450). The upload still feeds Waldo's history.

## 4. Live routes with no app consumer, by user value

The ranking is my judgment of what the owner sees soonest. It is not a ruling.

1. **Health history upload** (`/health/history/*`, `/health/long-history`): months of wearable history for the health wedge. Today Waldo sees only what live ingest sent.
2. **What Waldo knows** (`/knows`, `/knows/edit`, `/knows/history`): the owner sees and corrects Waldo's model of them. From deploy 10.
3. **Onboarding follow-ups, summary and progress** (`onboarding` 6, `/onboarding/progress`): setup feels like a conversation, and progress is honest. Progress from deploy 10.
4. **Live sync** (`/sync/socket`, `/sync/handshake`, plus the silent push): the app refreshes when something changes, with no polling, and is told when it is behind. From deploy 10.
5. **Watching** (`/watching`, close, move): what Waldo is keeping an eye on, which the owner can move or drop.
6. **Activity and undo** (`/activity`, `/activity/undo`): what Waldo did and why, with undo. From deploy 10.
7. **Device facts** (unlock, focus, power, app open, sleep plan, contacts, location): more of the owner's day reaches Waldo.
8. **Chat uploads and files**: send Waldo a document or photo, and get its PDFs back.
9. **Memory import** (memory files, paste): an existing owner brings their notes.
10. **Smaller ones:**
    - `/running` and stop, `/pause`, `/form` and feel, `/skills` (from deploy 10);
    - `/home-card`, `/autonomy/*`, `/findings`, `/calendar/proposals`, `/health/settings`, `/weather`, `/auth/renew`, Google pictures.

## 5. Asking for a new route

| What | Owner |
|---|---|
| Backend, data and product: contracts in `packages/contracts/src/app/*`, handlers, switches | Shivansh |
| Keeping app and backend in step: vendoring, revision pins, `contractRevisions.ts` | Ashish |
| App-only work: screens, controllers, the app's own copy | Suyash |

1. **Write the shape app-side first.** Put it in the app's `src/agent/contracts/proposed/<name>.ts`, as `check-in.ts` and `cycle.ts` already are, and say what the screen draws.
2. **Open a backend issue or PR.** It should name:
   - the route and method;
   - the request and response;
   - which contract it extends, as the next revision of an existing contract or a new contract name;
   - what the owner sees.
3. **The backend lands:**
   - the schema and route-list entry in `packages/contracts/src/app/<area>.ts`;
   - the revision constant and its `APP_CONTRACT_CHANGES` line;
   - the handler;
   - the Worker forward in `app-api.ts` (without it the route answers 404; see section 0);
   - a test through `handleApp`, not only the owner object.

   A new route behind a switch answers 404 until the switch is on.
4. **The app** vendors the merged file verbatim, records its SHA, and names the revision.

Contract rules: additive only, revision-gated, no removed or retyped field, and an old build gets the old shape. Health data in a response goes only to its owner.
