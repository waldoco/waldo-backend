# Switch audit (HEY-282)

Date: 2026-12-01 | SHA: 52d3d2385 (integration head) | Source: `packages/runtime/wrangler.jsonc` (149 vars incl. WALDO_SWITCHES, flattened)

Counts: DELETE-ON 94 | RETIRE 7 | WAITING 6 | FENCE 6 | CONFIG 36 | DEAD 0 | total 149 | STAGING≠PROD 123

Reading rule: staging runs as production (owner ruling 26 Nov); production values are the undeployed mirror and are almost all `0`. DELETE-ON therefore means "on in staging, read in source"; production must catch up when the var is removed. Evidence = first non-declaration read (the `telegram-webhook.ts` env type is skipped). Values over 20 chars truncated.


## DELETE-ON (94)

| name | prod | staging | class | evidence | action |
|---|---|---|---|---|---|
| AGENT_MAIL_INBOUND | `0` | `1` | DELETE-ON | index.ts:92 | make unconditional, remove var |
| AGENT_MAIL_SEND | `0` | `1` | DELETE-ON | index.ts:96 | make unconditional, remove var |
| APPROVE_IN_CHAT | `0` | `1` | DELETE-ON | channels/owner-do.ts:5252 | make unconditional, remove var |
| APP_CHAT_ATTACHMENTS | `0` | `1` | DELETE-ON | channels/console-chat.ts:18 | make unconditional, remove var |
| APP_ID_TOKEN_SIGNIN | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| ARRIVAL_LOOK | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| AUTONOMOUS_BY_DEFAULT | `0` | `1` | DELETE-ON | channels/owner-do.ts:5254 | make unconditional, remove var |
| AUTONOMY_OWNER_TURNS | `0` | `1` | DELETE-ON | channels/owner-do.ts:5254 | make unconditional, remove var |
| AUTONOMY_OWN_CALENDAR | `0` | `1` | DELETE-ON | channels/owner-do.ts:5248 | make unconditional, remove var |
| BROWSER_FORM_SUBMIT | `0` | `1` | DELETE-ON | channels/owner-browser-runtime.ts:320 | make unconditional, remove var |
| CALENDAR_COVERAGE | `0` | `1` | DELETE-ON | channels/owner-do.ts:1580 | make unconditional, remove var |
| CALENDAR_PLAN | `0` | `1` | DELETE-ON | channels/owner-do.ts:5738 | make unconditional, remove var |
| CALENDAR_UNDO_CANCEL | `0` | `1` | DELETE-ON | channels/owner-do.ts:5259 | make unconditional, remove var |
| CONSOLE_HARNESS | `0` | `1` | DELETE-ON | channels/owner-do.ts:3212 | make unconditional, remove var |
| DEVICE_CALENDAR | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| DEVICE_PLACE | `0` | `1` | DELETE-ON | tools/live/weather.ts:79 | make unconditional, remove var |
| DEVICE_SIGNALS | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| DEVICE_WEATHER | `0` | `1` | DELETE-ON | tools/live/weather.ts:79 | make unconditional, remove var |
| DRIVE_READS | `0` | `1` | DELETE-ON | channels/owner-do.ts:5738 | make unconditional, remove var |
| EVENT_PUSH | `0` | `1` | DELETE-ON | channels/owner-do.ts:3108 | make unconditional, remove var |
| FREE_WINDOW_OFFERS | `0` | `1` | DELETE-ON | channels/owner-do.ts:1580 | make unconditional, remove var |
| HEALTH_CHARTS | `0` | `1` | DELETE-ON | channels/owner-do.ts:2307 | make unconditional, remove var |
| HEALTH_COACHING | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| HEALTH_DAY_LOAD | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| HEALTH_EASE_WORKOUT | `0` | `1` | DELETE-ON | channels/owner-do.ts:5259 | make unconditional, remove var |
| HEALTH_FORM_CURVE | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| HEALTH_INVENTORY | `0` | `1` | DELETE-ON | channels/owner-do.ts:4719 | make unconditional, remove var |
| HEALTH_PARTIAL_CONTEXT | `0` | `1` | DELETE-ON | channels/owner-do.ts:4719 | make unconditional, remove var |
| HEALTH_PROVISIONAL_SCORES | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| HEALTH_SCORE_PARTS | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| HEALTH_STRESS_CURVE | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| HEALTH_TRAINING_LOAD | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| HEALTH_USUAL | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| IMESSAGE_CONNECTOR_ENABLED | `0` | `1` | DELETE-ON | index.ts:74 | make unconditional, remove var |
| IMESSAGE_MEDIA | `0` | `1` | DELETE-ON | channels/imessage/bridge-do.ts:38 | make unconditional, remove var |
| IMESSAGE_STOP | `0` | `1` | DELETE-ON | channels/owner-do.ts:1380 | make unconditional, remove var |
| IMESSAGE_VOICE | `0` | `1` | DELETE-ON | channels/imessage/bridge-do.ts:40 | make unconditional, remove var |
| MAIL_SOURCE_FOLLOWUPS | `0` | `1` | DELETE-ON | channels/owner-do.ts:4004 | make unconditional, remove var |
| MCP_READ_INTENTS | `0` | `1` | DELETE-ON | channels/owner-do.ts:5754 | make unconditional, remove var |
| MEMORY_BODY_PATTERNS | `0` | `1` | DELETE-ON | channels/owner-do.ts:6062 | make unconditional, remove var |
| MEMORY_CLAIM_CONTROLS | `0` | `1` | DELETE-ON | channels/owner-do.ts:2260 | make unconditional, remove var |
| MEMORY_NIGHTLY_SOURCE_UPDATES | `0` | `1` | DELETE-ON | channels/owner-do.ts:6088 | make unconditional, remove var |
| MEMORY_OUTCOME_LEARNING | `0` | `1` | DELETE-ON | channels/owner-do.ts:5775 | make unconditional, remove var |
| MEMORY_SEMANTIC_RECALL | `0` | `1` | DELETE-ON | memory/semantic-recall.ts:214 | make unconditional, remove var |
| MEMORY_USED_SHOWN | `0` | `1` | DELETE-ON | channels/owner-do.ts:2305 | make unconditional, remove var |
| MEMORY_VALIDITY | `0` | `1` | DELETE-ON | channels/owner-do.ts:5709 | make unconditional, remove var |
| MODEL_SET_WAKES | `0` | `1` | DELETE-ON | tools/records.ts:192 | make unconditional, remove var |
| NEXT_DUE_ALARM | `0` | `1` | DELETE-ON | channels/owner-do.ts:2742 | make unconditional, remove var |
| ONBOARDING_LOOKUP | `0` | `1` | DELETE-ON | channels/owner-do.ts:6449 | make unconditional, remove var |
| OPEN_SIGNUP | `0` | `1` | DELETE-ON | identity/open-owner-hold.ts:70 | make unconditional, remove var |
| OWNER_PROFILE | `0` | `1` | DELETE-ON | channels/owner-do.ts:5662 | make unconditional, remove var |
| OWNER_SURFACE_DEFAULT | `0` | `1` | DELETE-ON | channels/owner-do.ts:914 | make unconditional, remove var |
| PEOPLE_MAP | `0` | `1` | DELETE-ON | channels/owner-do.ts:2260 | make unconditional, remove var |
| PHONE_SMS_VERIFY | `0` | `1` | DELETE-ON | identity/phone-sms.ts:6 | make unconditional, remove var |
| PLANNING_BRIEF | `0` | `1` | DELETE-ON | channels/owner-do.ts:5504 | make unconditional, remove var |
| PROACTIVE_BOTH_DEFAULT | `0` | `1` | DELETE-ON | channels/proactive-surface.ts:45 | make unconditional, remove var |
| REENGAGE_PROACTIVE | `0` | `1` | DELETE-ON | channels/whatsapp-window.ts:90 | make unconditional, remove var |
| SCREEN_TIME | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| UNDOABLE_INWARD | `0` | `1` | DELETE-ON | channels/owner-do.ts:5674 | make unconditional, remove var |
| WAKE_BRIEF | `0` | `1` | DELETE-ON | channels/app-api.ts:61 | make unconditional, remove var |
| WALDO_ASYNC_TOOLS | `0` | `1` | DELETE-ON | channels/async-tools.ts:7 | make unconditional, remove var |
| WALDO_CALL_CEILINGS | `0` | `1` | DELETE-ON | channels/owner-do.ts:5333 | make unconditional (the ceiling/spend stop it feeds is a fence; the switch is not) |
| WALDO_COMPACTION | `off` | `on` | DELETE-ON | conversation/compaction.ts:40 | make unconditional, remove var |
| WALDO_COMPACTION_WAKE | `0` | `1` | DELETE-ON | channels/owner-do.ts:2671 | make unconditional, remove var |
| WALDO_CONTEXT_CAPS | `0` | `1` | DELETE-ON | channels/owner-do.ts:5332 | make unconditional, remove var |
| WALDO_COST_LEDGER_SYNC | `off` | `on` | DELETE-ON | identity/open-signup.ts:7 | make unconditional (the ceiling/spend stop it feeds is a fence; the switch is not) |
| WALDO_DAY_STATE | `0` | `1` | DELETE-ON | channels/owner-do.ts:6251 | make unconditional, remove var |
| WALDO_FILE_TOOLS | `0` | `1` | DELETE-ON | channels/imessage/bridge-do.ts:41 | make unconditional, remove var |
| WALDO_FORGET_BARRIER | `off` | `on` | DELETE-ON | channels/owner-do.ts:5661 | make unconditional, remove var |
| WALDO_IMESSAGE_PROGRESS | `0` | `1` | DELETE-ON | channels/owner-do.ts:1470 | make unconditional, remove var |
| WALDO_JOB_OUTCOME_ROWS | `0` | `1` | DELETE-ON | conversation/job-outcome.ts:22 | make unconditional, remove var |
| WALDO_ONE_TIMELINE | `0` | `1` | DELETE-ON | conversation/one-timeline.ts:7 | make unconditional, remove var |
| WALDO_OWNER_FIRST | `0` | `1` | DELETE-ON | channels/owner-first.ts:9 | make unconditional, remove var |
| WALDO_RECALL_CHAIN | `0` | `1` | DELETE-ON | channels/owner-do.ts:2124 | make unconditional, remove var |
| WALDO_SECOND_MESSAGE | `0` | `1` | DELETE-ON | channels/second-message.ts:15 | make unconditional, remove var |
| WALDO_STEPPED_WINDOW | `0` | `1` | DELETE-ON | conversation/compaction.ts:40 | make unconditional, remove var |
| WALDO_STREAM_REPLIES | `off` | `on` | DELETE-ON | channels/owner-do.ts:5813 | make unconditional, remove var |
| WALDO_STRONG_ROLES | `0` | `1` | DELETE-ON | tasks/worker-do.ts:61 | make unconditional, remove var |
| WALDO_TASK_ASK | `0` | `1` | DELETE-ON | channels/owner-do.ts:869 | make unconditional, remove var |
| WALDO_TASK_NOTES | `0` | `1` | DELETE-ON | channels/owner-do.ts:4225 | make unconditional, remove var |
| WALDO_TASK_PICKUP | `0` | `1` | DELETE-ON | channels/owner-do.ts:4228 | make unconditional, remove var |
| WALDO_TASK_STEER | `0` | `1` | DELETE-ON | channels/owner-do.ts:5768 | make unconditional, remove var |
| WALDO_THINKING_REPLAY | `0` | `1` | DELETE-ON | tasks/worker-do.ts:60 | make unconditional, remove var |
| WALDO_TIMEZONE_ASK | `0` | `1` | DELETE-ON | channels/owner-do.ts:4705 | make unconditional, remove var |
| WALDO_TOOL_LOADER | `off` | `harness` | DELETE-ON | channels/owner-do.ts:5727 | make unconditional, remove var |
| WALDO_WATCHDOG | `0` | `1` | DELETE-ON | channels/owner-do.ts:859 | make unconditional, remove var |
| WHATSAPP_DAILY_KNOCK | `0` | `1` | DELETE-ON | channels/owner-do.ts:3016 | make unconditional, remove var |
| WHATSAPP_LIST_CARDS | `0` | `1` | DELETE-ON | channels/owner-do.ts:4727 | make unconditional, remove var |
| WHATSAPP_REPLY_BUTTONS | `0` | `1` | DELETE-ON | channels/owner-do.ts:4727 | make unconditional, remove var |
| WHATSAPP_REPLY_MERGE | `0` | `1` | DELETE-ON | channels/owner-do.ts:2797 | make unconditional, remove var |
| WHATSAPP_STOP | `0` | `1` | DELETE-ON | channels/owner-do.ts:2841 | make unconditional, remove var |
| WHATS_NEW | `0` | `1` | DELETE-ON | channels/owner-do.ts:3831 | make unconditional, remove var |
| WHY_TRAIL | `0` | `1` | DELETE-ON | channels/owner-do.ts:5717 | make unconditional, remove var |
| WORKOUT_WAKE | `0` | `1` | DELETE-ON | channels/app-api.ts:340 | make unconditional as a fact event for the one loop (today wakes the retired health trigger, owner-do.ts:6161) |

