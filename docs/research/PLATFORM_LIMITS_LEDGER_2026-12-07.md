# Platform limits ledger: what the phone won't give Waldo, and how others get around it

Status: researched 7 December 2026 against Apple and Google developer docs, the App Store Review Guidelines and Play policy pages as they read that day. Lines marked [inference] are conclusions drawn from those sources. Lines marked [unconfirmed] rest on a non-primary source. Eight load-bearing claims were re-checked against the source pages themselves: DeviceActivityReport network isolation, HealthKit third-party sharing, HealthKit locked-phone reads, the HealthKit hourly cap, App Store 5.1.2(i), Health Connect's 30-day window, Health Connect's missing new-data notification, and Android Live Update uses. Every other line rests on a research agent's citation, which was not re-checked.

## Why this exists

The owner approved five proactive behaviours: a walk window, a readiness-shaped day, leave-by, a travel day and a weekly plan. Each needs phone signals that iOS or Android restrict. Other apps ship around some of these limits, so for each limit we ask: what is the sanctioned route, and what does it cost in permission, store review and battery?

Rules:
- Sanctioned APIs only.
- Consent and review cost are recorded next to the capability.
- Health and message content stays inside the owner's authorized boundary (CLAUDE.md).
- Both platforms are covered, or the row says why one can't be.

## Summary

| # | Limit | Route found | Verdict | Owner |
|---|---|---|---|---|
| L1 | Screen Time | iOS: threshold events from a DeviceActivityMonitor extension, not raw totals. Android: full usage data with special access. | Android: build now. iOS: build after a probe. | App lane |
| L2 | Focus | iOS: a Focus Filter that the owner maps to a Waldo mode. Android: only the global filter level. | iOS: build now. Android: filter level only. | App lane |
| L3 | Background location | iOS: `CLMonitor` circles plus Visits. Android: geofences. Both need background permission and store review. | Build after a probe. Store submission is the owner's. | App lane, owner |
| L4 | Health delivery cadence | iOS: background delivery, with some types capped hourly and no reads while locked. Android: no push, only change tokens. | Build now, and treat the phone as best-effort. Wearable clouds give freshness. | App lane, backend |
| L5 | Health to a cloud AI | Explicit, named consent is required. HealthKit limits who a third party may be. Bevel ships the processor pattern with several named providers. | **Ruled 7 Dec: health reaches the model in full, with no new gate. Disclose the providers in the privacy policy.** | Owner (ruled) |
| L6 | SMS and notifications | No sanctioned booking-SMS route on either platform. Mail is the route, and Waldo already reads Gmail. | Use mail now. Android notification listener and iOS Shortcuts after a probe. | Backend, app lane |
| L7 | On-demand pulls | Silent push and FCM data messages, both best-effort. | Build the handler, but never rely on it. Pair data with the app's own wakes. | App lane |
| L8 | Glanceable surfaces | Widgets on both platforms. Live Activities on iOS. Android Live Updates are not for upcoming events. | Widget now. iOS Live Activity after a probe. | App lane, backend |
| L9 | Weather | WeatherKit REST from the backend, with 500k calls a month included. City-level location is enough. | Build now. | Backend, owner (Apple key) |

## Rows

### L1 Screen Time

