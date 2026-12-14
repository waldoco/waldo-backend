import { describe, expect, it } from 'vitest';
import { appActivityItemV1Schema, appActivityPageV1Schema, appRunningPageV1Schema, appRunningStopRequestV1Schema } from './activity';
import { appQuestionAnswerRequestV1Schema, appQuestionCardV1Schema, appCardReplyRequestV1Schema } from './cards';
import { appSyncHandshake, APP_CONTRACT_CHANGES } from './contract-history';
import { appFirstReportV1Schema, appOnboardingProgressV1Schema, appProgressViewV1Schema, appConsentSetRequestV1Schema, appConsentStateV1Schema, appFormViewV1Schema, appKnowsEditRequestV1Schema, appKnowsEntryV1Schema, appSkillEditRequestV1Schema, appSkillV1Schema } from './screens';
import { APP_SYNC_ANSWER_HEADER, appSyncClientMessageV1Schema, appSyncHandshakeV1Schema, appSyncPushDataV1Schema, appSyncServerMessageV1Schema, appSyncTopicV1Schema, PHONE_PULL_TOPICS } from './sync';

const T = Date.UTC(2026, 10, 29, 9, 0, 0);
const RID = '6f1c8a4e-1b2d-4c3e-9f80-0a1b2c3d4e5f';
const item = { id: 'act:1', at: T, kind: 'did', surface: null, text: 'Archived three newsletters', reason: 'you asked me to keep the inbox clear', undo: { token: 'u1', until: T + 86_400_000 }, feedback: { reactions: [], edited: false, undone: false } } as const;

describe('activity log contract', () => {
  it('accepts did, said and declined items and a page', () => {
    expect(appActivityItemV1Schema.safeParse(item).success).toBe(true);
    expect(appActivityItemV1Schema.safeParse({ ...item, kind: 'said', surface: 'whatsapp', undo: null, reason: null }).success).toBe(true);
    expect(appActivityPageV1Schema.safeParse({ items: [item], next_cursor: 'c1' }).success).toBe(true);
  });
  it.each([
    ['a declined item with no reason', { ...item, kind: 'declined', undo: null, reason: null }],
    ['an undo on a message', { ...item, kind: 'said' }],
    ['an unknown surface', { ...item, surface: 'sms' }],
    ['an extra field', { ...item, owner_id: 'x' }],
  ])('rejects %s', (_name, value) => expect(appActivityItemV1Schema.safeParse(value).success).toBe(false));
});

describe('cards contract', () => {
  const question = { question_id: 'q1', asked_at: T, expires_at: null, question: 'Which calendar should the gym block go on?', options: [{ id: 'work', label: 'Work' }, { id: 'home', label: 'Personal' }], options_only: true, state: 'open' } as const;
  it('accepts a question and both answer forms, and a reply to any card', () => {
    expect(appQuestionCardV1Schema.safeParse(question).success).toBe(true);
    expect(appQuestionAnswerRequestV1Schema.safeParse({ question_id: 'q1', request_id: RID, answer: { option_id: 'work' } }).success).toBe(true);
    expect(appQuestionAnswerRequestV1Schema.safeParse({ question_id: 'q1', request_id: RID, answer: { text: 'the work one' } }).success).toBe(true);
    expect(appCardReplyRequestV1Schema.safeParse({ card: { kind: 'approval', id: 'p1' }, text: 'not this week', request_id: RID }).success).toBe(true);
  });
  it.each([
    ['options-only with one option', { ...question, options: [question.options[0]] }],
    ['duplicate option ids', { ...question, options: [question.options[0], question.options[0]] }],
    ['a multi-line option', { ...question, options: [{ id: 'a', label: 'a\nb' }, question.options[1]] }],
  ])('rejects a question with %s', (_n, value) => expect(appQuestionCardV1Schema.safeParse(value).success).toBe(false));
  it('rejects an answer with both an option and text, or blank text', () => {
    expect(appQuestionAnswerRequestV1Schema.safeParse({ question_id: 'q1', request_id: RID, answer: { option_id: 'a', text: 'b' } }).success).toBe(false);
    expect(appQuestionAnswerRequestV1Schema.safeParse({ question_id: 'q1', request_id: RID, answer: { text: '   ' } }).success).toBe(false);
  });
});