## RETIRE (7)

| name | prod | staging | class | evidence | action |
|---|---|---|---|---|---|
| HEALTH_ACTIONS | `0` | `1` | RETIRE | channels/owner-do.ts:1580 | health trigger retired (lane B, 30 Nov) - delete with health/trigger.ts |
| HEALTH_SOLO_NOTICE | `0` | `1` | RETIRE | channels/owner-do.ts:6207 | health trigger retired (lane B, 30 Nov) - delete with health/trigger.ts |
| ONE_LOOP | `0` | `1` | RETIRE | delivery-gate/fences.ts:5 | delete the ONE_LOOP=0 paths (104 src refs) and the implies map in switches.ts |
| PROACTIVE_OVER_TELEGRAM | `0` | `1` | RETIRE | channels/owner-do.ts:919 | Telegram retiring (6 Nov) - delete Telegram proactive path |
| WALDO_LEAN_SCHEDULED | `0` | `1` | RETIRE | channels/owner-do.ts:5674 | [inference] lean scheduled runs contradict fixed cached base for every run (29 Nov) - delete lean path |
| WALDO_LIGHT_CHAT | `0` | `0` | RETIRE | channels/async-tools.ts:14 | delete light-step path (one model everywhere, 28 Nov) |
| WALDO_TOOL_SEARCH | `off` | `off` | RETIRE | channels/owner-do.ts:5727 | off everywhere; superseded by tool loader (one catalogue) - delete path |

