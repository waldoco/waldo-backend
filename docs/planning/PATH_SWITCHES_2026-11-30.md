# Path switches, 30 November 2026

Every key of `WALDO_SWITCHES` in `packages/runtime/wrangler.jsonc` (production `vars`, staging `env.staging.vars`), read at `e822be317`. 153 names, the same in both environments. Readers are non-comment lines under `packages/runtime/src` that name the switch (an `Env` type field counts, since several entry seams read through typed env); line numbers move with every merge, so re-grep before cutting. Generated from source; regenerate rather than hand-edit.

Deleted since this read: `WALDO_CONTEXT_CAPS`, `WALDO_CALL_CEILINGS` and `WALDO_STEPPED_WINDOW` (their staging behaviour is now unconditional, with one ceiling from the model's window), and `WALDO_STANDING_ORDERS_CHARS` and `WALDO_QUESTS_CHARS` (standing orders and quests are shown whole).

The rulings doc's "57 path switches" has no list behind it. This file is the list: **38 path switches** are below, each with what the one loop puts in its place. A path switch picks when Waldo runs, what a run sees, or whether Waldo speaks; it goes when its old branch is deleted (cleanup rules, 30 Nov), never flipped alone. Values are production / staging.

## 1. Path switches and their ONE_LOOP replacement (38)

| Switch | Prod | Staging | Readers | Replaced by |
|---|---|---|---|---|
| `ARRIVAL_LOOK` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:371`, `src/channels/owner-do.ts:2113` | Arrival look. Replaced by location facts waking the loop. |
| `BRIEF_BODY_REVISION` | 0 | 1 | `src/channels/owner-do.ts:6615` | Brief revised after body data lands. Replaced by health_landed facts in the next loop run. |
| `BRIEF_DAY_PLAN` | 0 | 1 | `src/channels/owner-do.ts:7363` | Day-plan layout in the Brief. Replaced by the loop's brief run. |
| `CALENDAR_GROUNDED_PREP` | 0 | 1 | `src/channels/owner-do.ts:4147`, `src/channels/owner-do.ts:6779`, `src/channels/owner-do.ts:6788`, `src/channels/owner-do.ts:6845` +3 | Meeting prep (pre_activity_spot). Replaced by calendar facts + model-set follow-ups. Note: meeting prep has no loop path yet (inventory gap 1, B39). |
| `CAPACITY_BUDGET` | 0 | 1 | `src/channels/owner-do.ts:7349` | [inference] Capacity budget in the planning Brief. Goes with PLANNING_BRIEF; verify with B. |
| `GENERAL_WAKE` | 0 | 1 | `src/channels/owner-do.ts:5598` | The general wake run. Replaced by the loop run (`tasks/one-loop.ts runLoopTimer`). |
| `GOOGLE_REALTIME_TRIAGE` | 0 | 1 | `src/channels/calendar-set.ts:4`, `src/channels/calendar-set.ts:5`, `src/channels/calendar-set.ts:9` | Realtime mail/calendar triage (`calendar-set.ts realtimeTriage`). Replaced by ingress facts; watch upkeep already runs under ONE_LOOP whatever it says (A20, b6fd5f932). |
| `HEALTH_SOLO_NOTICE` | 0 | 1 | `src/channels/owner-do.ts:6700` | Solo health notice sweep. Replaced by health_landed facts. |
| `HELD_RAISE` | 0 | 1 | `src/channels/owner-do.ts:6962` | Raise a held triage item later. Goes with triage. |
| `MAIL_SOURCE_FOLLOWUPS` | 0 | 1 | `src/channels/owner-do.ts:4147`, `src/channels/owner-do.ts:6952` | Mail-sourced follow-ups from the sweep. Replaced by mail facts in the loop. |
| `MEMORY_SELECTION` | 0 | 1 | `src/channels/owner-do.ts:5981` | Selection pass over recall. Already off under ONE_LOOP (owner-do reads it with ONE_LOOP !== 1). Replaced by the standing life-model summary + model search. |
| `MEMORY_SEMANTIC_RECALL` | 0 | 1 | `src/memory/semantic-recall.ts:216`, `src/memory/semantic-recall.ts:217` | Scored semantic recall. Already off under ONE_LOOP. Replaced by model search. |
| `MODEL_SET_WAKES` | 0 | 1 | `src/channels/owner-do.ts:5942`, `src/channels/owner-do.ts:6040`, `src/tools/records.ts:194` | Model-set wakes on the old path. Replaced by follow_up loop timers. |
| `PLANNING_BRIEF` | 0 | 1 | `src/channels/owner-do.ts:5768` | Planning variant of the Brief. Replaced by the loop's brief run (model judgment). |
| `PREP_PUSH_NAMES` | 0 | 1 | `src/channels/owner-do.ts:7471` | Names in the prep push. Goes with meeting prep. |
| `PROACTIVE_ACT_AHEAD` | 0 | 1 | `src/channels/owner-do.ts:5770` | Act-ahead in the look. Replaced by the loop run with the one catalogue. |
| `PROACTIVE_GATE` | 0 | 1 | `src/channels/owner-do.ts:5556`, `src/channels/owner-do.ts:5579`, `src/channels/owner-do.ts:6040`, `src/channels/owner-do.ts:6306` +2 | One gate over every Waldo-first send. Replaced by fences only (consent, quiet hours, the owner's own setting); no daily count. |
| `PROACTIVE_INTERVENTIONS` | 0 | 1 | `src/channels/owner-do.ts:5590` | The look (interventions). Replaced by loop timers (`tasks/loop-jobs.ts`: baseline Brief/Check-in/Close, model-set follow-ups and defers, facts merge); the model judges whether to speak. |
| `PROACTIVE_REVIEW_EVERY_MIN` | 90 | 90 | `src/channels/owner-do.ts:5594`, `src/channels/owner-do.ts:7294`, `src/channels/owner-do.ts:7310` | Cadence of the look. Replaced by loop timers (`tasks/loop-jobs.ts`: baseline Brief/Check-in/Close, model-set follow-ups and defers, facts merge). |
| `PROACTIVE_URGENT_PER_DAY` | 1 | 1 | `src/channels/interruptions.ts:22`, `src/channels/interruptions.ts:33` | Urgent allowance past the owner's number. Retired by the no-cap ruling. |
| `SEPARATE_TOGGLES` | 0 | 1 | `src/channels/owner-do.ts:4309` | Update sweep carries updates. Goes with the update sweep; the loop reads mail and calendar facts. |
| `TOMORROW_TODAY` | 0 | 1 | `src/channels/owner-do.ts:7344` | Close card says tomorrow's plan. Replaced by the baseline `close` slot. |
| `UPDATE_PUSH_NAMES` | 0 | 1 | `src/channels/owner-do.ts:7086` | Names in the update-sweep push. Goes with the update sweep. |
| `WAKE_BRIEF` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:325`, `src/channels/owner-do.ts:2201`, `src/channels/owner-do.ts:6040` +4 | Brief on waking (app-api route). Replaced by the baseline `brief` slot plus the app_open fact; the app route stays and its field is ignored. |
| `WAKE_BRIEF_FRESH_MIN` | 180 | 180 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:325`, `src/channels/owner-do.ts:2201`, `src/channels/owner-do.ts:6646` | Freshness window of the wake Brief. Replaced by the model judging from the told-today record. |
| `WAKE_BRIEF_TURNS_PER_DAY` | 3 | 3 | `src/channels/owner-do.ts:6346` | Daily cap on wake-Brief turns. Retired by the no-cap ruling; the cost backstop remains. |
| `WAKE_EVENT_GAP_MIN` | 30 | 30 | `src/channels/owner-do.ts:5603` | Gap between event-driven wakes. Replaced by the facts merge window (`FACTS_MERGE_MS`). |
| `WAKE_MODEL_LOOK` | plans | plans | `src/channels/owner-do.ts:7138`, `src/channels/owner-do.ts:7187` | Model role of the general wake. Replaced by the loop run on the main model. |
| `WALDO_ASYNC_TOOLS` | 0 | 1 | `src/channels/async-tools.ts:7`, `src/switches.ts:26` | Forced on under ONE_LOOP (`switches.ts:26`). Removed with the old path: always on. |
| `WALDO_CONTEXT_CAPS` | 0 | 1 | `src/channels/owner-do.ts:5504` | Composer caps. Replaced by the fixed base; paging instead of caps. |
| `WALDO_DAY_STATE` | 0 | 1 | `src/channels/calendar-set.ts:4`, `src/channels/calendar-set.ts:5`, `src/channels/calendar-set.ts:9`, `src/channels/owner-do.ts:5978` +1 | Second half of `realtimeTriage`, and today's calendar in the now frame. Replaced by calendar facts; check the now-frame read (owner-do) with B before removal. |
| `WALDO_LEAN_SCHEDULED` | 0 | 1 | `src/channels/owner-do.ts:5942` | Lean scheduled runs. Replaced by loop runs. |
| `WALDO_RECALL_CHAIN` | 0 | 1 | `src/channels/owner-do.ts:2163` | Recall chain in the composer. Replaced by the fixed base + on-demand reads. |
| `WALDO_SECOND_MESSAGE` | 0 | 1 | `src/channels/second-message.ts:15`, `src/switches.ts:26` | Forced on under ONE_LOOP (`switches.ts:26`). Removed with the old path: always on. |
| `WALDO_TASK_PICKUP` | 0 | 1 | `src/channels/owner-do.ts:4380`, `src/channels/owner-do.ts:5933`, `src/switches.ts:26` | Forced on under ONE_LOOP (`switches.ts:26`). Removed with the old path: always on. |
| `WELCOME_V2` | 0 | 1 | `src/channels/owner-do.ts:7565`, `src/channels/owner-do.ts:7623` | Welcome build v2 and get-to-know. Replaced by onboarding facts and the first report; get_to_know_you stays a machine job until B decides. |
| `WHATS_NEW` | 0 | 1 | `src/channels/owner-do.ts:3974`, `src/channels/owner-do.ts:7214`, `src/channels/owner-do.ts:7229` | What's-new block. Already off under ONE_LOOP. Replaced by `whats_new_since` and the new-events section. |
| `WORKOUT_WAKE` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:326`, `src/channels/owner-do.ts:2202`, `src/channels/owner-do.ts:6597` +1 | Workout-landed wake. Replaced by health_landed facts waking the loop. |

## 2. Capability switches: stay (95; MEMORY_OUTSIDE_NOTES went when outside notes became the default)

Each turns one capability on in either path (a tool, a surface, an app feature, a delivery detail). The one loop does not replace them; they are cleaned up only by their own owners. [inference] Where a capability is used only by an old-path run (for example a push named for the update sweep), it is listed in section 1 instead.

| Switch | Prod | Staging | Readers |
|---|---|---|---|
| `AGENT_MAIL_INBOUND` | 0 | 1 | `src/channels/agent-mail/controls.ts:32`, `src/channels/agent-mail/ingress.ts:12`, `src/channels/agent-mail/ingress.ts:45`, `src/channels/agent-mail/rules.ts:65` +2 |
| `AGENT_MAIL_SEND` | 0 | 1 | `src/channels/agent-mail/send.ts:14`, `src/channels/agent-mail/send.ts:19` |
| `APPROVE_IN_CHAT` | 0 | 1 | `src/channels/owner-do.ts:5424`, `src/channels/owner-do.ts:6001` |
| `APP_AGREEMENTS` | 0 | 1 | `src/identity/open-signup.ts:24`, `src/onboarding/consent-ledger.ts:26`, `src/onboarding/consent-ledger.ts:27` |
| `APP_CHAT_ATTACHMENTS` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:373`, `src/channels/console-chat.ts:18`, `src/channels/console-chat.ts:101` +3 |
| `APP_ID_TOKEN_SIGNIN` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:262` |
| `AUTONOMOUS_BY_DEFAULT` | 0 | 1 | `src/channels/owner-do.ts:5426`, `src/channels/owner-do.ts:6001`, `src/channels/owner-do.ts:7706`, `src/channels/owner-do.ts:7725` |
| `AUTONOMY_OWNER_TURNS` | 0 | 1 | `src/channels/owner-do.ts:5426` |
| `AUTONOMY_OWN_CALENDAR` | 0 | 1 | `src/channels/owner-do.ts:5420`, `src/channels/owner-do.ts:6000` |
| `BLOCK_LIFECYCLE` | 0 | 1 | `src/channels/owner-do.ts:5686`, `src/channels/owner-do.ts:6469`, `src/channels/owner-do.ts:7006` |
| `BROWSER_FORM_SUBMIT` | 0 | 1 | `src/channels/owner-browser-runtime.ts:320`, `src/channels/owner-do.ts:6026` |
| `CALENDAR_COVERAGE` | 0 | 1 | `src/channels/owner-do.ts:1617`, `src/channels/owner-do.ts:5683`, `src/channels/owner-do.ts:5790` |
| `CALENDAR_PLAN` | 0 | 1 | `src/channels/owner-do.ts:6010`, `src/channels/owner-do.ts:7363`, `src/channels/owner-do.ts:7375` |
| `CALENDAR_UNDO_CANCEL` | 0 | 1 | `src/channels/owner-do.ts:5431` |
| `CAPACITY_PLAN` | 0 | 1 | `src/channels/owner-do.ts:5691`, `src/channels/owner-do.ts:6538`, `src/channels/owner-do.ts:7347` |
| `CONSOLE_GOOGLE_SIGNIN` | 0 | 0 | `src/channels/console-signin.ts:37`, `src/channels/console-signin.ts:241` |
| `CONSOLE_HARNESS` | 0 | 1 | `src/channels/owner-do.ts:3339` |
| `DEVICE_CALENDAR` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:377`, `src/channels/owner-do.ts:2227`, `src/channels/owner-do.ts:5695` +2 |
| `DEVICE_PLACE` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:368`, `src/channels/owner-do.ts:6000`, `src/tools/live/weather.ts:79` +1 |
| `DEVICE_WEATHER` | 0 | 1 | `src/tools/live/weather.ts:79`, `src/tools/live/weather.ts:81` |
| `DRIVE_READS` | 0 | 1 | `src/channels/owner-do.ts:6010` |
| `EVENT_PUSH` | 0 | 1 | `src/channels/owner-do.ts:3233` |
| `FREE_WINDOW_OFFERS` | 0 | 1 | `src/channels/owner-do.ts:1617`, `src/channels/owner-do.ts:2364`, `src/channels/owner-do.ts:5423`, `src/channels/owner-do.ts:5683` +1 |
| `HEALTH_ACTIONS` | 0 | 1 | `src/channels/owner-do.ts:1617`, `src/channels/owner-do.ts:5790`, `src/channels/owner-do.ts:6676` |
| `HEALTH_CHARTS` | 0 | 1 | `src/channels/owner-do.ts:2344`, `src/channels/owner-do.ts:5766` |
| `HEALTH_COACHING` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:324`, `src/channels/owner-do.ts:6000`, `src/channels/owner-do.ts:6594` |
| `HEALTH_DAY_LOAD` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:324`, `src/channels/owner-do.ts:6593` |
| `HEALTH_EASE_WORKOUT` | 0 | 1 | `src/channels/owner-do.ts:5431`, `src/channels/owner-do.ts:6680` |
| `HEALTH_FORM_CURVE` | 0 | 0 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:324`, `src/channels/owner-do.ts:6593`, `src/channels/owner-do.ts:7885` |
| `HEALTH_INVENTORY` | 0 | 1 | `src/channels/owner-do.ts:4887` |
| `HEALTH_PARTIAL_CONTEXT` | 0 | 1 | `src/channels/owner-do.ts:4887` |
| `HEALTH_PASSIVE_LOAD` | 0 | apple,health_connect | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:324`, `src/channels/owner-do.ts:6593` |
| `HEALTH_PROVISIONAL_SCORES` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:324`, `src/channels/owner-do.ts:6593` |
| `HEALTH_SCORE_PARTS` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:324`, `src/channels/owner-do.ts:6593` |
| `HEALTH_STRESS_CURVE` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:324`, `src/channels/owner-do.ts:6593` |
| `HEALTH_TRAINING_LOAD` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:324`, `src/channels/owner-do.ts:6593` |
| `HEALTH_USUAL` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:324`, `src/channels/owner-do.ts:6593` |
| `HISTORY_ARCHIVE` | 0 | dry | `src/channels/owner-do.ts:860` |
| `IMESSAGE_CONNECTOR_ENABLED` | 0 | 1 | `src/channels/imessage/bridge-do.ts:46` |
| `IMESSAGE_MEDIA` | 0 | 1 | `src/channels/imessage/console.ts:91`, `src/channels/imessage/owner-runtime.ts:144` |
| `IMESSAGE_STOP` | 0 | 1 | `src/channels/owner-do.ts:1417` |
| `IMESSAGE_VOICE` | 0 | 1 | `src/channels/imessage/console.ts:91`, `src/channels/imessage/owner-runtime.ts:132`, `src/channels/imessage/owner-runtime.ts:133` |
| `LANGFUSE_RETENTION_SWEEP` | 0 | dry | `src/index.ts:261`, `src/observability/langfuse-retention.ts:9`, `src/observability/langfuse-retention.ts:56` |
| `MCP_READ_INTENTS` | 0 | 1 | `src/channels/owner-do.ts:6026` |
| `MEDICATIONS` | 0 | 1 | `src/channels/owner-do.ts:4875` |
| `MEMORY_BODY_PATTERNS` | 0 | 1 | `src/channels/owner-do.ts:6494` |
| `MEMORY_CLAIM_CONTROLS` | 0 | 1 | `src/channels/owner-do.ts:2297` |
| `MEMORY_NIGHTLY_SOURCE_UPDATES` | 0 | 1 | `src/channels/owner-do.ts` (the nightly pass) |
| `MEMORY_OUTCOME_LEARNING` | 0 | 1 | `src/channels/owner-do.ts:6047`, `src/channels/owner-do.ts:6079`, `src/channels/owner-do.ts:6490` |
| `MEMORY_USED_SHOWN` | 0 | 1 | `src/channels/owner-do.ts:2342`, `src/channels/owner-do.ts:5981` |
| `MEMORY_VALIDITY` | 0 | 1 | `src/channels/owner-do.ts:5981`, `src/channels/owner-do.ts:6011` |
| `NEXT_DUE_ALARM` | 0 | 1 | `src/channels/owner-do.ts:2780`, `src/channels/owner-do.ts:2801`, `src/channels/owner-do.ts:3727`, `src/channels/owner-do.ts:3970` |
| `NIGHT_RULE` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:394`, `src/channels/owner-do.ts:2225`, `src/channels/owner-do.ts:5572` |
| `ONBOARDING_LOOKUP` | 0 | 1 | `src/channels/owner-do.ts:7570` |
| `OPEN_SIGNUP` | 0 | 1 | `src/channels/console-signin.ts:37`, `src/identity/open-owner-hold.ts:70`, `src/identity/open-owner-hold.ts:72`, `src/identity/open-signup.ts:23` |
| `OWNER_LOOKUP` | 0 | 1 | `src/onboarding/consent-ledger.ts:26`, `src/onboarding/consent-ledger.ts:27` |
| `OWNER_PROFILE` | 0 | 1 | `src/channels/owner-do.ts:5930` |
| `OWNER_SURFACE_DEFAULT` | 0 | 1 | `src/channels/owner-do.ts:949` |
| `PEOPLE_MAP` | 0 | 1 | `src/channels/owner-do.ts:2297`, `src/channels/owner-do.ts:6011`, `src/channels/owner-do.ts:6484` |
| `PHONE_CONTEXT` | 0 | 0 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:344`, `src/channels/app-api.ts:353` |
| `DEVICE_SIGNALS` | 0 | 1 | `src/channels/app-api.ts` (the device-signal forward) |
| `PHONE_SMS_VERIFY` | 0 | 1 | `src/identity/phone-sms.ts:62` |
| `PROACTIVE_BOTH_DEFAULT` | 0 | 1 | `src/channels/proactive-surface.ts:44` |
| `PROACTIVE_OVER_TELEGRAM` | 0 | 1 | `src/channels/owner-do.ts:954` |
| `REENGAGE_PROACTIVE` | 0 | 1 | `src/channels/owner-do.ts:969`, `src/channels/whatsapp-window.ts:92` |
| `SCREEN_TIME` | 0 | 1 | `src/channels/app-api.ts:56`, `src/channels/app-api.ts:335`, `src/channels/owner-do.ts:6000` |
| `UNDOABLE_INWARD` | 0 | 1 | `src/channels/owner-do.ts:5942`, `src/channels/owner-do.ts:7137`, `src/channels/owner-do.ts:7153`, `src/channels/owner-do.ts:7186` |
| `WALDO_CALL_CEILINGS` | 0 | 1 | `src/channels/owner-do.ts:5505`, `src/conversation/compaction.ts:40`, `src/conversation/compaction.ts:43` |
| `WALDO_COMPACTION` | off | on | `src/conversation/compaction.ts:40`, `src/conversation/compaction.ts:42` |
| `WALDO_COMPACTION_WAKE` | 0 | 1 | `src/channels/owner-do.ts:2709` |
| `WALDO_COST_LEDGER_SYNC` | off | on | `src/channels/console-admin.ts:15`, `src/identity/open-signup.ts:24`, `src/observability/cost-rollup.ts:32` |
| `WALDO_FILE_TOOLS` | 0 | 1 | `src/channels/imessage/owner-runtime.ts:141`, `src/channels/owner-do.ts:4258`, `src/channels/owner-do.ts:5753`, `src/channels/owner-do.ts:6000` +1 |
| `WALDO_FORGET_BARRIER` | off | on | `src/channels/owner-do.ts:5929` |
| `WALDO_IMESSAGE_PROGRESS` | 0 | 0 | `src/channels/owner-do.ts:1507` |
| `WALDO_JOB_OUTCOME_ROWS` | 0 | 1 | `src/conversation/job-outcome.ts:22` |
| `WALDO_LIGHT_CHAT` | 0 | 0 | `src/channels/async-tools.ts:14` |
| `WALDO_ONE_TIMELINE` | 0 | 1 | `src/conversation/one-timeline.ts:7` |
| `WALDO_OWNER_FIRST` | 0 | 1 | `src/channels/owner-first.ts:9` |
| `WALDO_PROMPT_V2` | 0 | 1 | `src/channels/owner-do.ts:5999` |
| `WALDO_STEPPED_WINDOW` | 0 | 1 | `src/conversation/compaction.ts:40`, `src/conversation/compaction.ts:42` |
| `WALDO_STREAM_REPLIES` | off | on | `src/channels/owner-do.ts:6096` |
| `WALDO_STRONG_ROLES` | 0 | 1 | `src/channels/owner-do.ts:5999`, `src/tasks/worker-do.ts:61` |
| `WALDO_TASK_ASK` | 0 | 1 | `src/channels/owner-do.ts:904` |
| `WALDO_TASK_NOTES` | 0 | 1 | `src/channels/owner-do.ts:4377` |
| `WALDO_TASK_STEER` | 0 | 1 | `src/channels/owner-do.ts:6040` |
| `WALDO_THINKING_REPLAY` | 0 | 1 | `src/channels/owner-do.ts:5999`, `src/tasks/worker-do.ts:60` |
| `WALDO_TIMEZONE_ASK` | 0 | 1 | `src/channels/owner-do.ts:4873` |
| `WALDO_TOOL_LOADER` | off | harness | `src/channels/owner-do.ts:5999` |
| `WALDO_TOOL_SEARCH` | off | off | `src/channels/owner-do.ts:5999` |
| `WALDO_WATCHDOG` | 0 | 1 | `src/channels/owner-do.ts:895`, `src/channels/owner-do.ts:3344`, `src/channels/owner-do.ts:4384` |
| `WHATSAPP_DAILY_KNOCK` | 0 | 1 | `src/channels/owner-do.ts:3107`, `src/channels/owner-do.ts:4155`, `src/channels/owner-do.ts:4896` |
| `WHATSAPP_LIST_CARDS` | 0 | 1 | `src/channels/owner-do.ts:4895` |
| `WHATSAPP_REPLY_BUTTONS` | 0 | 1 | `src/channels/owner-do.ts:4895` |
| `WHATSAPP_REPLY_MERGE` | 0 | 1 | `src/channels/owner-do.ts:2888` |
| `WHATSAPP_STOP` | 0 | 1 | `src/channels/owner-do.ts:2932` |
| `WHY_TRAIL` | 0 | 1 | `src/channels/owner-do.ts:5989`, `src/channels/owner-do.ts:7367` |

`DEVICE_SIGNALS` (added 1 December 2026, lane C): the device contract's power, app-open and sleep-plan routes (contracts `app/device-signals.ts`). On in staging when it deploys and off in production until the cohort, by the owner's standing rule. Remove it, leaving the routes on, by 31 January 2027, or when production opens to the cohort if that is sooner.

## 3. Tuning knobs: stay (13; the two spend ceilings went with the one 50 USD stop)

| Switch | Prod | Staging | Readers |
|---|---|---|---|
| `PHONE_SMS_COUNTRIES` | +91 | +91 | `src/identity/phone-sms.ts:58` |
| `PHONE_SMS_DAILY_LIMIT` | 20 | 20 | `src/identity/phone-sms.ts:59` |
| `WALDO_CHAT_CEILING_TOKENS` | 57143 | 57143 | `src/conversation/context-budget.ts:31` |
| `WALDO_HARD_CEILING_TOKENS` | 114286 | 114286 | `src/conversation/context-budget.ts:32` |
| `WALDO_HISTORY_BUDGET_TOKENS` | 31429 | 31429 | `src/conversation/compaction.ts:40`, `src/conversation/context-budget.ts:31` |
| `WALDO_JOB_CEILING_TOKENS` | 35714 | 35714 | `src/conversation/context-budget.ts:31` |
| `WALDO_QUESTS_CHARS` | 3000 | 3000 | `src/conversation/context-budget.ts:33` |
| `WALDO_STANDING_ORDERS_CHARS` | 3000 | 3000 | `src/conversation/context-budget.ts:33` |
| `WALDO_STEPPED_WINDOW_TARGET` | 0.5 | 0.5 | `src/conversation/compaction.ts:40`, `src/conversation/context-budget.ts:32` |
| `WALDO_TOOL_RESULTS_CLEAR_AT_CHARS` | 120000 | 120000 | `src/conversation/context-budget.ts:32` |
| `WALDO_TOOL_RESULTS_KEEP_LATEST` | 3 | 3 | `src/conversation/context-budget.ts:33` |
| `WALDO_WHATS_NEW_CHARS` | 1200 | 1200 | `src/conversation/context-budget.ts:33` |
| `WHATSAPP_QUIET_MS` | 3000 | 3000 | `src/channels/owner-do.ts:633`, `src/channels/owner-do.ts:636`, `src/channels/owner-do.ts:2888` |
| `UNDO_SEND_HOLD_MS` | 0 | 0 | `src/channels/owner-do.ts` (the desk's `holdMs`), `src/channels/send-hold.ts` |

`UNDO_SEND_HOLD_MS` (added 1 December 2026, lane C) is the value and the switch together: how long an approved send waits before it goes, while the owner can still undo it in the app, with the chat Undo button, or by asking Waldo. 0 sends at once, as before. It ships dark, 0 in both, and staging moves to 10000 only once the app build that reads approvals revision 10 ships: an older build has no honest state for a send approved but not yet gone, so it would read every held send as outcome unknown. Decide by 31 January 2027 whether the hold stays, and at what length, then set it as a constant in `send-hold.ts` and remove the switch, or remove the hold.

## 4. Never read: removed now (3)

| Switch | Prod | Staging | Readers |
|---|---|---|---|
| `EVENT_PUSH_PER_DAY` | 3 | 3 | none |
| `PROACTIVE_GAP_MIN` | 60 | 60 | none |
| `PROACTIVE_INTERRUPTS_PER_DAY` | 2 | 2 | none |

Removed from both environments and from `Env` (`channels/telegram-webhook.ts`) in the same change as this file. A wrangler change: it takes effect only on a deploy the owner approves.