describe('sync contract and version handshake', () => {
  it('answers an app pinned at health 5 / chat 7 with what changed, marking unrecorded revisions unknown', () => {
    const handshake = appSyncHandshake('health=5,chat=7', T);
    expect(appSyncHandshakeV1Schema.safeParse(handshake).success).toBe(true);
    const health = handshake.contracts.find(c => c.contract === 'health')!, chat = handshake.contracts.find(c => c.contract === 'chat')!;
    expect([health.state, health.app, health.server, health.changes.map(c => c.revision)]).toEqual(['behind', 5, 25, [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25]]);
    expect(health.changes.find(c => c.revision === 9)!.summary).toBeNull();
    expect(chat.changes.map(c => c.revision)).toEqual([8, 9, 10, 11, 12]);
    expect(handshake.update_recommended).toBe(true);
  });
  it('a current app is told nothing changed; an unknown contract name is kept; a bad header reads every contract at 1', () => {
    const current = appSyncHandshake('health=25,chat=12,approvals=10,auth=2,autonomy=1,controls=28,onboarding=8,activity=1,cards=1,sync=2,screens=1,phone_context=2,device_calendar=2,device=2,future=3', T);
    expect(current.update_recommended).toBe(false);
    expect(current.contracts.find(c => c.contract === 'future')!.state).toBe('unknown_to_server');
    expect(current.contracts.every(c => c.contract === 'future' || c.state === 'current')).toBe(true);
    expect(appSyncHandshake('garbage', T).contracts.find(c => c.contract === 'health')!.app).toBe(1);
    // A build that never sent contacts is behind on phone_context, and is not told to update for it.
    expect(appSyncHandshake('health=25,chat=12', T).update_recommended).toBe(false);
  });
  it('the change history has an entry, known or null, for every revision it serves', () => {
    for (const [contract, revisions] of Object.entries(APP_CONTRACT_CHANGES)) {
      const max = Math.max(...Object.keys(revisions).map(Number));
      for (let r = 2; r <= max; r += 1) expect(Object.hasOwn(revisions, r), `${contract} ${r}`).toBe(true);
    }
  });
  it('socket and push messages', () => {
    expect(appSyncServerMessageV1Schema.safeParse({ type: 'sync', topics: ['chat', 'form'], at: T, seq: 4 }).success).toBe(true);
    expect(appSyncServerMessageV1Schema.safeParse({ type: 'sync', topics: [], at: T, seq: 4 }).success).toBe(false);
    expect(appSyncServerMessageV1Schema.safeParse({ type: 'sync', topics: ['mail'], at: T, seq: 4 }).success).toBe(false);
    expect(appSyncClientMessageV1Schema.safeParse({ type: 'ack', seq: 4 }).success).toBe(true);
    expect(appSyncClientMessageV1Schema.safeParse({ type: 'eval', code: 'x' }).success).toBe(false);
    expect(appSyncPushDataV1Schema.safeParse({ waldo_sync: 1, topics: ['approvals'], seq: 1 }).success).toBe(true);
    expect(appSyncPushDataV1Schema.safeParse({ waldo_sync: 1, topics: ['approvals'], seq: 1, body: 'text' }).success).toBe(false);
  });
  it('revision 2: the phone is asked to send its health, calendar and contacts, and a coalesced push may carry every topic', () => {
    expect(PHONE_PULL_TOPICS).toEqual(['contacts', 'device', 'health_ingest', 'location', 'phone_calendar', 'screen_time']);
    for (const topic of PHONE_PULL_TOPICS) expect(appSyncTopicV1Schema.safeParse(topic).success).toBe(true);
    const every = [...appSyncTopicV1Schema.options];
    expect(appSyncPushDataV1Schema.safeParse({ waldo_sync: 1, topics: every, seq: 9 }).success).toBe(true);
    expect(appSyncServerMessageV1Schema.safeParse({ type: 'sync', topics: every, at: T, seq: 9 }).success).toBe(true);
    expect(APP_SYNC_ANSWER_HEADER).toBe('x-waldo-sync-seq');
    expect(APP_CONTRACT_CHANGES.sync?.[2]).toEqual(expect.any(String));
    const behind = appSyncHandshake('health=25,chat=12,sync=1', T);
    expect(behind.contracts.find(c => c.contract === 'sync')).toMatchObject({ state: 'behind', server: 2 });
    expect(behind.update_recommended).toBe(false);
  });
});