## WAITING (6)

| name | prod | staging | class | evidence | action |
|---|---|---|---|---|---|
| CONSOLE_GOOGLE_SIGNIN | `0` | `0` | WAITING | channels/console-signin.ts:37 | off both; waits on console Google sign-in client review |
| HISTORY_ARCHIVE | `0` | `dry` | WAITING | channels/owner-do.ts:824 | staging 'dry'; waits on dry-run evidence then 'on' everywhere, then remove var |
| LANGFUSE_RETENTION_SWEEP | `0` | `dry` | WAITING | observability/langfuse-retention.ts:9 | staging 'dry'; waits on dry-run evidence then 'on' everywhere, then remove var |
| MEMORY_FILES | `0` | `0` | WAITING | channels/telegram-webhook.ts:198 (declaration only) | declared only (no runtime reader yet); waits on memory-files wiring, guard date 21 Dec |
| PHONE_CONTEXT | `0` | `0` | WAITING | channels/app-api.ts:61 | off both; waits on app contacts permission + egress review |
| UNDO_SEND_HOLD_MS | `0` | `0` | WAITING | channels/owner-do.ts:5259 | 0 both; waits on send-hold/undo for outbound mail landing |

## FENCE (6)

| name | prod | staging | class | evidence | action |
|---|---|---|---|---|---|
| APP_AGREEMENTS | `0` | `1` | FENCE | identity/open-signup.ts:7 | consent offering (consent-ledger); keep until agreement-first is unconditional, then fold |
| LANGFUSE_CAPTURE_TEXT | `false` | `true` | FENCE | observability/otlp-turns.ts:70 | production text/log lock enforced in code; keep |
| MEDICATIONS | `0` | `1` | FENCE | channels/owner-do.ts:4707 | dosing fence; keep (staging on, prod off - needs explicit ruling) |
| OWNER_LOOKUP | `0` | `1` | FENCE | onboarding/consent-ledger.ts:26 | consent offering (consent-ledger); keep until agreement-first is unconditional, then fold |
| WALDO_EGRESS_ALLOWLIST | `""` | `*` | FENCE | hooks/egress-policy.ts:22-26 | egress fence; keep. Staging `*` is OPEN_PUBLIC: any public host for browse_page/browse_act only; private, loopback and metadata blocks still apply (line 59 concerns blocklist entries). Production empty = fail-closed. |
| WHATSAPP_DEBUG_LOG | `false` | `false` | FENCE | channels/whatsapp-webhook.ts:22 | production text/log lock enforced in code; keep |

