import { describe, expect, it } from 'vitest';

// Every table the owner Durable Object can create, and what a forget does about it. Test only, no behaviour change.
//  PURGED    purge() clears the owner's text from it, and `proof` names the test file that seeds a marker and checks it (the guard only checks that file mentions the table name: a substring tripwire against renames and deleted tests, not proof that it seeds one).
//  EXEMPT    holds no owner-authored text (ids, hashes, counters, flags, timestamps, codes); `why` says what it holds.
//  KNOWN_GAP may hold owner text and a literal forget does not reach it, or it has not been inspected. No claim is made about it.
//            Unclear goes here. Whether a forget should reach things the owner made on purpose (artifacts, workspace files,
//            standing orders, which stay preserved and are named in the owner message) is an open owner decision, deferred.
//            Loops, background run summaries, reminder notes, goals, memory blocks and inbox, patrol log and the thread topic index now have literal redaction with readback (proof: memory-forget-do-provider.test.ts).
// A table found in src with no row here fails, so the next store is decided deliberately. Layer: SOURCE (reads source text).
type Row = { kind: 'PURGED'; proof: string } | { kind: 'EXEMPT'; why: string } | { kind: 'KNOWN_GAP'; note: string };
const purged = (proof: string): Row => ({ kind: 'PURGED', proof });
const exempt = (why: string): Row => ({ kind: 'EXEMPT', why });
const gap = (note: string): Row => ({ kind: 'KNOWN_GAP', note });
const TEXT_JSON = 'text-bearing JSON or free text; no purge wired, contents not inspected';

