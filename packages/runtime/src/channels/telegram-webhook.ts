import type { EmbeddingRunner } from '../memory/semantic-recall';
import { ownerDirectory, type OwnerDirectory } from '../identity/owner-directory';
import type { PhoneSmsEnv } from '../identity/phone-sms';
import {parseCodedSetup} from './telegram-link-command';
import { OWNER_TRACE_HEADER } from '../observability/owner-trace-identity';
import {linkCodeHash} from '../identity/owner-directory';
import { publicOrigin, type PublicOriginEnv } from '../connectors/public-origin';

export type TelegramWebhookEnv = PublicOriginEnv & Readonly<{
  OWNER_DO?: DurableObjectNamespace;
  // Held off until connected common-task execution and recovery acceptance.
  COMMON_BROWSER_REGISTRATION?: string;
  COMMON_OWNER_TASKS?: string;
  DEVICE_BRIDGE_DO?: DurableObjectNamespace<import('../devices/device-bridge-do').DeviceBridgeDO>;
  TASK_WORKER_DO?: DurableObjectNamespace<import('../tasks/worker-do').TaskWorkerDO>;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  // Signs connector OAuth state (Google, MCP). Without it connector sign-in is off; it never falls back to another secret.
  WALDO_OAUTH_STATE_SECRET?: string;
  WALDO_OWNER_TELEGRAM_ID?: string;
  WALDO_OWNER_TIMEZONE?: string;
  LANGFUSE_PUBLIC_KEY?: string;
  LANGFUSE_SECRET_KEY?: string;
  LANGFUSE_BASE_URL?: string;
  LANGFUSE_CAPTURE_TEXT?: string;
  // 'on' sends per-day spend to waldo.cost_ledger_daily after each turn; anything else keeps it off.
  WALDO_COST_LEDGER_SYNC?: string;
  // An invited owner's monthly spend ceiling in USD (llm/cost-ledger.ts ownerCeilingUsd); unset or invalid reads as 25.
  OWNER_SPEND_CEILING_USD?: string;
  // 'on' turns conversation compaction on for the app chat; anything else keeps the plain window.
  WALDO_COMPACTION?: string;
  // '1' cuts chat history in steps and holds the start between cuts, so the provider's cache keeps the leading history.
  WALDO_STEPPED_WINDOW?: string;
  // '1' caps standing orders and quests in the prompt and clears a turn's tool results down to the latest few past a size.
  WALDO_CONTEXT_CAPS?: string;
  // '1' runs the compaction a drain makes due in a later alarm pass of its own, never in the pass that ran the owner's turns.
  WALDO_COMPACTION_WAKE?: string;
  // '1' holds every chat's history to the conversation layer of the call budget and measures each call against its class's ceiling.
  WALDO_CALL_CEILINGS?: string;
  // The context budget's sizes (conversation/context-budget.ts); each defaults to its value there.
  WALDO_HISTORY_BUDGET_TOKENS?: string;
  WALDO_CHAT_CEILING_TOKENS?: string;
  WALDO_JOB_CEILING_TOKENS?: string;
  WALDO_HARD_CEILING_TOKENS?: string;
  WALDO_STEPPED_WINDOW_TARGET?: string;
  WALDO_TOOL_RESULTS_CLEAR_AT_CHARS?: string;
  WALDO_TOOL_RESULTS_KEEP_LATEST?: string;
  WALDO_STANDING_ORDERS_CHARS?: string;
  WALDO_WHATS_NEW_CHARS?: string;
  WALDO_QUESTS_CHARS?: string;
  WALDO_TIMEZONE_ASK?: string;
  WALDO_ENVIRONMENT?: string;
  WALDO_OWNER_DO_NAMESPACE?: string;
  WALDO_RELEASE?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  // The provider that runs the owner path: 'openai' or 'anthropic' (the default). The other provider is every route's
  // fallback when its key is deployed; a chosen provider without a deployed key yields to the one that has it.
  WALDO_MODEL_PROVIDER?: string;
  // 'on' loads the brain's core tools up front and the rest through the provider's tool search, with strict OpenAI
  // schemas; anything else (the default, and every environment until a staging smoke passes) sends every tool up front.
  WALDO_TOOL_SEARCH?: string;
  WALDO_TOOL_LOADER?: string;
  // 'on' shows owner replies while they are written (Telegram drafts, the app's receipt draft). Off when unset.
  WALDO_STREAM_REPLIES?: string;
  // "1" scores from the owner's first day against the shared baseline and writes the provisional versions; anything else keeps
  // the earlier engine. Apply the derived-row migration that admits the new keys before turning it on.
  HEALTH_PROVISIONAL_SCORES?: string;
  // "1" lets the health trigger, on a day with nothing coming, send one short note as an update card when the model judges
  // it worth it; anything else keeps such a day silent.
  HEALTH_SOLO_NOTICE?: string;
  // "1" gives the model a partial health block, in words, for a day whose body data made no Recovery score, and fills the
  // block's missing lists from the stored row; anything else leaves such a day with no health block.
  HEALTH_PARTIAL_CONTEXT?: string;
  // "1", with HEALTH_PARTIAL_CONTEXT, adds to the health block which kinds of body data exist, in words, and gives an owner with
  // readings but no score row a block of that alone; anything else leaves the block as the stored row makes it.
  HEALTH_INVENTORY?: string;
  HEALTH_TRAINING_LOAD?: string;
  // '1' has the health producer write today's Form curve, measured and then projected, on today's derived row, for the app's
  // calendar day; anything else writes none.
  HEALTH_FORM_CURVE?: string;
  // '1' has the health decision reason from the reviewed health protocols (skills/health-protocols), read through the
  // owner's next day, in the chat role. Anything else keeps the decision as it was.
  HEALTH_ACTIONS?: string;
  // "1" writes the parts of each score (HEALTH_SCORE_PARTS) and the owner's usual band for each reading (HEALTH_USUAL) on the
  // derived row, and shows them to a build that names health revision 13; anything else writes and shows neither. Apply migration
  // 20261116100000, which admits the two new columns, before turning either on. Both need HEALTH_PROVISIONAL_SCORES "1".
  HEALTH_SCORE_PARTS?: string;
  HEALTH_USUAL?: string;
  // "1" writes the day's load (HEALTH_DAY_LOAD) or today's hourly stress curve (HEALTH_STRESS_CURVE) on the derived row, and shows
  // it to a build that names health revision 14; anything else writes and shows none. Apply migrations 20261116110000 (day load)
  // and 20261116110100 (the stress curve), which admit the new columns, before turning each on.
  HEALTH_DAY_LOAD?: string;
  // "0", or a comma list of upload sources (apple, health_connect, samsung) whose days the day's load counts every observed minute
  // for, from the hourly heart-rate bins, beside HEALTH_DAY_LOAD, and shows to a build that names health revision 15. Apply
  // migration 20261116110200 first.
  HEALTH_PASSIVE_LOAD?: string;
  HEALTH_STRESS_CURVE?: string;
  HEALTH_COACHING?: string;
  // "1" lets a health proposal, and a chat card, swap an event for another in its slot (a hard workout for an easy one) by
  // renaming it; the connector-proxy function must be deployed with the rename first.
  HEALTH_EASE_WORKOUT?: string;
  // "1" makes an approved calendar cancel undoable for 10 minutes, by restoring the event on the version the cancel left;
  // the connector-proxy function must be deployed with restoreEvent first.
  CALENDAR_UNDO_CANCEL?: string;
  // "1" lets a proposing tool take the steps behind its card ("Why this changed"), kept beside the card and the day card that
  // raised it and shown to an app reading approvals=8 or controls=14. Off unless "1".
  WHY_TRAIL?: string;
  // "1" makes the morning Brief a planning turn: it may put up to three changes on approval cards and offer answers to tap for
  // one question. The other cards, and the Brief with it off, are unchanged. Off unless "1".
  PLANNING_BRIEF?: string;
  // "1" sends what has no surface of its own (the console, Google consent, an event notice, the owner's runs) to the surface
  // the owner has: Telegram only while they are linked there on a deploy that runs it, else the app, WhatsApp or iMessage.
  // Off: Telegram, as before.
  OWNER_SURFACE_DEFAULT?: string;
  // "1" lets the app attach one voice note, photo or file to a chat message (APP_CHAT_UPLOAD_PATH). Off, the upload route is
  // not there and a send that names an attachment is refused.
  APP_CHAT_ATTACHMENTS?: string;
  // "1" serves the commands Telegram took in the console (DASHBOARD_HARNESS_PATH), so none needs Telegram: the owner's
  // diagnostics (/trace /e2e /usage /heldrows /ledger), and for admins /langfuse and /fire. Off, the route is not there.
  CONSOLE_HARNESS?: string;
  // "1" lets a typed /stop on WhatsApp stop the running turn at once and the owner's background work, as on Telegram. Off, it
  // waits its turn as any message does.
  WHATSAPP_STOP?: string;
  // "1" lets a typed /stop on iMessage stop the running turn, the messages waiting ahead of it and the owner's background work.
  // Off, it runs as any message does.
  IMESSAGE_STOP?: string;
  // "1" lets a night that just ended, from an app upload or a WHOOP sync, give a Brief still to come one model turn: send it now,
  // earlier, or keep it, never later. WAKE_BRIEF_FRESH_MIN (default 180) is how fresh the night's end must be;
  // WAKE_BRIEF_TURNS_PER_DAY (default 3) caps the turns. Off unless "1".
  WAKE_BRIEF?: string;
  WAKE_BRIEF_FRESH_MIN?: string;
  WAKE_BRIEF_TURNS_PER_DAY?: string;
  // WORKOUT_WAKE: an upload with a workout that just ended wakes the health trigger once that day, which may propose one change
  // to the rest of the day around recovery, or none. Off unless "1"; the owner's health proposals preference still governs it.
  WORKOUT_WAKE?: string;
  // "1" has the morning Brief end with the rest of the day laid out in time blocks after its paragraph. Off unless "1".
  BRIEF_DAY_PLAN?: string;
  // "1" offers propose_calendar_plan to owner turns and the planning Brief: a day plan's new blocks on one card, added in one
  // tap (approvals revision 9). Off unless "1"; a card already raised stays decidable with it off.
  CALENDAR_PLAN?: string;
  // "1" keeps a nightly capacity note in memory (how much real work the owner sustains, and when they think best) and has the
  // Brief and the Close plan deep work and a weekly reset from it. Off unless "1".
  CAPACITY_PLAN?: string;
  // "1" has the Close name tomorrow's best hours for focus and put what would protect them on approval cards. Off unless "1".
  TOMORROW_TODAY?: string;
  // "1" has the planning Brief, with CAPACITY_PLAN on, move what can give on an overloaded day to a lighter day this week, on its one card. Off unless "1".
  CAPACITY_BUDGET?: string;
  // "1" gives owner turns the behavior prompt's version 2: writing guidance per medium (chat, mail, documents) and how to
  // stay ahead of the owner's day. Off unless "1".
  WALDO_PROMPT_V2?: string;
  // "1": the progress watchdog checks running background jobs in the owner's alarm pass and its console read reports enabled.
  WALDO_WATCHDOG?: string;
  AUTONOMY_OWN_CALENDAR?: string;
  // "1" lets an owner alarm that finds no kept wake due run nothing, with no directory call, and re-arm for the earliest one.
  // Off unless "1".
  NEXT_DUE_ALARM?: string;
  // "1" lets the owner approve a card shown in full in the conversation by telling Waldo to go ahead (approve_shown). Off
  // unless "1".
  APPROVE_IN_CHAT?: string;
  // "1" runs a send, calendar change or Google task change the owner asked for in their own message with no card, reporting
  // it with an undo where one exists; the cards that remain are approved on the surface showing them. Off unless "1".
  AUTONOMOUS_BY_DEFAULT?: string;
  // "1" widens AUTONOMOUS_BY_DEFAULT for an owner whose "Just do it" choice is on: a turn the owner started with their own message
  // acts with no card even after it read outside text, an MCP call, a standing grant and an undoable calendar cancel included;
  // a party reached only through outside text, a payment, a password, a browser submit and permanent deletion keep their cards.
  // Off unless "1"; it does nothing where AUTONOMOUS_BY_DEFAULT is not "1".
  AUTONOMY_OWNER_TURNS?: string;
  // "1" offers track/log/list/stop_medication on owner turns and words medicine reminders in the harness from a health-plane
  // read. Off unless "1".
  MEDICATIONS?: string;
  // "1" serves /app/v1/screen-time and offers get_screen_time, which reads the daily summaries the owner's phone sent. Off unless "1".
  SCREEN_TIME?: string;
  // '1': app owner turns are offered show_health_chart, and app chat reads at chat=11 draw health charts from a live read.
  HEALTH_CHARTS?: string;
  // '1': memory keeps people (who claims are about, rings, dates that come round); read_memory reads them and forget_memory
  // forgets one person. Off unless '1'.
  PEOPLE_MAP?: string;
  // "1" serves /app/v1/device-context (the owner's place consent and the latest coarse place per phone) and offers
  // get_device_context, which reads each phone's zone and city. Off unless "1".
  DEVICE_PLACE?: string;
  // "1" serves /app/v1/device/calendar (the owner's phone-calendar consent and each phone's latest snapshot), hands the
  // changes between snapshots to the update judge, and offers query_phone_calendar. Off unless "1".
  DEVICE_CALENDAR?: string;
  // "1" gives the Brief, the update triage and the intervention look the coverage facts (connected calendars and when each was
  // read, whether the phone calendar is shared, events per weekday over two weeks) and the judgment of whether that is the
  // owner's whole day. Off unless "1".
  CALENDAR_COVERAGE?: string;
  // "1" lets the update triage and the intervention look offer the one thing that deserves a free window, on a calendar card
  // (a line answered Do it / Not now / Keep it free when the window opens soon), and with CAPACITY_PLAN and shared health one
  // grade A or B health move a day. Off unless "1".
  FREE_WINDOW_OFFERS?: string;
  // "1" lists Waldo's blocks (from the approval ledger; each carries Waldo's private waldoBlock key on Google) for the update triage, the intervention look and the Brief with how
  // to look after them (offer to move one a meeting lands on, offer to cancel one no longer needed, leave one the owner
  // changed alone), lets the Close sometimes ask how a block went, and feeds the blocks' and offers' outcomes to the nightly
  // capacity note. Off unless "1".
  BLOCK_LIFECYCLE?: string;
  // "1" with DEVICE_PLACE "1": a place upload that says the phone just arrived home or at the gym (places the owner named on the
  // phone) brings Waldo's next look forward, as a move to another city does. Off unless "1".
  ARRIVAL_LOOK?: string;
  // "1": night (the phone's sleep focus, POST /app/v1/device/focus, else the owner's usual sleep from the health plane) takes the
  // place of the owner's day for unasked messages: at night only what the model judged urgent goes. Off unless "1".
  NIGHT_RULE?: string;
  // ONE_LOOP: the one agent loop (tasks/one-loop.ts) runs the owner's timed runs; absent or anything but "1", the old paths run.
  ONE_LOOP?: string;
  // "1" with DEVICE_PLACE "1" and the four WeatherKit secrets set offers get_weather: today's and tomorrow's weather where the
  // owner's phones last were, from WeatherKit asked with the cell's centre only. Off unless "1".
  DEVICE_WEATHER?: string;
  WEATHERKIT_TEAM_ID?: string;
  WEATHERKIT_SERVICE_ID?: string;
  WEATHERKIT_KEY_ID?: string;
  WEATHERKIT_PRIVATE_KEY?: string;
  // "1" lets browse_act send a form from the owner's Cloudflare browser after the owner approves its card, one POST per card.
  // Off unless "1".
  BROWSER_FORM_SUBMIT?: string;
  // "1" moves history past the hot tables' caps into history_archive instead of deleting it; "dry" moves and deletes nothing
  // and logs per-source counts; anything else keeps the deletes.
  HISTORY_ARCHIVE?: string;
  WALDO_RECALL_CHAIN?: string;
  // '1': every owner upload is kept in the workspace, and extract_archive is offered.
  WALDO_FILE_TOOLS?: string;
  // 'on' cuts only the forgotten words and items from the model's view while a forget finishes; anything else keeps the
  // earlier rule, which withholds a whole read that mentions the topic.
  WALDO_FORGET_BARRIER?: string;
  SMALLEST_AI_API_KEY?: string;
  BRAVE_SEARCH_API_KEY?: string;
  // A5 artifact bodies; absent in tests/local, bound in wrangler (r2_buckets).
  ARTIFACTS?: R2Bucket;
  RESPONSIBILITY_RATE_LIMITER?: RateLimit;
  BROWSERBASE_API_KEY?: string;
  // Type-only optional capability. No deployment binding is added here.
  BROWSER?: import('@cloudflare/playwright').BrowserWorker;
  BROWSERBASE_PROJECT_ID?: string;
  ELEVENLABS_API_KEY?: string;
  // Expo's access token for app push. Missing means push is not configured.
  EXPO_ACCESS_TOKEN?: string;
  WALDO_STT_PROVIDER?: string;
  WALDO_TOOL_OFFLOAD?: string;
  // The domain of each owner's Waldo address (<handle>@AGENT_MAIL_DOMAIN); agent mail is off without it.
  AGENT_MAIL_DOMAIN?: string;
  // '0' turns off progress notes on long iMessage turns.
  WALDO_IMESSAGE_PROGRESS?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  WHOOP_CLIENT_ID?: string;
  WHOOP_CLIENT_SECRET?: string;
  WHOOP_REDIRECT_URI?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  WHATSAPP_APP_SECRET?: string;
  WHATSAPP_ACCESS_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  // Waldo's WhatsApp number as E.164 digits without the plus, for the one-tap wa.me link; unset or malformed links by code alone.
  WHATSAPP_WALDO_NUMBER?: string;
  // Milliseconds of owner quiet before a WhatsApp text turn starts, so a thought typed across messages is one turn. Unset: 3000.
  WHATSAPP_QUIET_MS?: string;
  // '1' joins WhatsApp texts the owner sends close together into one turn and drops a reply newer text overtook; unset or anything else keeps one turn per message.
  WHATSAPP_REPLY_MERGE?: string;
  // "1": a task worker's step that needs the owner raises its card at once and the job waits, then resumes with the answer (tasks/brain.ts).
  WALDO_TASK_ASK?: string;
  WALDO_TASK_STEER?: string;
  WALDO_TASK_PICKUP?: string;
  // "1": a machine job that stops tells the owner, and a task parked for a crash or an outage runs once more first (tasks/lane.ts).
  WALDO_TASK_NOTES?: string;
  // "1": an owner message waiting to run takes the chain before the alarm pass starts its next machine turn (owner-first.ts).
  WALDO_OWNER_FIRST?: string;
  // "1": a running owner turn sees the owner's newer messages on its chat and answers each with owner_message_heard (second-message.ts).
  WALDO_SECOND_MESSAGE?: string;
  // "1": the owner's own turn holds no long tool; long work goes to start_task, and workers' browser steps leave the owner's chain (async-tools.ts).
  WALDO_ASYNC_TOOLS?: string;
  // "1": a background job's request row keeps only a key, never the job's prompt (conversation/job-outcome.ts).
  WALDO_JOB_OUTCOME_ROWS?: string;
  // "1": a Waldo-first scheduled run (day card, check-back, update sweep, intervention) reads a lean view: its own event, the
  // composed context and the last few rows of the owner's exchange instead of the chat replay, under one tool menu and a
  // 1-hour cached head shared by every scheduled job kind (channels/owner-turn.ts).
  WALDO_LEAN_SCHEDULED?: string;
  // "1": a run Waldo starts (a day card, a check-back, a sweep, an intervention) may leave itself a bounded follow-up with a
  // note to its future self, which wakes a later check-back and grants nothing (channels/loops.ts).
  MODEL_SET_WAKES?: string;
  UNDOABLE_INWARD?: string;
  // "1": the owner's WhatsApp turns read and write the owner's own chain, the one their app chat uses (conversation/one-timeline.ts).
  WALDO_ONE_TIMELINE?: string;
  // "1": the owner's own reply takes a light step that answers quick chat or hands the turn to the strong role, and every task
  // worker runs on the chat model (async-tools.ts).
  WALDO_LIGHT_CHAT?: string;
  // "1": Claude's thinking is replayed through a turn's tool loop, and the loop keeps one tool list to its close (llm/anthropic.ts).
  WALDO_THINKING_REPLAY?: string;
  // "1": the runs that decide something or write the owner's memory, and the reader worker, run on the chat model; planning
  // runs ask for PLANNING_EFFORT (owner-turn.ts).
  WALDO_STRONG_ROLES?: string;
  // The light chat roles' models (roster ids) and the light step's output cap; unset, each is its default (async-tools.ts lightChatRoles).
  WALDO_LIGHT_ROLE_MODEL?: string;
  WALDO_STRONG_ROLE_MODEL?: string;
  WALDO_STRONG_ROLE_FALLBACK_MODEL?: string;
  WALDO_LIGHT_ROLE_MAX_TOKENS?: string;
  // "1": a WhatsApp message admitted while other work holds the owner's chain gets one line saying it is next (owner-first.ts).
  // The approved re-engagement template (WhatsApp Manager) sent when the 24-hour window is closed; unset holds without knocking.
  WHATSAPP_REENGAGE_TEMPLATE?: string;
  WHATSAPP_REENGAGE_TEMPLATE_LANGUAGE?: string;
  // '1': a card whose buttons fit WhatsApp's three reply buttons goes out as an interactive message; any other card stays text.
  WHATSAPP_REPLY_BUTTONS?: string;
  /** "1": an approval card WhatsApp's reply buttons cannot hold goes out as one interactive list instead of typed codes. */
  WHATSAPP_LIST_CARDS?: string;
  // The approved template for a message the owner did not ask for (a day card, an update); unset, such a message waits without a knock.
  WHATSAPP_PROACTIVE_TEMPLATE?: string;
  WHATSAPP_PROACTIVE_TEMPLATE_LANGUAGE?: string;
  WALDO_MCP_SERVERS?: string;
  // The Google Cloud project holding Waldo's Gmail push topic in this environment; unset keeps Gmail push off.
  GMAIL_PUSH_PROJECT?: string;
  MCP_READ_INTENTS?: string;
  DRIVE_READS?: string;
  // "1" with Workers AI bound adds the meaning leg to memory recall; anything else keeps recall to words.
  MEMORY_SEMANTIC_RECALL?: string;
  // "1" shows the model the memory it chose (pins, what is new since the nightly review, recall stubs) instead of the newest facts.
  MEMORY_SELECTION?: string;
  AI?: EmbeddingRunner;
  // "1" offers the in-app terms and privacy notice; anything else holds them back, until the owner approves their copy.
  APP_AGREEMENTS?: string;
  // "1" offers the owner look-up; anything else keeps it off, until the privacy notice that discloses it is published.
  OWNER_LOOKUP?: string;
  // "1" starts the owner look-up as a background job once the owner's yes and their name are both in (onboarding/lookup.ts);
  // anything else leaves the look-up to the owner's own turns. It also needs OWNER_LOOKUP.
  ONBOARDING_LOOKUP?: string;
  // "1" runs the second welcome build: sources in order over the constellation so far, look-up findings as Waldo's read, and
  // late sources read once; anything else keeps the first build.
  WELCOME_V2?: string;
  // "1" gives every owner turn the owner profile view (memory/owner-profile.ts) in place of the pinned blocks; anything else keeps them.
  OWNER_PROFILE?: string;
  MEMORY_NIGHTLY_SOURCE_UPDATES?: string;
  // "1" with MEMORY_NIGHTLY_SOURCE_UPDATES also "1": mail and calendar changes reach memory the same day (memory/consolidator.ts).
  MEMORY_DAYTIME_CONSOLIDATOR?: string;
  // "1": the nightly pass reads what Waldo did on its own initiative and what became of it, and every turn reads what it learned (memory/outcomes.ts).
  MEMORY_OUTCOME_LEARNING?: string;
  // "1" with MEMORY_OUTCOME_LEARNING: that pass also reads the owner's Recovery and Form zone words around each of Waldo's own outcomes.
  MEMORY_BODY_PATTERNS?: string;
  MEMORY_VALIDITY?: string;
  // "1": an owner turn also recalls notes learned from mail and calendar, shown as not the owner's words; a turn that recalls one is marked as carrying outside content (memory/claims.ts withOutsideNotes).
  MEMORY_OUTSIDE_NOTES?: string;
  MEMORY_CLAIM_CONTROLS?: string;
  MEMORY_USED_SHOWN?: string;
  // Opt-in only after mixed-inbox privacy and live usefulness acceptance.
  MAIL_SOURCE_FOLLOWUPS?: string;
  // Calendar-only prep remains off until controlled owner-path acceptance.
  CALENDAR_GROUNDED_PREP?: string;
  // '1' lets a prep note's app push name the meeting and its start; anything else sends the fixed line.
  PREP_PUSH_NAMES?: string;
  // '1' turns on the day state: the update sweep keeps what each event was, reads two weeks ahead, and its apply turn may
  // revise a delivered day card or push. Anything else keeps the update card as it was.
  WALDO_DAY_STATE?: string;
  // '1' (with the day state) reads exact Google deltas from history ids and sync tokens across every calendar the owner reads,
  // watches each, and triages each batch: act, tell, brief or silent. Anything else keeps the update sweep as it was.
  GOOGLE_REALTIME_TRIAGE?: string;
  // '1' (with GOOGLE_REALTIME_TRIAGE) keeps a batch held while Waldo could not reach the owner on its update row, and judges it
  // again, once, at the first sweep that may speak. Anything else leaves it for the next day card, as before.
  HELD_RAISE?: string;
  // '1' puts every unasked message (triage's act and tell, health proposals) under one set of owner limits: quiet hours, one
  // question waiting, a daily budget the owner can change, the gap between two, and a small urgent allowance past the budget.
  // Anything else keeps each kind's own budget. The three numbers below are the deployment's defaults.
  PROACTIVE_GATE?: string;
  // '1': each owner-facing schedule toggle gates only what its label says. Notes before events off stops meeting prep, not the
  // sweep that carries the update cards, and follow-ups off no longer holds those cards. Anything else keeps the old coupling.
  SEPARATE_TOGGLES?: string;
  // No longer read: there is no notification cap. Still set in the deploy config, which only the owner
  // changes; remove them there.
  PROACTIVE_INTERRUPTS_PER_DAY?: string;
  // The urgent allowance past a daily number the owner set for themselves (default 1).
  PROACTIVE_URGENT_PER_DAY?: string;
  // No longer read, as PROACTIVE_INTERRUPTS_PER_DAY: there is no gap between two unasked messages.
  PROACTIVE_GAP_MIN?: string;
  // '1' has Waldo act ahead: the update sweep's worker prepares the move (a drafted reply, a calendar change) and triage offers
  // it on one card or stays silent, in the chat role, writing for the owner's surface; and the day shape the owner approved
  // (a Check-in only when the plan slipped, with its decision on a card; a Close that ends the day). Anything else: as before.
  PROACTIVE_ACT_AHEAD?: string;
  // An owner who chose no proactive surface and has WhatsApp bound gets proactive work on the app and WhatsApp both.
  PROACTIVE_BOTH_DEFAULT?: string;
  // '1' has an event notice that reaches the app chat raise one push, under quiet hours and the owner's own limits.
  EVENT_PUSH?: string;
  // "1": when today's first health row is written after the Daily Brief reached the owner, one turn reads it against the Brief
  // and may revise it (in place where cards can be edited). Once a day. Off unless "1".
  BRIEF_BODY_REVISION?: string;
  // No longer read: an event push keeps no daily count of its own, only the owner's limits and a loop backstop.
  EVENT_PUSH_PER_DAY?: string;
  // "1": Waldo knocks on a closed WhatsApp window at most once in 24 hours while something waits, and looks again each day
  // instead of once per closed window. Off unless "1".
  WHATSAPP_DAILY_KNOCK?: string;
  // "1": Waldo's own sends follow the owner's choice among their other surfaces even while Telegram is linked.
  PROACTIVE_OVER_TELEGRAM?: string;
  // '1': with no proactive template approved, Waldo's own work outside WhatsApp's window knocks with the re-engage template;
  // and, whichever template knocks, a copy the window keeps raises one app push per closed window.
  REENGAGE_PROACTIVE?: string;
  // '1' (with PROACTIVE_GATE) has Waldo look across the owner's plate on its own every PROACTIVE_REVIEW_EVERY_MIN minutes
  // (default 180, at least 30) and raise drift or an anomaly it judges worth one message or card, under the owner's limits.
  PROACTIVE_INTERVENTIONS?: string;
  // GENERAL_WAKE: "1" runs the look as Waldo's general wake in the brain (channels/wake.ts); WAKE_MODEL_LOOK is its model role.
  GENERAL_WAKE?: string;
  WAKE_MODEL_LOOK?: string;
  // GENERAL_WAKE: minutes after the last wake that ran before an event brings the next one (default 30); the owner's cost lever.
  WAKE_EVENT_GAP_MIN?: string;
  PROACTIVE_REVIEW_EVERY_MIN?: string;
  // '1': on the first wake of each release, the owner's Waldo reads the team's announcements and decides how and whether to
  // tell its owner about each new capability that is live for them (announcements.ts). Off unless "1".
  WHATS_NEW?: string;
  // '1' lets an update push say what changed (titles, times, names), checked at the send; anything else sends the fixed line.
  UPDATE_PUSH_NAMES?: string;
  WALDO_EGRESS_ALLOWLIST?: string;
}> & PhoneSmsEnv;