## CONFIG (36)

| name | prod | staging | class | evidence | action |
|---|---|---|---|---|---|
| AGENT_MAIL_DOMAIN | `-` | `mail.heywaldo.in` | CONFIG | index.ts:93 | keep as config |
| AGENT_MAIL_ZONE_ID | `-` | `17c6baaf587bad024be5...` | CONFIG | index.ts:94 | keep as config |
| GMAIL_PUSH_PROJECT | `-` | `waldo-dev-492217` | CONFIG | channels/event-ingress.ts:46 | keep as config |
| HEALTH_PASSIVE_LOAD | `0` | `apple,health_connect` | CONFIG | channels/app-api.ts:61 | disguised switch (source list, prod off): make unconditional for all sources or name the wait |
| IMESSAGE_CONNECTOR_POLICY | `-` | `{"signatureMaxAgeMs"...` | CONFIG | index.ts:75 | keep as config |
| IMESSAGE_ONBOARDING_URL | `-` | `https://www.heywaldo...` | CONFIG | channels/imessage/bridge-do.ts:34 | keep as config |
| IMESSAGE_WALDO_ADDRESS | `-` | `woof@heywaldo.in` | CONFIG | channels/chat-channel-links.ts:7 | keep as config |
| PHONE_SMS_COUNTRIES | `+91` | `+91` | CONFIG | identity/phone-sms.ts:9 | keep as config |
| PHONE_SMS_DAILY_LIMIT | `20` | `20` | CONFIG | identity/phone-sms.ts:10 | keep (cost/loop backstop values) |
| PHOTON_PROJECT_ID | `-` | `0e647a94-db69-4259-8...` | CONFIG | channels/imessage/photon.ts:7 | keep as config |
| WAKE_BRIEF_FRESH_MIN | `180` | `180` | CONFIG | channels/app-api.ts:61 | disguised rule: code-fixed freshness window decides when the Brief fires; move to model judgment |
| WAKE_MODEL_LOOK | `plans` | `plans` | CONFIG | channels/owner-do.ts:6295 | disguised switch ('plans' mode): remove the mode, keep one behaviour |
| WALDO_CHAT_CEILING_TOKENS | `57143` | `57143` | CONFIG | conversation/context-budget.ts:31 | keep (cost/loop backstop values) |
| WALDO_ENVIRONMENT | `production` | `staging` | CONFIG | observability/otlp-turns.ts:70 | keep as config |
| WALDO_HARD_CEILING_TOKENS | `114286` | `114286` | CONFIG | conversation/context-budget.ts:32 | keep (cost/loop backstop values) |
| WALDO_HISTORY_BUDGET_TOKENS | `31429` | `31429` | CONFIG | conversation/compaction.ts:40 | keep (cost/loop backstop values) |
| WALDO_JOB_CEILING_TOKENS | `35714` | `35714` | CONFIG | conversation/context-budget.ts:31 | keep (cost/loop backstop values) |
| WALDO_MCP_SERVERS | `[]` | `[{"name":"gmail","ur...` | CONFIG | channels/owner-do.ts:672 | keep as config |
| WALDO_MODEL_PROVIDER | `openai` | `anthropic` | CONFIG | tasks/worker-do.ts:60 | keep as config |
| WALDO_OWNER_DO_NAMESPACE | `-` | `5fe34e5daa754791b45b...` | CONFIG | channels/common-runtime-readiness.ts:25 | keep as config |
| WALDO_OWNER_TELEGRAM_ID | `-` | (set in wrangler.jsonc) | CONFIG | identity/owner-directory.ts:10 | keep as config |
| WALDO_PUBLIC_ORIGIN | `-` | `https://staging.heyw...` | CONFIG | connectors/public-origin.ts:7 | keep as config |
| WALDO_QUESTS_CHARS | `3000` | `3000` | CONFIG | conversation/context-budget.ts:33 | review: char caps on standing context; ruling says page, not cut |
| WALDO_RELEASE | `unreleased` | `unreleased` | CONFIG | index.ts:91 | keep as config |
| WALDO_STANDING_ORDERS_CHARS | `3000` | `3000` | CONFIG | conversation/context-budget.ts:33 | review: char caps on standing context; ruling says page, not cut |
| WALDO_STEPPED_WINDOW_TARGET | `0.5` | `0.5` | CONFIG | conversation/compaction.ts:40 | keep (cost/loop backstop values) |
| WALDO_TOOL_RESULTS_CLEAR_AT_CHARS | `120000` | `120000` | CONFIG | conversation/context-budget.ts:32 | keep (cost/loop backstop values) |
| WALDO_TOOL_RESULTS_KEEP_LATEST | `3` | `3` | CONFIG | conversation/context-budget.ts:33 | keep (cost/loop backstop values) |
| WALDO_WHATS_NEW_CHARS | `1200` | `1200` | CONFIG | conversation/context-budget.ts:33 | review: char caps on standing context; ruling says page, not cut |
| WHATSAPP_ONBOARDING_URL | `-` | `https://www.heywaldo...` | CONFIG | channels/whatsapp-webhook.ts:18 | keep as config |
| WHATSAPP_PROACTIVE_TEMPLATE | `-` | `waldo_proactive_update` | CONFIG | channels/whatsapp-window.ts:84 | keep as config |
| WHATSAPP_PROACTIVE_TEMPLATE_LANGUAGE | `-` | `en` | CONFIG | channels/whatsapp-window.ts:84 | keep as config |
| WHATSAPP_QUIET_MS | `3000` | `3000` | CONFIG | channels/owner-do.ts:598 | keep as config |
| WHATSAPP_REENGAGE_TEMPLATE | `-` | `waldo_update_ready` | CONFIG | channels/whatsapp-window.ts:80 | keep as config |
| WHATSAPP_REENGAGE_TEMPLATE_LANGUAGE | `-` | `en` | CONFIG | channels/whatsapp-window.ts:80 | keep as config |
| WHATSAPP_WALDO_NUMBER | `-` | `919226067544` | CONFIG | channels/whatsapp-webhook.ts:20 | keep as config |

