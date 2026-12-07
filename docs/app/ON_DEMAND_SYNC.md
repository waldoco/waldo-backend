# On-demand sync: Waldo asks the phone for fresh data

Status: backend side built (`sync` contract revision 2); the app side is not built. This page is for the app lane.

Waldo's model can ask the owner's phone for fresh data whenever a run needs it, through the `request_phone_sync` tool. The
backend sends the ask over the app's live socket, or a silent push when the app is closed. The phone reads what it holds and
uploads it through the routes it already uses, echoing the ask's number. When that upload lands, the backend writes a fact naming
the ask it answered, and the next run sees it. Delivery is best effort: there is no promised time, and the model is told so.

Contract: `packages/contracts/src/app/sync.ts`. Backend: `packages/runtime/src/output/live-sync.ts` (socket, push, ask ledger),
`packages/runtime/src/channels/app-api.ts` (`SYNC_ANSWER_PATHS`, the answer seam), `OwnerDO.phoneSyncAnswered`.

## The socket (app open)

- `GET /app/v1/sync/socket` with `upgrade: websocket`, the app credential (`authorization: Bearer …`) and `x-waldo-app-contract`
  (declare `sync=2`).
- The server first sends `{"type":"hello","handshake":{…}}`, the same contract handshake as `GET /app/v1/sync/handshake`.
- Ping every 30 s while in the foreground: `{"type":"ping"}`, and the server answers `{"type":"pong","at":…}`. The server counts a
  socket as live only if it pinged within 90 s (`SOCKET_LIVE_MS`). A suspended iOS app can keep its TCP connection open, so a
  socket that has gone quiet gets a silent push as well.
- An ask arrives as `{"type":"sync","topics":[…],"at":<epoch ms>,"seq":<int ≥ 1>}`. After handling it, send
  `{"type":"ack","seq":N}`.

## The silent push (app closed)

The backend sends this through Expo with `_contentAvailable: true`, `priority: "normal"`, and no title, body or sound:

```json
{ "waldo_sync": 1, "topics": ["health_ingest", "phone_calendar"], "seq": 41 }
```

On iOS it arrives as content-available and wakes a background task. On Android it arrives as a data-only message.

Pushes are paced at one per 20 minutes (`SILENT_PUSH_MIN_INTERVAL_MS`). An ask that comes inside that window waits for the next
push. That push carries every waiting topic under the newest `seq`.

## What each topic asks the phone to do

The topics below are the pull topics (`PHONE_PULL_TOPICS`). Each asks the phone to read what it holds now and upload it. The UI
topics (`chat`, `today`, `health` and the rest) keep their old meaning: re-read a backend read for the screen. `health` never asks
for an upload.

| Topic | The phone reads | Uploads to |
|---|---|---|
| `health_ingest` | An ingest pass over the health kinds the owner consented to, since the last anchor | `POST /app/v1/health/ingest` |
| `phone_calendar` | A snapshot of the phone calendar | `POST /app/v1/device/calendar` |
| `contacts` | The address book, if the owner shares contacts | `POST /app/v1/phone-context/contacts` |
| `location` | The current location, if the owner shares location | `POST /app/v1/phone-context/location` |
| `device` | The current place reading | `POST /app/v1/device-context/place` |
| `screen_time` | Screen-time days not yet sent | `POST /app/v1/screen-time/days` |

Skip any topic the owner has not consented to, or whose switch is off on the phone. Send nothing for it: the model reads a missing
answer as "not answered yet", never as "nothing there".

## Echo the seq

Every upload made because of an ask carries that ask's `seq` in a header:

```
x-waldo-sync-seq: 41
```

- Use the `seq` from the socket message or push that asked. If one sync carried several topics, every one of those uploads carries
  the same `seq`.
- Uploads the app makes on its own send no header.
- Only a 2xx upload to one of the six routes above counts. Any other upload with the header is ignored.
- The model names the ask `sync-<seq>`. An echo of seq N answers every ask at or before N that was waiting on that topic, because a
  paced push carries earlier asks under its newest seq.

The backend writes one `device` inbox fact per ask and topic it answers: event `phone_sync_answered`, with
`sync: { request_id, topic }`. The fact holds no data. The run reads what landed with that topic's own tool.

## iOS limits (why delivery is best effort)

- Content-available pushes are budgeted by iOS. It may delay or drop them, usually after a few an hour, in Low Power Mode, or once
  the user has force-quit the app. Android Doze can also hold normal-priority data messages.
- HealthKit cannot be read while the phone is locked (data protection). A background task woken on a locked phone must skip
  `health_ingest` or wait until the phone unlocks. The next ingest after unlock carries the echo.
- A background task has about 30 seconds. Do the upload calls first, and keep the ack to the socket.

## The app's half (not built)

At app `main` c5ef6b12 (2 December), the app has none of this:

- no sync socket;
- no handler for `waldo_sync` data;
- no background notification task. `src/agent/usePush.ts` only re-reads Main chat when a push arrives in the foreground
  (`addNotificationReceivedListener` → `runtime.pushArrived()`).

To build:

1. The socket client in the foreground: connect, ping every 30 s, handle `sync`, send `ack`.
2. A background notification task for the `waldo_sync` push (expo-task-manager + expo-notifications, plus the iOS
   `remote-notification` background mode).
3. One dispatcher, shared by the socket and the push, that maps each pull topic to the upload the app already makes, adds the echo
   header, and skips topics without consent or switched off.
4. Declare `sync=2` in `x-waldo-app-contract`.

Until this ships, `request_phone_sync` still sends: the push goes out and the socket message is written. Nothing answers, so no
answer fact lands, and the model is told it cannot count on one.