export const TELEGRAM_WEBHOOK_PATH = '/telegram/webhook';

export const sameSecret = (given: string, expected: string): boolean => {
  const a = new TextEncoder().encode(given);
  const b = new TextEncoder().encode(expected);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
};

type SenderUpdate = {
  message?: { from?: { id?: number }; chat?: { id?: number; type?: string }; text?: string };
  callback_query?: { from?: { id?: number } };
};

const sender = (update: SenderUpdate): string | null => {
  const id = update.message?.from?.id ?? update.callback_query?.from?.id;
  return id === undefined ? null : String(id);
};

// The webhook resolves which owner a Telegram sender belongs to and wakes only that owner's Durable Object.
// A sender with no owner can only redeem a one-time link code issued from the console.
// One status word per inbound update, no ids or text: lets an operator tell routed from dropped without reading a tenant's DO.
// "routed" means the owner DO accepted the HTTP request, not that a turn was admitted (the DO also answers 200 for ignored updates).
// The inner handler names its outcome; the wrapper below logs exactly one line, including when the handler throws.
const outcomes = new WeakMap<Response, string>();
const outcome = (status: string, response: Response): Response => { outcomes.set(response, status); return response; };
const log = (status: string, http: number) => console.log(JSON.stringify({ hop: 'telegram_webhook', ok: http > 0 && http < 400, status, http }));