## DEAD (0)

None: every var has at least one non-test reader in `packages/runtime/src`. MEMORY_FILES is declared but only commented on (listed under WAITING).


## STAGING≠PROD (123)

On (or set) in staging, off/undeclared in production:

AGENT_MAIL_DOMAIN, AGENT_MAIL_INBOUND, AGENT_MAIL_SEND, AGENT_MAIL_ZONE_ID, APPROVE_IN_CHAT, APP_AGREEMENTS, APP_CHAT_ATTACHMENTS, APP_ID_TOKEN_SIGNIN, ARRIVAL_LOOK, AUTONOMOUS_BY_DEFAULT, AUTONOMY_OWNER_TURNS, AUTONOMY_OWN_CALENDAR, BROWSER_FORM_SUBMIT, CALENDAR_COVERAGE, CALENDAR_PLAN, CALENDAR_UNDO_CANCEL, CONSOLE_HARNESS, DEVICE_CALENDAR, DEVICE_PLACE, DEVICE_SIGNALS, DEVICE_WEATHER, DRIVE_READS, EVENT_PUSH, FREE_WINDOW_OFFERS, GMAIL_PUSH_PROJECT, HEALTH_ACTIONS, HEALTH_CHARTS, HEALTH_COACHING, HEALTH_DAY_LOAD, HEALTH_EASE_WORKOUT, HEALTH_FORM_CURVE, HEALTH_INVENTORY, HEALTH_PARTIAL_CONTEXT, HEALTH_PASSIVE_LOAD, HEALTH_PROVISIONAL_SCORES, HEALTH_SCORE_PARTS, HEALTH_SOLO_NOTICE, HEALTH_STRESS_CURVE, HEALTH_TRAINING_LOAD, HEALTH_USUAL, HISTORY_ARCHIVE, IMESSAGE_CONNECTOR_ENABLED, IMESSAGE_CONNECTOR_POLICY, IMESSAGE_MEDIA, IMESSAGE_ONBOARDING_URL, IMESSAGE_STOP, IMESSAGE_VOICE, IMESSAGE_WALDO_ADDRESS, LANGFUSE_CAPTURE_TEXT, LANGFUSE_RETENTION_SWEEP, MAIL_SOURCE_FOLLOWUPS, MCP_READ_INTENTS, MEDICATIONS, MEMORY_BODY_PATTERNS, MEMORY_CLAIM_CONTROLS, MEMORY_NIGHTLY_SOURCE_UPDATES, MEMORY_OUTCOME_LEARNING, MEMORY_SEMANTIC_RECALL, MEMORY_USED_SHOWN, MEMORY_VALIDITY, MODEL_SET_WAKES, NEXT_DUE_ALARM, ONBOARDING_LOOKUP, ONE_LOOP, OPEN_SIGNUP, OWNER_LOOKUP, OWNER_PROFILE, OWNER_SURFACE_DEFAULT, PEOPLE_MAP, PHONE_SMS_VERIFY, PHOTON_PROJECT_ID, PLANNING_BRIEF, PROACTIVE_BOTH_DEFAULT, PROACTIVE_OVER_TELEGRAM, REENGAGE_PROACTIVE, SCREEN_TIME, UNDOABLE_INWARD, WAKE_BRIEF, WALDO_ASYNC_TOOLS, WALDO_CALL_CEILINGS, WALDO_COMPACTION, WALDO_COMPACTION_WAKE, WALDO_CONTEXT_CAPS, WALDO_COST_LEDGER_SYNC, WALDO_DAY_STATE, WALDO_EGRESS_ALLOWLIST, WALDO_FILE_TOOLS, WALDO_FORGET_BARRIER, WALDO_IMESSAGE_PROGRESS, WALDO_JOB_OUTCOME_ROWS, WALDO_LEAN_SCHEDULED, WALDO_ONE_TIMELINE, WALDO_OWNER_DO_NAMESPACE, WALDO_OWNER_FIRST, WALDO_OWNER_TELEGRAM_ID, WALDO_PUBLIC_ORIGIN, WALDO_RECALL_CHAIN, WALDO_SECOND_MESSAGE, WALDO_STEPPED_WINDOW, WALDO_STREAM_REPLIES, WALDO_STRONG_ROLES, WALDO_TASK_ASK, WALDO_TASK_NOTES, WALDO_TASK_PICKUP, WALDO_TASK_STEER, WALDO_THINKING_REPLAY, WALDO_TIMEZONE_ASK, WALDO_TOOL_LOADER, WALDO_WATCHDOG, WHATSAPP_DAILY_KNOCK, WHATSAPP_LIST_CARDS, WHATSAPP_ONBOARDING_URL, WHATSAPP_PROACTIVE_TEMPLATE, WHATSAPP_PROACTIVE_TEMPLATE_LANGUAGE, WHATSAPP_REENGAGE_TEMPLATE, WHATSAPP_REENGAGE_TEMPLATE_LANGUAGE, WHATSAPP_REPLY_BUTTONS, WHATSAPP_REPLY_MERGE, WHATSAPP_STOP, WHATSAPP_WALDO_NUMBER, WHATS_NEW, WHY_TRAIL, WORKOUT_WAKE