describe('screen contracts', () => {
  const age = { observed_at: T - 60_000, synced_at: T - 30_000, age_ms: 60_000 };
  it('Form view with curve, windows and Weight beside', () => {
    const view = { day: '2026-11-29', time_zone: 'Asia/Kolkata', form: 72, recovery: 64, curve: [{ at: T, value: 72 }], weight_by_hour: [{ at: T, value: 40 }],
      windows: [{ kind: 'peak', start: T, end: T + 7_200_000 }], note: 'Your best hours are this morning.', confidence: 'medium', age };
    expect(appFormViewV1Schema.safeParse(view).success).toBe(true);
    expect(appFormViewV1Schema.safeParse({ ...view, form: null, recovery: null, curve: [], note: null, confidence: null }).success).toBe(true);
    expect(appFormViewV1Schema.safeParse({ ...view, form: 101 }).success).toBe(false);
    expect(appFormViewV1Schema.safeParse({ ...view, windows: [{ kind: 'peak', start: T, end: T }] }).success).toBe(false);
    expect(appFormViewV1Schema.safeParse({ ...view, hrv_ms: 40 }).success).toBe(false);
  });
  it('What Waldo knows: a health entry names its department; edits', () => {
    const entry = { id: 'c1', kind: 'health', department: 'sleep', claim: 'Sleeps later after late screen time.', evidence: [{ source: 'health', label: 'Sleep onset, last two weeks' }], confidence: 0.6, last_checked: T, status: 'active', set_by: 'waldo', revisions: 2 };
    expect(appKnowsEntryV1Schema.safeParse(entry).success).toBe(true);
    expect(appKnowsEntryV1Schema.safeParse({ ...entry, department: null }).success).toBe(true);
    expect(appKnowsEntryV1Schema.safeParse({ ...entry, kind: 'people' }).success).toBe(false);
    // Confidence in words is additive: an entry without it still parses, and only the three levels with a short reason do.
    expect(appKnowsEntryV1Schema.safeParse({ ...entry, confidence: null, confidence_level: 'medium', confidence_reason: 'inferred, seen 3 times' }).success).toBe(true);
    expect(appKnowsEntryV1Schema.safeParse({ ...entry, confidence_level: null, confidence_reason: null }).success).toBe(true);
    expect(appKnowsEntryV1Schema.safeParse({ ...entry, confidence_level: 'certain' }).success).toBe(false);
    expect(appKnowsEntryV1Schema.safeParse({ ...entry, confidence_reason: 'x'.repeat(201) }).success).toBe(false);
    expect(appKnowsEntryV1Schema.safeParse({ ...entry, evidence: [{ source: 'health', label: 'Sleep onset', ref: 'claim:42' }] }).success).toBe(false);
    expect(appKnowsEditRequestV1Schema.safeParse({ action: 'correct', id: 'c1', claim: 'Only on weeknights.', request_id: RID }).success).toBe(true);
    expect(appKnowsEditRequestV1Schema.safeParse({ action: 'delete_all', request_id: RID }).success).toBe(false);
  });
  it('skills and consent', () => {
    expect(appSkillV1Schema.safeParse({ name: 'morning-brief', title: 'Morning Brief', body: 'How to write it.', provenance: 'user', editable: true, proposed: null, updated_at: T }).success).toBe(true);
    expect(appSkillV1Schema.safeParse({ name: 'Bad Name', title: 'x', body: 'x', provenance: 'user', editable: true, proposed: null, updated_at: T }).success).toBe(false);
    expect(appSkillEditRequestV1Schema.safeParse({ action: 'remove', name: 'morning-brief', request_id: RID }).success).toBe(true);
    expect(appSkillEditRequestV1Schema.safeParse({ action: 'remove', name: 'morning-brief' }).success).toBe(false);
    expect(appSkillEditRequestV1Schema.safeParse({ action: 'remove', name: '', request_id: RID }).success).toBe(false);
    expect(appSkillEditRequestV1Schema.safeParse({ action: 'remove', name: 'morning-brief', body: 'x', request_id: RID }).success).toBe(false);
    const consent = { source: 'contacts', state: 'on', use: 'To know who people in your mail are.', retention: 'Until you turn it off.', how_to_delete: 'Settings, Contacts, Delete.', changed_at: T, deletable: true, copy_version: 1, phone_context: { storage_epoch: 2, model_use: 'never_asked', model_epoch: 0 } };
    expect(appConsentStateV1Schema.safeParse(consent).success).toBe(true);
    expect(appConsentStateV1Schema.safeParse({ ...consent, source: 'microphone' }).success).toBe(false);
    expect(appConsentSetRequestV1Schema.safeParse({ source: 'health_history_long', on: true, copy_version: 1, request_id: RID }).success).toBe(true);
  });
});