- **iOS**
  - The DeviceActivityReport extension runs in a sandbox that blocks network requests ([doc](https://developer.apple.com/documentation/deviceactivity/deviceactivityreport)). Apple DTS calls that data trapped by design ([forum](https://developer.apple.com/forums/thread/817516)).
  - What can get out is an event: `DeviceActivityEvent` takes a time threshold for chosen apps or categories ([doc](https://developer.apple.com/documentation/deviceactivity/deviceactivityevent)). The monitor extension then receives `eventDidReachThreshold` ([doc](https://developer.apple.com/documentation/deviceactivity/deviceactivitymonitor)).
  - Apple documents no network ban for the monitor extension. A developer reports a URLSession call completing from it [unconfirmed] ([forum](https://developer.apple.com/forums/thread/846053)). Missed or early callbacks are also reported [unconfirmed].
- **Cost on iOS**
  - `.individual` authorization (iOS 16+).
  - The account holder must request the Family Controls distribution entitlement for the app and for each extension ([doc](https://developer.apple.com/documentation/familycontrols/requesting-the-family-controls-entitlement)).
  - App Review 4.10 forbids charging for the Screen Time APIs themselves ([guidelines](https://developer.apple.com/app-store/review/guidelines/)).
- **Android**
  - `UsageStatsManager` with the `PACKAGE_USAGE_STATS` special access, which the user grants in Settings ([doc](https://developer.android.com/reference/android/app/usage/UsageStatsManager)).
  - Events are kept only a few days, and calls return null while the phone is locked.
  - No Play declaration is needed. The User Data policy requires a prominent disclosure and consent ([policy](https://support.google.com/googleplay/android-developer/answer/10144311)).
- **Shipped:** Opal uses the Screen Time API ([store](https://apps.apple.com/us/app/id1497465230)). one sec combines it with Shortcuts app-open automations ([help](https://tutorials.one-sec.app/en/articles/10309122)).
- **Verdict:** Android, build now. iOS, build after a probe.
- **Probe:** a monitor extension with two thresholds, for example 30 minutes of social apps and any use after 23:00. It writes the event to an App Group, and the main app sends it at its next wake. Also try a direct network call from the extension on a real device. The entitlement request goes in first, because approval takes time.

### L2 Focus

- **iOS**
  - `INFocusStatus` gives only `isFocused` ([doc](https://developer.apple.com/documentation/intents/infocusstatus)).
  - A Focus Filter (`SetFocusFilterIntent`) receives the parameter values the owner set for that Focus, so Waldo can offer a "mode" parameter: work, rest, sleep, driving ([doc](https://developer.apple.com/documentation/appintents/setfocusfilterintent)).
  - When the app isn't running, `perform()` runs in an extension, and it runs again with defaults when the Focus ends ([WWDC22](https://developer.apple.com/videos/play/wwdc2022/10121/)).
  - The owner picks the value once per Focus.
- **Android**
  - `getCurrentInterruptionFilter()` returns only the global level ([doc](https://developer.android.com/reference/android/app/NotificationManager)).
  - `getAutomaticZenRules()` returns only the rules the calling app owns, so a third-party app cannot see which mode the user is in.
- **Verdict:**
  - iOS, build now: a small App Intent, with no review risk [inference].
  - Android: send the filter level only. This asymmetry is a platform limit, and the Focus Filter's settings screen is the only place to explain it.

### L3 Background location

- **iOS**
  - `CLMonitor` supports up to 20 conditions per app and relaunches a terminated app when location is authorized. It stops at reboot until the first unlock ([doc](https://developer.apple.com/documentation/corelocation/monitoring-the-user-s-proximity-to-geographic-regions)).
  - Visits relaunch a terminated app ([doc](https://developer.apple.com/documentation/corelocation/cllocationmanager/startmonitoringvisits())).
  - Significant change fires at about 500 m, at most every 5 minutes ([doc](https://developer.apple.com/documentation/corelocation/cllocationmanager/startmonitoringsignificantlocationchanges())).
  - Relaunch after termination needs Always. Ask When In Use first, then Always later; the Always request can be made only once ([doc](https://developer.apple.com/documentation/corelocation/requesting-authorization-to-use-location-services)).
  - Review checks that background modes are used for their purpose (2.5.4), that purpose strings are clear (5.1.1(ii)), and that location is used only when relevant (5.1.5).
  - No-review fallback: Shortcuts Arrive and Leave automations can run immediately on iOS 17+ ([support](https://support.apple.com/en-us/111098)), but the owner has to build them.
- **Android**
  - Geofencing allows 100 geofences, with latency usually under 2 minutes and up to 6 minutes when stationary. Re-register after a reboot ([doc](https://developer.android.com/develop/sensors-and-location/location/geofencing)).
  - `ACCESS_BACKGROUND_LOCATION` needs the Play declaration and a short video. Only one background feature is allowed per app, and it must be core ([policy](https://support.google.com/googleplay/android-developer/answer/9799150)).
  - From 27 Jan 2027, `ACCESS_FINE_LOCATION` also needs a declaration for apps targeting Android 17 [unconfirmed: from the agent's reading, not re-checked] ([policy](https://support.google.com/googleplay/android-developer/answer/9888170)).
  - Activity Recognition transitions (walking, running, in vehicle) arrive by `PendingIntent` ([doc](https://developer.android.com/develop/sensors-and-location/location/transitions)).
- **Verdict:** build after a probe.
  - The cheapest signal is a circle for each named place (home, gym, office), plus Visits on iOS and Activity transitions on Android.
  - The single background feature to declare is "arrives and leaves places you named, to plan your day around them".
  - Probe: on the owner's phone, measure arrival and departure latency and battery over 3 days.
  - Store submission is an owner step.
  - Today `arrived` never fires because no places are named. Naming home and gym in onboarding comes first.

### L4 Health delivery cadence

- **iOS**
  - Background delivery needs the `com.apple.developer.healthkit.background-delivery` entitlement (iOS 15+). Some sample types are capped at hourly, and `stepCount` is one of them. Apple publishes no full per-type list. If the handler skips the completion call 3 times, delivery stops ([doc](https://developer.apple.com/documentation/healthkit/hkhealthstore/enablebackgrounddelivery(for:frequency:withcompletion:))).
  - While the phone is locked, a background read may fail because the store is encrypted; writes are cached until unlock ([doc](https://developer.apple.com/documentation/healthkit/protecting-user-privacy)).
  - On watchOS, the budget is 4 wakes an hour with an active complication.
- **Android**
  - Health Connect sends no notification of new data. Sync instead with `getChanges` tokens, which expire if unused for 30 days ([doc](https://developer.android.com/health-and-fitness/guides/health-connect/develop/sync-data)).
  - Background reads need `READ_HEALTH_DATA_IN_BACKGROUND`, gated by a feature check.
  - Without `READ_HEALTH_DATA_HISTORY`, reads stop at 30 days before the first grant, and a reinstall resets that window ([doc](https://developer.android.com/health-and-fitness/guides/health-connect/develop/read-data)).
  - Rate limits exist but aren't published ([doc](https://developer.android.com/health-and-fitness/health-connect/rate-limiting)).
- **Verdict:** build now, and treat the phone as a best-effort pipe.
  - Turn on background delivery for sleep, workouts and HRV on iOS.
  - Run a WorkManager change-token sync on Android, and ask for the history permission at onboarding.
  - For freshness, prefer the wearable's cloud (WHOOP and Oura webhooks, `docs/app/WHOOP_AND_OURA_2026-10-21.md`).
  - The model should read a health fact's age and say when it is stale, rather than assume it is current.
  - Probe: delivery latency per type on the owner's iPhone, locked and unlocked.

### L5 Health going to a cloud AI (ruled 7 Dec)

**Owner ruling, 7 Dec 2026.** Don't get strict about this. The model gets the owner's health in full, as now. There is no pseudonymizing, no extra consent gate and no cut-down data. The rebuild's point was that code was blinding the model, and that must not come back. The model providers are disclosed in the privacy policy and told to users. Major model makers already connect health data to their own assistants. The research below is kept as background. Where it disagrees with this ruling, the ruling wins.

What the ruling still leaves to do, as copy only:
- The privacy policy names each model provider Waldo can route to and says health data is sent to them to answer the owner.
- The App Privacy label matches the policy.
- The existing health consent text points to the policy.

If App Review asks under 5.1.2(i), the answer is copy: name the providers on the existing consent screen. It never means a new gate on what the model sees.

- **App Store 5.1.2(i)**, changed 13 Nov 2025: apps must disclose sharing personal data with third parties, "including with third-party AI", and get explicit permission first ([guidelines](https://developer.apple.com/app-store/review/guidelines/)). A February 2026 rejection asked the developer to name the data and the recipient, ask before sending, and put it in the privacy policy ([forum](https://developer.apple.com/forums/thread/816140)).
- **5.1.3**: health data may not be used for advertising or data mining, and may not be stored in iCloud.
- **HealthKit privacy rules**: HealthKit data may go to a third party only with the user's express permission. Even then, the third party must "also provide a health or fitness service to the user" ([doc](https://developer.apple.com/documentation/healthkit/protecting-user-privacy))
  - [inference] No page says whether a model provider acting as Waldo's processor is a "third party" here. If it is, sending HealthKit-derived data to a general model provider may not fit that sentence even with consent. This is the highest-stakes open question in the ledger.
- **Play and Health Connect**
  - Third-party transfer needs explicit consent. Other transfers, uses and sales are prohibited ([policy](https://support.google.com/googleplay/android-developer/answer/9888170); the newer text is marked Preview, [here](https://support.google.com/googleplay/android-developer/answer/16909972)).
  - The User Data rules also cover third-party AI integrations ([policy](https://support.google.com/googleplay/android-developer/answer/10144311)).
  - No clause on model training. [inference] Treat training as barred.
- **What shipped HealthKit apps with an AI coach do** (researched 7 Dec; Bevel's policy re-checked at the source)
  - **Send to outside model providers, framed as processors:**
    - **Bevel Intelligence** reads Apple Health. Its policy names Anthropic, OpenAI, Gemini on Vertex AI and Baseten-hosted open models in a sub-processor table. It sends pseudonymized health information only when the user turns the feature on, with reproductive data behind a second toggle. It says it does not knowingly use providers that retain or train on inputs, and keeps the biometric data used for a reply for up to 3 days ([policy](https://www.bevel.health/privacy-policy)). It is live on the App Store after the 5.1.2(i) change. That is passive evidence that review accepted it, not a ruling.
    - **Welltory** names OpenAI as the processor for its in-app AI ([policy](https://welltory.com/privacy)).
    - **WHOOP Coach** runs on OpenAI ([case study](https://openai.com/index/whoop)). Its retention terms are [unconfirmed].
  - **Keep the model on the device or in-house:**
    - **Athlytic** and **Gentler Streak** use Apple Intelligence or on-device processing ([Athlytic](https://apps.apple.com/us/app/id1543571755), [Gentler Streak](https://gentlerstories.com/gentlerstreak/privacypolicy)).
    - **Apple's Workout Buddy** and **Google's coach** use their makers' own models ([Apple](https://www.apple.com/legal/privacy/data/en/intelligence-engine/), [Google](https://support.google.com/googlehealth/answer/17055092)).
    - **Oura Advisor** is an opt-in, and Oura doesn't name its model ([help](https://support.ouraring.com/hc/en-us/articles/39512345699219)).
  - **Hand off to the owner's own assistant, with a separate consent:**
    - **Welltory** connects to ChatGPT or Claude over MCP.
    - **Health Auto Export** has an MCP server the user points their own AI at.
  - **No shipped policy addresses HealthKit's "health or fitness service" test directly.** The apps that send data out rely on the processor framing.
  - [inference] GDPR's definition of "third party" (Art. 4(10)) excludes processors.
  - **Rejections despite a named processor:** two 2026 forum threads show apps using Gemini rejected under 5.1.2(i), one with a zero-retention processor named in its policy. Neither app read HealthKit ([815109](https://developer.apple.com/forums/thread/815109), [815715](https://developer.apple.com/forums/thread/815715)). No Apple staff answer rules on whether a processor counts as a third party.
- **What Waldo has:** a `model_processing` grant per source, next to `storage_compute` (`docs/app/ONBOARDING_AND_CONSENT_2026-10-21.md`).
- **Pre-ruling recommendation (superseded by the ruling above where they differ): the Bevel pattern.** [inference] It fits CLAUDE.md: the health consent is the one owner-level fence, and health reaches the model in full.
  1. **Consent screen.** Before the first model call, the health consent names every provider the model router can reach, fallback and degrade models included. It also says what is sent: the owner's health readings and history, in full.
  2. **Privacy policy and App Privacy label.** Both match the screen, with a sub-processor table like Bevel's.
  3. **Processor framing.** Each provider acts only as Waldo's processor to deliver Waldo's health service. Counsel confirms this reading against the HealthKit sentence above.
  4. **Retention and training.** Check each provider's DPA before claiming no retention or no training in the app. Provider requests already must not ask the provider to retain data (CLAUDE.md).
  5. **No pseudonymizing.** Bevel's pseudonymization is its own choice, not an Apple requirement. Adding it would be a new fence, which needs an owner ruling.
  6. **Hand-offs.** A hand-off to the owner's other agents (Claude, ChatGPT) follows Welltory's MCP template: a separate consent, under that agent's own terms.

### L6 SMS and notification content

- **Android**
  - Only the default SMS, Phone or Assistant app may read SMS. Exceptions include SMS money management and UPI, but not travel or bookings, and "notification enhancement" is listed as invalid ([policy](https://support.google.com/googleplay/android-developer/answer/10208820)).
  - `NotificationListenerService` needs no Play declaration, but the User Data disclosure rules apply. From Android 15, one-time codes are redacted for untrusted listeners ([doc](https://developer.android.com/about/versions/15/behavior-changes-all)).
  - [inference] OEM assistants such as Samsung Now Brief and OnePlus Mind Space are system apps with privileges a Play app can't get [unconfirmed sources].
- **iOS**
  - There is no SMS or notification access.
  - On iOS 26, Shortcuts Message and Email automations can run without confirmation ([support](https://support.apple.com/guide/shortcuts/enable-or-disable-a-personal-automation-apd602971e63/9.0/ios/26)). Whether the message body reaches an App Intent as input is [unconfirmed], and the owner has to build the automation.
- **Verdict:**
  - Mail is the route now. Booking confirmations arrive by email, and Waldo already reads the owner's Gmail. This depends on the `read_thread` account and auth failures in the 4–7 Dec traces, which the trace-fix lane is fixing.
  - Android notification listener: after a probe. It captures travel and delivery notifications; disclose it, and treat it as sensitive.
  - iOS Shortcuts message automation: after a probe, offered as an optional setup step.
  - Booking SMS is not possible on either platform for a store app.

### L7 On-demand pulls while the app is in the background

- **iOS**
  - Silent push uses `content-available` with `apns-priority: 5`. Apple says not to send more than two or three an hour. The app gets about 30 seconds, and a force-quit app is not woken ([doc](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app), [DTS](https://developer.apple.com/forums/thread/666149)).
  - `BGAppRefreshTask` runs when the system decides ([doc](https://developer.apple.com/documentation/backgroundtasks/bgapprefreshtask)).
- **Android**
  - High-priority FCM is delivered in Doze. It is downgraded if it doesn't lead to visible notifications ([doc](https://firebase.google.com/docs/cloud-messaging/android/message-priority)).
  - Expedited job quotas run by standby bucket, with network disabled for Rare apps ([doc](https://developer.android.com/topic/performance/power/power-details)).
  - Play forbids asking for the battery-optimization exemption unless Doze breaks core function.
  - OEM killers on Samsung and OnePlus revert exemptions [unconfirmed] ([dontkillmyapp](https://dontkillmyapp.com/oneplus)).
- **Verdict:** build the handler, never depend on it.
  - `request_phone_sync` should tell the model that a reply may take minutes or never arrive.
  - The app should send what it has at every wake it already gets: app open, HealthKit delivery, place events, Focus changes.
  - Probe: round-trip time and the delivery rate on the owner's two phones over a day.
  - Staging push must be configured first (Expo/FCM, an owner step).

### L8 Where Waldo can show something without sending a message

- **iOS**
  - Widgets get roughly 40–70 reloads a day ([doc](https://developer.apple.com/documentation/widgetkit/keeping-a-widget-up-to-date)). A recent iOS release added widget push (`WidgetPushHandler`), which is budgeted [unconfirmed which version; the current release may be iOS 27] ([doc](https://developer.apple.com/documentation/widgetkit/updating-widgets-with-widgetkit-push-notifications)).
  - Live Activities run up to 8 hours, then stay up to 12 on the Lock Screen. They have a 4 KB payload and no network access ([doc](https://developer.apple.com/documentation/activitykit/displaying-live-data-with-live-activities)). They can be started by push (iOS 17.2+) and updated at priority 5 without using the hourly budget ([doc](https://developer.apple.com/documentation/activitykit/starting-and-updating-live-activities-with-activitykit-push-notifications)).
  - Smart Stack relevance is a hint, not a guarantee ([doc](https://developer.apple.com/documentation/widgetkit/timelineentryrelevance)).
- **Android**
  - Glance widgets update from a worker or in response to an FCM message ([doc](https://developer.android.com/develop/ui/compose/glance/glance-app-widget)). The minimum update period is 30 minutes.
  - Android 16 Live Updates are for active, mostly user-started activities. Google lists "upcoming calendar events" and "alerts" as inappropriate ([doc](https://developer.android.com/develop/ui/views/notifications/live-update)).
  - AppFunctions are callable only by system assistants and are experimental ([doc](https://developer.android.com/ai/appfunctions)).
  - Wear complications poll no faster than every 5 minutes ([doc](https://developer.android.com/training/wearables/exposing-data-complications)).
- **Verdict:**
  - Widget now on both platforms, showing the Home card. This needs the backend to actually write the Home card, which the trace-fix lane is fixing.
  - iOS Live Activity for leave-by and the walk window: after a probe, started by push only when the window is real.
  - Android: a normal notification for leave-by. A Live Update only once the owner has started the trip.

### L9 Weather and place

- WeatherKit REST includes 500,000 calls a month in the developer membership. Paid tiers start at $49.99 a month for 1M calls. Apps must show the Apple Weather mark and a link to the data sources ([doc](https://developer.apple.com/weatherkit/get-started/)).
- Alternatives:
  - Google Weather API: 10k free events a month, then $0.15 per 1,000 ([pricing](https://developers.google.com/maps/billing-and-pricing/pricing)).
  - Open-Meteo: commercial use needs a paid plan, and data is CC BY 4.0 ([terms](https://open-meteo.com/en/terms)).
- Global models run at about 9–25 km grids, so a forecast at about 0.1° (city level) is enough for an hourly rain and temperature window, except in large, coastal or hilly cities ([Open-Meteo docs](https://open-meteo.com/en/docs)) [inference].
- **Verdict:** build now.
  - Wire `weatherFact` to WeatherKit REST from the backend, with coarse location from the app's last city.
  - [inference] One forecast per owner per hour is about 720 calls a month, so the included quota covers several hundred owners.
  - Owner step: create the WeatherKit key in the Apple developer account.
  - Show attribution wherever Waldo shows weather in the app.

## What to build first

1. **Home-screen widget (both platforms), showing the Home card.** It gives Waldo a glanceable surface without a message. Backend side: the trace-fix lane makes runs write the Home card.
2. **Named places.** Onboarding asks for home and gym. Add `CLMonitor` circles and Visits on iOS, and geofences with Activity transitions on Android. This unblocks leave-by, the travel day and the walk window. The background permission is asked later, with the review submission.
3. **Health wakes.** HealthKit background delivery for sleep, workouts and HRV, a Health Connect change-token sync with the history permission, and the silent-push handler for `request_phone_sync`.

Also small and ready now: the iOS Focus Filter (L2), the Android usage access (L1), and WeatherKit on the backend (L9).

Owner decisions:
- L5, how HealthKit-derived data reaches the model provider;
- the Family Controls entitlement request;
- the WeatherKit key;
- staging push setup.