Notable: MEDICATIONS (fence on in staging only), LANGFUSE_CAPTURE_TEXT (intended: staging-only by ruling 10 Oct), WALDO_MODEL_PROVIDER (prod `openai`, staging `anthropic`), WALDO_MCP_SERVERS (prod `[]`).

## Owner-facing settings

| setting | class | evidence | action |
|---|---|---|---|
| schedule `daily_brief` | WHEN-WHERE-SPEAKS | packages/contracts/src/tools/schemas/loops.ts:30; channels/schedule-preferences.ts:109 | keep, but gate the send, not the run (gateScheduleExecutors holds the executor) |
| schedule `followups` (= proactivity.followups) | GATES-THINKING | channels/proactive-gate.ts:16; channels/schedule-preferences.ts:37 | remove as a run gate: `proactiveEnabled` stops the follow-up run; keep only as "don't message me about it" |
| schedule `nightly` (memory consolidation) | GATES-THINKING | channels/schedule-preferences.ts:21,91 | remove: turning it off stops Waldo maintaining its memory |
| schedule `health_proposals` | GATES-THINKING | channels/schedule-preferences.ts:24,78,91 | remove with the retired health trigger |
| schedule `event_briefs`, `heartbeat` | GATES-THINKING (retired, no effect) | channels/schedule-preferences.ts:62 | delete from SCHEDULE_KINDS (contract change in packages/contracts) |
| health trigger mode `auto/live/shadow` | GATES-THINKING | health/trigger.ts:46,542 | remove with the health trigger |
| proactivity `quiet_start`/`quiet_end` | WHEN-WHERE-SPEAKS | channels/loops.ts:13,147; channels/proactive-gate.ts:25 | keep |
| proactivity `volume` | GATES-THINKING (ignored under ONE_LOOP) | channels/proactive-gate.ts:24 | delete with ONE_LOOP=0 path (removed 28 Nov) |
| proactivity `interruptions_per_day` | WHEN-WHERE-SPEAKS (a daily cap) | channels/loops.ts:13,128 | [inference] stored only; no reader found. Delete (no daily caps, 29 Nov) or wire as the owner's own limit |
| proactivity `feature_news` | WHEN-WHERE-SPEAKS | channels/loops.ts:13,127 | keep |
| proactive surface (where Waldo writes) | WHEN-WHERE-SPEAKS | channels/proactive-surface.ts:46 | keep |
| health model use (per source, one tap) | CONSENT-FENCE | ingress/health-consent.ts:12-16 | keep |
| app consents `terms`, `privacy_notice`, `owner_lookup`, age 18+ | CONSENT-FENCE | onboarding/consent-ledger.ts:9-14,26 | keep |
| chat stop (WhatsApp/iMessage STOP) | CONSENT-FENCE | channels/owner-do.ts:2836, 1374 | keep (the env switches go, the opt-out stays) |

## Not verified

- Whether production is deployed at all; production values read from wrangler.jsonc only, no live `wrangler` read.
- Live staging values (dashboard overrides, secrets) — only wrangler.jsonc as flattened in switches.tsv.
- Evidence column is the first non-declaration grep hit per name; branch logic was opened for ONE_LOOP, WALDO_LIGHT_CHAT, WALDO_TOOL_SEARCH, MEMORY_FILES, WALDO_EGRESS_ALLOWLIST, WORKOUT_WAKE, proactive-gate and schedule-preferences only. Other DELETE-ON entries are classified by value + reader presence, not by reading each branch.
- WAITING targets for PHONE_CONTEXT, UNDO_SEND_HOLD_MS, CONSOLE_GOOGLE_SIGNIN are from rulings memory, not an owning issue read here.
- WALDO_LEAN_SCHEDULED as RETIRE is an inference from the 29 Nov fixed-base ruling.
- App-side settings screens (waldo-app) and Supabase function settings not audited; scripts/ and supabase/functions grepped for names only.
- No tests or `pnpm verify` run (docs-only, read-only task).