const TABLES: Record<string, Row> = {
  // Memory and derived stores
  reminder_notes: purged('memory-forget-do-provider.test.ts'),
  waldo_notes: purged('forget-waldo-notes.test.ts'),
  turn_tool_rounds: purged('forget-turn-tool-rounds.test.ts'),
  waldo_notes_moved: exempt('the page revision already moved into the notes file, and when; no owner text'),
  memory_files: gap('Waldo\'s memory files, every revision: forgetWaldoNotes clears the lines that came from the old notes page; forgetMemoryFiles clears the rest but the forget path does not call it yet (owner ruling, 1 December 2026)'),
  memory_top: gap('the card and index held at the top of a conversation for up to an hour, the same words as memory_files; forgetMemoryFiles drops it but the forget path does not call it yet'),
  home_card: purged('forget-home-card.test.ts'),
  wake_untold: purged('forget-wake-untold.test.ts'),
  wake_unreached: purged('forget-wake-untold.test.ts'),
  told_today: purged('forget-told-today.test.ts'),
  first_report: purged('forget-first-report.test.ts'),
  forget_plans: purged('forget-plan-then-yes.test.ts'),
  owner_questions: purged('forget-owner-questions.test.ts'),
  reminder_outside: exempt('a reminder id, kept while that reminder\'s note was written after outside text; no owner text'),
  reminder_outside_set: exempt('the times reminders were set after outside text, for UNDOABLE_INWARD\'s runaway backstop; times only, kept a day'),
  reminder_asked: exempt('a reminder id, kept while that one-off reminder was set on the owner\'s own words; no owner text'),
  responsibility_outside: exempt('a responsibility id, kept once its text was written after outside text or holds a worker\'s report; no owner text'),
  claims: purged('forget-coverage.test.ts'), episodes: purged('forget-coverage.test.ts'),
  memory_backups: purged('forget-coverage.test.ts'), spots: purged('forget-coverage.test.ts'), core_file_revisions: purged('forget-coverage.test.ts'),
  constellation_nodes: purged('forget-coverage.test.ts'), entities: purged('forget-people.test.ts'), claim_links: purged('forget-people.test.ts'),
  run_candidates: purged('forget-tracer-stores.test.ts'), outbox: purged('forget-tracer-stores.test.ts'), held_candidates: purged('forget-tracer-stores.test.ts'),
  schedule: purged('forget-tracer-stores.test.ts'), update_cards: purged('forget-derived-stores.test.ts'), day_plan: purged('forget-derived-stores.test.ts'),
  claim_holds: exempt('kind, reason code and a fingerprint hash'), forget_barriers: exempt('never holds topic words for new writes (marker and hash only); legacy rows are redacted on load'),
  purge_pending: exempt('claim id and fingerprint hash'), topic_purge_pending: exempt('a forgotten topic in custody until the forget purge job settles it, then deleted: the one place a forgotten text stays on purpose, so the job can clean it'),
  forget_purge_steps: exempt('fingerprint hash, store name, state, attempt count, a content-free code and a time'),
  reply_memory_used: exempt('a turn id, the claim ids the reply looked at and a time; the notes themselves are read from the claims table when the app asks, so a forgotten claim is gone from the answer'),
  forget_generation: exempt('one counter of how many forgets have landed; no owner text'),
  memory_revision: exempt('one counter of how many times the owner\'s memory changed; no owner text'),
  model_auth_incidents: exempt('a provider name and the time its key was first refused; no owner text'),
  claim_recall_ready: exempt('claim ids'),
  claim_rests_on: exempt('claim ids only: a merged or rewritten note and the notes it replaced; a row goes when either claim is deleted'),
  constellation_dismissals: exempt('claim ids only: the spots a constellation the owner forgot or corrected rested on, and a time; never its words'),
  node_statement_backfill: exempt('an empty marker that the one-time node statement backfill ran'),
  claim_vectors: purged('forget-semantic-recall.test.ts'),
  owner_findings: purged('forget-owner-findings.test.ts'),
  consent_ledger: exempt('purpose and action enums, a copy version number and a time; no owner text'),
  app_write_requests: exempt('request id, route, body digest and the stored answer: ids, states and times, never owner text'),
  reply_ratings: exempt('a reply\'s message id, up or down, and a time; never the reply\'s text'),
  reply_rating_scores: exempt('a reply\'s message id and the random id of its Langfuse score; no owner text'),
  app_row_traces: exempt('a chat row id and the trace key of the job that wrote it, kept only in the shape `<schedule id>:<time>` or `<surface>-<n>`; no owner text'),
  onboarding_runs: exempt('run id, step states, the first-look client id, a clock time and times; the answers live as claims'),
  welcome_builds: exempt('stage states, times and a node count; the nodes and their support live in constellation_nodes and claims'),
  onboarding_summary: gap('the latest onboarding summary and its open questions, Waldo\'s text about the owner written from their answers and reads; replaced by the next summary; the answers live as claims and deferred questions as loops, which a forget reaches, and any forget made after the summary was written retires it from every read (onboarding-summary.test.ts), but the words stay in the row until the next summary replaces it'),
  brain_events: exempt('a stage enum, a source name, a trace id, a pointer ref matched against a strict pattern and a time; no owner text'),
  loop_runs: exempt('the one loop lease: run id, kind enum, lease and fence times and the inbox cursor (a seq number); no owner text'),
  loop_run_starts: exempt('the times loop runs started, kept an hour for the breaker; times only'),
  loop_rhythm: exempt('the heartbeat\'s minutes between looks, day and night; numbers only'),
  loop_facts_spacing: exempt('the minutes the model set between facts runs and the start time of the last finished run; numbers only'),
  loop_facts_woke: exempt('which waiting facts runs only inbox appends woke, keyed by the facts run id; ids and a flag only'),
  loop_mail_wait: gap('the Gmail labels and sender addresses Waldo set to wait for its next run, which can name the owner\'s correspondents; owner deletion clears it with storage, a literal forget does not reach it yet'),
  loop_run_effort: exempt('the effort level Waldo set for its runs and for single timers, keyed by timer id; an enum only'),
  loop_seed_zone: exempt('the zone the baseline was last placed on, an IANA name, so a zone change moves the rows'),
  mail_weight: gap('Waldo\'s minutes for a mail and its reason in words; deleted with its thread or account and after ninety days; mailWeightBook.forgetCarrying purges a forgotten topic but the forget path does not call it yet'),
  mail_weight_revisions: gap('every earlier figure and reason for a mail; goes with mail_weight on the same deletes, forgetCarrying included'),
  inbox_facts: gap('every fact the loop was told: mail senders, subjects and first lines, calendar titles, contact names, task titles; owner deletion clears it with storage, a literal forget does not reach it yet, except approved calls\' results and chat facts\' words (forget-chat-facts.test.ts)'),
  inbox_search: gap('the full-text index over inbox_facts, the same words; owner deletion clears it, a literal forget does not reach it yet'),
  loop_timer_notes: gap('the model\'s own note for each loop timer it set, which can quote the owner; owner deletion clears it, a literal forget does not reach it yet'),
  owner_skills: gap('the owner\'s skills in words, written by the owner or proposed by Waldo; owner deletion clears it, a literal forget does not reach it yet'),
  owner_skill_versions: gap('every past version of an owner skill, the same words; owner deletion clears it, a literal forget does not reach it yet'),
  schedule_preferences: exempt('a scheduled-behavior kind enum and an on/off flag; no owner text'),
  schedule_settings: exempt('a setting key and an enum value (the health proposal mode); no owner text'),
  check_up_settings: exempt('the owner\'s check-up switches: booleans and the meetings enum; no owner text'),
  check_up_never: gap('calendar titles and event ids the owner never wants checked; owner deletion clears it, a literal forget does not reach it yet'),
  check_up_outcomes: gap('each check-up\'s event title, outcome and Waldo\'s one-line summary; owner deletion clears it, a literal forget does not reach it yet'),
  health_trigger_wakes: exempt('an owner-local day, a wake reason code, the time it was noted and a taken flag; no owner text, zone word, driver phrase or reading'),
  mcp_connections: exempt('a connected MCP server: the https URL the owner entered, Waldo\'s name for it, issuer, granted scopes, status, token version and expiry; no conversation text and no token'),
  mcp_tools: exempt('server-written tool definitions with their digests; no owner text'),
  mcp_tool_reads: exempt('which tool definitions the owner lets run without a card: tool name, digest and time'),
  mcp_tool_seen: exempt('the tool definitions Waldo has seen on a connection, so a changed one is noticed: connection id, server-written tool name and digest; no owner text; deleted with the connection and with owner deletion'),
  mcp_sends: exempt('a send as the owner for Patrol: time, Waldo\'s name for the server, the server\'s tool name, how it was allowed, whether it ran and an intent hash; never its arguments or result'),
  mcp_attempts: exempt('a consent attempt: endpoints, client id and the PKCE verifier until it settles, then only its outcome; no owner text'),
  mcp_questions: gap('a server\'s questions for the owner and the call\'s arguments, which can carry owner text, kept up to 24 hours; a forget does not reach it'),
  calendar_demand: exempt('local day, zone, a sha256 of the selected calendar set and busy-minute counts; no event titles, attendees or ids'),
  calendar_demand_dropped: exempt('local day and when a calendar change last dropped it from the demand cache; no event data'),
  owner_request_last: exempt('trace id, time, ok flag and step count of the last owner request; no owner text (hop notes stay in trace_log)'),
  owner_source_scope: exempt('an enum value (none or pasted_only) and a time; no owner text'),
  owner_task_source_scope: exempt('owner/task ids, revision, source-family enums, readiness, bounded nonce/expiry confirmation and host input reference; no owner instruction, fact or forgotten spans'),
  // Per-device transport custody contains no owner-authored text or full heartbeat payloads.
  nonces: exempt('per-device random replay nonces and expiry times; revoke removes the isolated device store'),
  meta: exempt('per-device schema version, socket generation, heartbeat time and revoke fence'),
  commands: gap('per-device owner-requested notification wire text until result/expiry/cancellation; isolated device custody, literal owner forget does not reach it; revoke clears storage after replay horizon'),
  notify_issues: exempt('per-device notification identifiers and issuance times only'),
  mac_issues: exempt('per-device use_mac request identifiers and issue times for rate limits; no command text'),
  mac_deliveries: gap('per-device use_mac result and session-event bodies (status, exit code, up to 6 KB of command output tail) awaiting hand-off to the owner DO; admitted rows keep the body; isolated device custody, literal owner forget does not reach it; revoke clears storage after replay horizon'),
  agent_mail_inbox: exempt('an agent mail row: id, a dedup digest, the handle, why it was read, state, attempt id and times; no mail text'),
  agent_mail_threads: exempt('Message-IDs Waldo was sent, their direction, time and thread id; no bodies, subjects or names'),
  agent_mail_raw: gap('the raw inbound mail (third-party text, the owner\'s forwarded words, attachments) from admission until its turn closes, then deleted; MIME encoding hides literals, so a literal owner forget does not reach the held bytes'),
  mac_result_inbox: gap('owner-side use_mac result and session-event bodies (status, exit code, up to 6 KB of command output tail) awaiting the Telegram follow-up; finished and quarantined rows keep the body; a literal owner forget does not reach it'),
  // Per iMessage bridge/account custody (IMessageBridgeDO). nonces/meta rows above also cover its replay nonces and bridge meta (ids, generation, cursor, heartbeat, capability report, quarantine reason).
  events: gap('per-bridge inbound event identity and raw digest; the message body is dropped once handed/acknowledged and those rows are pruned after 7 days; held events (media, revoked scope) keep their text as evidence until pruned after 30 days; a literal owner forget does not reach this isolated custody'),
  deliveries: gap('per-bridge frozen reply command bytes (reply text) and result; settled, owner-reported, non-unknown rows are pruned after 7 days, unknown outcomes are kept as evidence; isolated custody, literal owner forget does not reach it (the owner-side outbox/inbox copies are redacted)'),
  result_conflicts: exempt('later conflicting host result envelopes: ids, message GUID, state and reason codes; no owner-authored text'),
  sent_messages: exempt('message GUID, command id and result state for receipt correlation'),
  frames: exempt('per-device logical fingerprints, protocol type, identifiers and time; no full frame or answer text'),
  // Operational: counters, flags, hashes, leases, ids, times
  class_state: exempt('counts and times per push class'), daily_push_budget: exempt('counts per day'), event_cooldowns: exempt('event id and time'),
  exempt_telemetry: exempt('counts'), subkind_state: exempt('counts and times'), loop_kill_flags: exempt('flag keys'), loop_progress: exempt('counts'),
  loop_progress_params: exempt('parameter hashes'), loop_observations: exempt('tool name and hashes'),
  watchdog_jobs: exempt('job id, attempt, round numbers, counts and times the progress watchdog last saw; no brief or step text'),
  watchdog_findings: exempt('job id, job kind, a bounded code, an action enum, a round number and times; no owner text'),
  watchdog_meta: exempt('the time of the last watchdog check'), watchdog_judgments: exempt('the time of each watchdog model call, for the hourly cap'),
  workspace_upload_lease: exempt('lease token, expiry and byte count'),
  approval_presentations: exempt('approval id, surface, provider chat/message or run ref, approvable flag, payload digest and times; the app card is rendered from the ledger row at read time, so no review text is stored here'),
  card_pins: exempt('card id and time'), heartbeat_notified: exempt('loop id and times'), artifact_exports: exempt('ids, format, size and time'),
  schedule_runs: exempt('ids, status codes and times'),
  calendar_last_seen: exempt('Google event ids, start and end times, an all-day flag, an HMAC of the title under a random per-object key (never the title) and an attendee count; rows expire two weeks after the event was last seen'),
  google_delta_shown: exempt('dedupe keys: a Google message id, or an event id with a digest of the version last shown, and when; no sender, subject, title or body; rows expire after fourteen days'),
  device_signal_requests: exempt('device-signal receipts: request id, a body digest and the receipt (status and the replay flag); no owner text; kept a day'),
  device_app_opens: exempt('per phone, the time of the last app open that became a fact, for the five-minute coalesce; a phone id and a time'),
  device_unlocks: exempt('the last time each phone was unlocked, to coalesce the unlock fact: a device id and a time; no owner text'),
  device_sleep_plans: exempt('per phone, the next alarm and the bedtime the owner set (times only, no words), overwritten; kept only while health model use stands and deleted when it is withdrawn'),
  device_calendar_consent: exempt('phone-calendar consent per purpose: epochs and grant/withdraw times; no calendar content'),
  device_calendar_requests: exempt('request ids, a payload digest and the answer (consent views or an accepted/superseded receipt); no calendar content; kept seven days, ingest receipts deleted on withdrawal'),
  device_calendar_phones: exempt("per phone: platform, time zone, window, times-only and complete flags, and the names and account types of the calendars the owner chose to share; replaced on every sync, dropped after 30 days of silence and deleted on withdrawal"),
  device_calendar_events: gap('a mirror of the owner\'s own phone calendar (times and, unless times only, titles and places) from a day back to two weeks ahead, replaced on every sync and deleted on withdrawal; a forgotten topic is not edited out of the mirror, since the next sync would bring it back from the owner\'s calendar'),
  device_calendar_changes: gap('no longer written: phone-calendar changes now reach the inbox as calendar facts; rows left from an older build age out within two days and are deleted on withdrawal; a forget does not edit them'),
  phone_contacts_consent: exempt('phone-contacts consent per purpose: epochs and grant/withdraw times; no contact content'),
  phone_contacts_requests: exempt('request ids, a payload digest and the answer (consent views or a stored/refused receipt with counts); no contact content; kept a day, purged with the book on withdrawal'),
  phone_contacts_snapshots: exempt('a full-upload snapshot id, the phone id, a page count and a time; no contact content'),
  phone_contacts: gap('the owner\'s phone address book (other people\'s names, the owner\'s labels, numbers, addresses, organisations), replaced by each full upload and deleted with storage withdrawal; a forget reaches the contact facts in the inbox (contactFactsForgetStore) but does not edit the book, since the next upload would bring the entry back from the owner\'s phone'),
  phone_contacts_pages: gap('pages of a full upload held until the snapshot completes, then deleted; unfinished pages are dropped after a day and on withdrawal; a forget does not edit them'),
  observed_mail: exempt('provider source/thread/message IDs, update-card row pointer, observation time and judged/attached flags; no sender/subject/snippet/body; unattached pointers expire after seven days'),
  announcements: exempt('the Waldo team\'s product copy for each announcement and this owner\'s decision code and times; no owner text or message'),
  loop_mail_sources: exempt('loop/source/message IDs, due/timezone, fixed delivery-state code and revisit time; source-derived title lives in loops and source text in update_cards'),
  // Text the owner made or the runtime stored, not reached by a literal forget
  loop_governor_runs: gap('has a reason TEXT column; its writer was not traced'),
  artifacts: gap('name in the table, body in R2; owner-made'), artifact_revisions: gap('each kept revision\'s R2 key, size and provenance, so restore_artifact can return to it; owner-made, like artifacts'), owner_files: gap('file name and caption; owner-made'),
  standing_orders: gap('trigger and escalation text; owner-made instructions stay preserved and a topic present keeps a forget incomplete (named in the owner message)'), loops: purged('memory-forget-do-provider.test.ts'), background_runs: purged('memory-forget-do-provider.test.ts'),
  ledger: gap('summary and payload JSON'), google_task_effect_ack: gap('exact provider acknowledgement JSON can contain task title/notes; the same payload and receipt also sit in the owner:effect KV record, which this table inventory does not list; effect recovery custody has no literal topic purge'), event_admissions: gap('delivery body'), trace_log: gap('note column; trace sinks not verified'), journal: gap('run journal; only a partial reference in purge, not shown covered'),
  claim_recall: gap('FTS index kept in step with claims by triggers (content=claims); no test checks the index for a marker after a purge'),
  constellation_edges: gap('ids plus a relation label; node removal drops its edges per purge comments, no test checks edges'),
  responsibilities: gap('title, intent and closing evidence text; a literal forget does not reach it yet'), responsibility_items: gap('step title and worker result text; a literal forget does not reach it yet'),
  proactivity: gap('settings JSON, not inspected'), watch_state: gap('key and value, not inspected'), proxy_intent_routes: gap('purpose text, not inspected'), workspace_manifest: gap('state JSON with file names'),
  // Product-schema tables (do-schema.ts), none wired to purge
  task_jobs: purged('memory-forget-do-provider.test.ts'),
  history_archive: purged('forget-history-archive.test.ts'),
  memory_blocks: exempt('dropped by DO migration 13; only the retired RunLoopDO ever created it'), memory_inbox: exempt('dropped by DO migration 13; only the retired RunLoopDO ever created it'), patrol_log: purged('memory-forget-do-provider.test.ts'), interventions: gap(TEXT_JSON), adjustments: gap(TEXT_JSON),
  skills: gap(TEXT_JSON), sheet_commits: gap(TEXT_JSON), thread_topic_index: purged('memory-forget-do-provider.test.ts'), drafts: gap(TEXT_JSON), goals: purged('memory-forget-do-provider.test.ts'), experiments: purged('memory-forget-do-provider.test.ts'),
};