const handle = async (
  request: Request,
  env: TelegramWebhookEnv,
  waitUntil: (work: Promise<unknown>) => void,
  directory: OwnerDirectory = ownerDirectory(env),
): Promise<Response> => {
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  if (request.method !== 'POST' || !secret || !env.OWNER_DO) {
    return outcome(request.method !== 'POST' ? 'not_post' : 'not_configured', new Response('not found', { status: 404 }));
  }
  if (!sameSecret(request.headers.get('x-telegram-bot-api-secret-token') ?? '', secret)) {
    return outcome('bad_secret', new Response('forbidden', { status: 403 }));
  }
  const body = await request.text();
  let update: SenderUpdate;
  try { update = JSON.parse(body) as SenderUpdate; } catch { return outcome('bad_json', new Response('bad request', { status: 400 })); }
  if (!update || typeof update !== 'object') return outcome('ignored_shape', new Response('ok'));
  const subject = sender(update);
  if (!subject) return outcome('no_sender', new Response('ok'));
  const owners = env.OWNER_DO;
  const origin = publicOrigin(env, request.url);
  const coded = parseCodedSetup(update);
  if (coded) {
    const bot = env.TELEGRAM_BOT_TOKEN?.split(':')[0];
    if (!bot || !/^\d+$/.test(bot) || !env.RESPONSIBILITY_RATE_LIMITER) return outcome('setup_unavailable', new Response('admission unavailable', { status: 503 }));
    try {
      // Edge guard necessarily precedes durable duplicate lookup/DO allocation.
      const senderOk = (await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `telegram-link-sender:${bot}:${coded.subject}` })).success;
      const botOk = (await env.RESPONSIBILITY_RATE_LIMITER.limit({ key: `telegram-link-bot:${bot}` })).success;
      if (!senderOk || !botOk) return outcome('setup_rate_limited', new Response('too many requests', { status: 429 }));
      const name = `telegram-link:${bot}:${coded.subject}`;
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(body)))].map(x=>x.toString(16).padStart(2,'0')).join(''); // exact full-update digest
      const hash = await linkCodeHash(coded.code);
      const admission = await owners.get(owners.idFromName(name)).fetch('https://telegram-link/enqueue-link', {
        method: 'POST', signal: AbortSignal.timeout(10_000),
        headers: { 'x-waldo-inbox-secret': secret },
        body: JSON.stringify({ bot, subject: coded.subject, name, id: coded.updateId, digest, hash }),
      });
      return outcome(admission.ok ? 'setup_admitted' : `setup_refused_${admission.status}`, new Response(admission.ok ? 'ok' : 'admission unavailable', { status: admission.ok ? 200 : admission.status === 409 ? 409 : 503 }));
    } catch { return outcome('setup_unavailable', new Response('admission unavailable', { status: 503 })); }
  }
  let route;
  try { route = await directory.byPresence('telegram', subject); }
  catch { return outcome('route_lookup_failed', new Response('route unavailable', { status: 503 })); }
  if (route) {
    const headers: Record<string, string> = { 'x-waldo-origin': origin, 'x-waldo-telegram-subject': route.subject,
      'x-waldo-do-name': route.doName, 'x-waldo-inbox-secret': secret };
    if (route.timezone) headers['x-waldo-timezone'] = route.timezone;
    if (route.traceIdentity) headers[OWNER_TRACE_HEADER] = encodeURIComponent(JSON.stringify(route.traceIdentity));
    try {
      const admission = await owners.get(owners.idFromName(route.doName)).fetch('https://telegram-owner/enqueue', { method: 'POST', body, headers, signal: AbortSignal.timeout(10_000) });
      return outcome(admission.ok ? 'routed' : `owner_refused_${admission.status}`, new Response(admission.ok ? 'ok' : 'admission unavailable', { status: admission.ok ? 200 : admission.status === 409 ? 409 : 503 }));
    } catch { return outcome('owner_unreachable', new Response('admission unavailable', { status: 503 })); }
  }
  // Unknown non-coded/unsupported setup is ignored, never model input.
  return outcome('no_route', new Response('ok'));
};

export const handleTelegramWebhook = async (
  request: Request,
  env: TelegramWebhookEnv,
  waitUntil: (work: Promise<unknown>) => void,
  directory: OwnerDirectory = ownerDirectory(env),
): Promise<Response> => {
  let response: Response;
  try { response = await handle(request, env, waitUntil, directory); }
  catch (error) { log('handler_threw', 0); throw error; }
  log(outcomes.get(response) ?? 'unnamed', response.status);
  return response;
};