describe('ruling nuances', () => {
  it('running work with stop; knows undo; progress in bands and words only', () => {
    expect(appRunningPageV1Schema.safeParse({ items: [{ id: 'job-1', title: 'Reading the lease', started_at: T, state: 'running', progress: 'On page 3', stoppable: true }] }).success).toBe(true);
    expect(appRunningStopRequestV1Schema.safeParse({ id: 'job-1', request_id: RID }).success).toBe(true);
    expect(appKnowsEditRequestV1Schema.safeParse({ action: 'undo_revision', id: 'c1', revision: 2, request_id: RID }).success).toBe(true);
    const age = { observed_at: null, synced_at: T, age_ms: 0 };
    const series = { subject: 'sleep', weeks: [{ week_start: '2026-11-23', band: 'better' }], words: 'Earlier nights this month.', spot_ids: ['s1'] };
    expect(appProgressViewV1Schema.safeParse({ series: [series], age }).success).toBe(true);
    expect(appProgressViewV1Schema.safeParse({ series: [{ ...series, words: 'HRV up 12 ms' }], age }).success).toBe(false);
  });
});

describe('onboarding progress and first report', () => {
  it('progress is one row per source with counts only; the report is dated and marks corrections', () => {
    expect(appOnboardingProgressV1Schema.safeParse({ sources: [{ source: 'mail', state: 'reading', read: 120, total: 400 }, { source: 'contacts', state: 'skipped', read: 0, total: null }] }).success).toBe(true);
    expect(appOnboardingProgressV1Schema.safeParse({ sources: [{ source: 'mail', state: 'done', read: 1, total: 1 }, { source: 'mail', state: 'done', read: 1, total: 1 }] }).success).toBe(false);
    expect(appOnboardingProgressV1Schema.safeParse({ sources: [{ source: 'mail', state: 'done', read: 1, total: 1, subject: 'x' }] }).success).toBe(false);
    const entry = { id: 'c1', kind: 'people', department: null, claim: 'Works with Leon.', evidence: [], confidence: 0.7, last_checked: T, status: 'active', set_by: 'owner', revisions: 2 };
    expect(appFirstReportV1Schema.safeParse({ taken_at: T, entries: [{ entry, corrected_by_owner: true }] }).success).toBe(true);
  });
});