// Vite replaces a literal import.meta.glob call at build time; this package carries no vite client types, hence the directives.
// @ts-expect-error vite-only API
const sources: Record<string, string> = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true });
// @ts-expect-error vite-only API
const tests: Record<string, string> = import.meta.glob(['./forget*.test.ts', './memory-forget*.test.ts'], { query: '?raw', import: 'default', eager: true });
const created = new Set<string>();
for (const text of Object.values(sources)) for (const m of text.matchAll(/CREATE (?:VIRTUAL )?TABLE (?:IF NOT EXISTS )?([a-z][a-z0-9_]*)/g)) if (!m[1]!.endsWith('_next')) created.add(m[1]!);
// The shared manifests list substrate tables that are created through the same statements.
const manifest = new Set<string>();
for (const list of ['DO_PRODUCT_TABLES', 'DO_RUNTIME_SUBSTRATE_TABLES']) {
  const block = new RegExp(`export const ${list} = \\[([^\\]]*)\\]`).exec(sources['../src/do-schema.ts'] ?? '')?.[1] ?? '';
  for (const m of block.matchAll(/'([a-z0-9_]+)'/g)) manifest.add(m[1]!);
}

describe('forget store table', () => {
  it('has a row for every table the owner DO source creates, and no row for a table that no longer exists', () => {
    expect(created.size).toBeGreaterThan(60);
    expect([...created].filter((name) => !(name in TABLES)).sort()).toEqual([]);
    expect(Object.keys(TABLES).filter((name) => !created.has(name)).sort()).toEqual([]);
  });
  it('has a row for every table in the shared schema manifests', () => {
    expect(manifest.size).toBeGreaterThan(20);
    expect([...manifest].filter((name) => !(name in TABLES)).sort()).toEqual([]);
  });
  it('every PURGED row names a test that exists and mentions the table', () => {
    for (const [name, row] of Object.entries(TABLES)) {
      if (row.kind !== 'PURGED') continue;
      const file = Object.entries(tests).find(([path]) => path.endsWith(`/${row.proof}`));
      expect(file, `${name}: proof ${row.proof}`).toBeDefined();
      expect(file![1], `${name} in ${row.proof}`).toContain(name === 'claim_recall' ? 'claim_recall' : name);
    }
  });
  it('reports the counts, so the open gaps stay visible', () => {
    const counts = { PURGED: 0, EXEMPT: 0, KNOWN_GAP: 0 };
    for (const row of Object.values(TABLES)) counts[row.kind]++;
    console.log('FORGET_STORE_TABLE ' + JSON.stringify({ ...counts, gaps: Object.entries(TABLES).filter(([, row]) => row.kind === 'KNOWN_GAP').map(([name]) => name) }));
    expect(counts.PURGED + counts.EXEMPT + counts.KNOWN_GAP).toBe(Object.keys(TABLES).length);
  });
});
