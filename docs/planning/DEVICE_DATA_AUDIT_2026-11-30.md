# Device data the apps could send: audit, 30 November 2026

Planning only. Nothing here is built or authorised by this document.
- Backend facts were checked at waldo-backend e0b6d2515 (claude/b10-followups); the same files on this branch were not re-read.
- App facts are checked at the main checkout of waldo-app.
- Every backend reader named below sits behind a Worker switch that is off unless set to "1".

**Backend state** is one of:
- **no contract**
- **contract unused:** a schema, route or reader exists, but nothing feeds it or nothing reads it.
- **used:** a named reader puts it in front of the model.

**What Waldo would learn** is `[inference]`: it is the reason to want the signal, not a measured gain.

## Summary

| Signal | App today | Backend state | What Waldo would learn |
|---|---|---|---|
| Screen time | Android native module, debug screen only, never sent; nothing on iOS | used: `get_screen_time` tool, on demand only | Late-night phone use, so sleep onset and light. Focus fragmentation in the sharp hours. Weekend vs weekday drift. |
| App usage categories | Computed on Android in the same debug module, never sent | used: inside `get_screen_time` `categories[]` | Social or entertainment late at night vs work late at night: wind-down vs overwork. |
| Place / zone | Coarse geohash cell, foreground only; `arrived` never sent | used: `get_device_context`; `zone_changed` facts | Travel and time-zone shifts as they happen; home vs away; jet-lag planning. |
| Arrivals (home, gym, office) | No code; background location blocked in `app.json` | used: arrival path built (`ARRIVAL_LOOK`), never fed | The workout actually happened; leaving work late; a commute that eats the evening. |
| Weather | Nothing collected; attribution UI only | used: `get_weather` (server-side WeatherKit on the stored cell); the inbox weather fact has no producer | Heat or AQI against a planned run; a rainy-day plan B. |
| Motion / activity (still, walking, driving) | No code | no contract (location's travel_started/ended exist, no producer) | Driving, so hold a message; long sitting stretches; a walk taken. |
| Phone calendar | Ships: expo-calendar, -1 to +14 days, foreground and health-sync wakes | used: `query_phone_calendar`, calendar facts (ONE_LOOP), coverage | Already in use. Gap: iOS Reminders are not read. |
| Focus / Do Not Disturb | No code | used: `/app/v1/device/focus` feeds `nightLine`; no caller; focus facts have no producer | They're in a focus block or asleep now, so hold speaking until it ends. |
| Other apps' notifications | Only Waldo's own push | no contract | Interruption load on Android only; there's no iOS API. Low value for the privacy cost. |
| Battery / charging | No code | contract unused: `charging`/`unplugged` facts have readers but no ingest route | Phone on the charger at night as a sleep-onset proxy for owners without a wearable. |
| Photo metadata (time, place) | No code | no contract | Where and when they were (trips, events) for the life model and the People map. High privacy cost. |
| Contacts | No `expo-contacts` | used: contract, route and facts behind `PHONE_CONTEXT` (see the contacts proposal) | Who matters: the People map, recognising mail and calendar people. |
| Timezone | Sent with place wakes, controls and health ingest | used | Already in use. |
| Steps | Via HealthKit / Health Connect only | used: health plane | Already in use. |
| App opens | AppState is used internally, never reported | contract unused: the `app_open` fact has readers, no ingest | When they look at Waldo, so when a message lands best. |
| Locale | No code | no contract | Crisis-line country when the zone is unknown (crisis-line.ts takes a locale and always gets null today); spelling. |
| Alarms / next wake time | No code | no contract | Planned wake, so the sleep opportunity tonight. Android `getNextAlarmClock`; AlarmKit on iOS 26. |
| Scheduled sleep (bedtime) | HealthKit sleep samples only, not the schedule | no contract | The intended sleep window against actual sleep. |
| Network, headphones, ambient light | No code | no contract | Marginal. Not recommended. |
| Device facts (OS, model, app version) | Push record has id, provider, environment and token only | no contract | Support and compatibility (which app build an owner runs), not inference. |

## Details and sources

### Screen time and app categories
- App: `waldo-app/modules/screen-time` (Android UsageStatsManager), summarised on the phone in `src/summariseDay.ts`. It is reached only from `app/(app)/screen-time-debug.tsx:37`, behind `__DEV__ && SCREEN_TIME_SPIKE` (`src/config/devFlags.ts:107`). `PACKAGE_USAGE_STATS` is added only with `WALDO_SCREEN_TIME_SPIKE=1` (`plugin/withScreenTime.js:15`).
- iOS: nothing; there is no FamilyControls entitlement.
- Backend: contract `contracts/src/app/screen-time.ts:46-104` (package names refused, categories only); route `app-api.ts:335`; migration `20261103120000_screen_time.sql`; reader `tools/live/screen-time.ts:44`.
- The `screen_time_landed` fact (`inbox/facts.ts:76`) has no producer, so a run never hears that a day landed.
- Platform: Android UsageStatsManager (done). iOS DeviceActivity / FamilyControls: opaque tokens, readable only inside a report extension. iOS needs its own design.

### Place, zone and arrivals
- App: `src/agent/placeDeps.ts:21` (`Accuracy.Lowest`); 5-character geohash (`geohash.ts:3`); cell sent on foreground wakes only (`placeController.ts:144`).
- Background location is blocked (`app.json`), and iOS has `NSLocationDefaultAccuracyReduced`.
- Backend: `device-context.ts:82-133`; `get_device_context`; `zone_changed` fact (`app-device-context.ts:104-108`).
- The arrival path (`owner-do.ts:2091`, `ARRIVAL_LOOK`) is unfed.
- Platform: region monitoring / CLVisit (needs Always), Android Geofencing.

### Weather
- Server-side: `tools/live/weather.ts:33` (WeatherKit, on the stored cell; `DEVICE_PLACE` + `DEVICE_WEATHER`).
- `inbox/weather.ts:7` `weatherFact` has no caller, so runs see weather only when the model asks.
- Nothing to send from the phone. A producer on the backend would close this.

### Motion
- No app code.
- Platform: CoreMotion `CMMotionActivityManager` (`NSMotionUsageDescription`); Android `ActivityRecognitionClient` transitions (`ACTIVITY_RECOGNITION`).

### Phone calendar
- Ships: `src/agent/phoneCalendarDeps.ts`, `phoneCalendarController.ts:227`.
- Backend: `device-context.ts:177-275`, `query_phone_calendar`, calendar facts, `owner-do.ts:2437`, coverage at `owner-do.ts:5515`.
- Reminders are off (`remindersPermission:false`).

### Focus / DND
- Backend: `contracts/src/app/core.ts:245-254`, `owner-do.ts:2207`/`3164`, `night.ts:8-30` → `nightLine`. It falls back to the usual-sleep answer.
- Platform: iOS `INFocusStatusCenter` tells only that some focus is on, and needs the Communication Notifications entitlement. Android `getCurrentInterruptionFilter()` (`ACCESS_NOTIFICATION_POLICY`).

### Battery / charging
- `inbox/facts.ts:76` (`charging`/`unplugged`); readers at `inbox/loop-port.ts:38`, `inbox/views.ts:61`.
- There is no `/app/v1/...` route that accepts them.
- Platform: `expo-battery`, or `UIDevice.batteryState` / Android `ACTION_POWER_CONNECTED`.

### Photo metadata
- Platform: PhotoKit `PHAsset.creationDate` / `.location`; Android MediaStore (`ACCESS_MEDIA_LOCATION`).
- This would need its own consent source and a retention rule. Its locations are as sensitive as a location trace.

### App opens, locale, alarms, sleep schedule
- `app_open` (`facts.ts:80`) has readers, no route.
- Locale: `delivery-gate/crisis-line.ts` `countryOf(zone, locale)` uses the locale when the zone names no country. Every caller passes null today.
- Alarms: Android `AlarmManager.getNextAlarmClock()`; AlarmKit (iOS 26).
- Sleep schedule: not read from HealthKit.

## Where the cheapest gains are `[inference]`, for ranking later

1. **Backend-only producers for readers that already exist:** the weather fact and the `screen_time_landed` fact.
2. **Small app senders into routes or facts that already exist:** focus on/off, charging/unplugged, app opens, locale with the timezone wake. Each needs an app call and, for charging and opens, a small additive route.
3. **Screen time out of debug on Android:** route and reader exist; it needs the consent step (decision 22) and a sender.
4. **New contracts with their own consent:** motion, arrivals (background location), alarms and the sleep schedule. Photo metadata and other apps' notifications come last, on privacy cost.

Each of these is an `app.v1` additive revision and an app-lane change. None is authorised by this document.
