import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { WATCH_UPKEEP_ID, watchStatusLine } from '../src/channels/watch-upkeep';
import { dueFailureNotices } from '../src/scheduler/failure-notice';
import { ensureSchema } from '../src/tracer/schema';

const AT = Date.parse('2030-11-04T09:00:00Z');
const MAIL = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.compose'];
const CALENDAR = 'https://www.googleapis.com/auth/calendar.events';
const VAULT = { id: 'conn-1', email: 'owner@example.test', scopes: [...MAIL, CALENDAR] };
const OLDER = { id: 'local:old@example.test', email: 'old@example.test', refresh_token: 'synthetic-offline-only', scopes: MAIL };

describe('the watch status host fact', () => {
  const none = { gmail: [], calendar: [] };
  it('says nothing while every account is watched', () => {
    expect(watchStatusLine({ accounts: [VAULT, OLDER], timezone: 'UTC', perAccount: none })).toBe('');
  });

  it('names the account whose start failed, when it failed and when Waldo tries again, in the owner\'s zone', () => {
    const line = watchStatusLine({ accounts: [VAULT], timezone: 'Asia/Tokyo', perAccount: { gmail: [], calendar: [{ account: 'conn-1', at: AT }] } });
    expect(line).toContain('"owner@example.test"');
    expect(line).toContain('2030-11-04 18:00');
    expect(line).toContain('2030-11-05 00:00');
  });

  it('names an account held the older way and no account that is watched', () => {
    const line = watchStatusLine({ accounts: [OLDER, VAULT], timezone: 'UTC', perAccount: { gmail: [{ account: OLDER.id, at: AT, reason: 'local_rail' }], calendar: [] } });
    expect(line).toContain('"old@example.test"');
    expect(line).not.toContain('owner@example.test');
  });

  it('says nothing for a miss on an account no longer connected, or one without that grant', () => {
    expect(watchStatusLine({ accounts: [VAULT], timezone: 'UTC', perAccount: { gmail: [{ account: 'conn-gone', at: AT, reason: 'failed' }], calendar: [] } })).toBe('');
    expect(watchStatusLine({ accounts: [{ id: 'conn-2', email: 'cal@example.test', scopes: [CALENDAR] }], timezone: 'UTC', perAccount: { gmail: [{ account: 'conn-2', at: AT, reason: 'failed' }], calendar: [] } })).toBe('');
  });
});

it('a paused upkeep job tells the owner nothing: it is not one of their jobs', async () => {
  await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('watch-upkeep-pause-silent')), async (_instance, state) => {
    ensureSchema(state.storage);
    // The same pause on the owner's heartbeat is the control: it has a notice.
    for (const [id, kind] of [[WATCH_UPKEEP_ID, 'watch_upkeep'], ['heartbeat-tick', 'heartbeat']] as const) {
      state.storage.sql.exec(`INSERT INTO schedule (id, kind, occurrence_at, due_at, recurrence_json, payload_json, status, attempts, last_fired_at, quarantined_until, created_at, updated_at)
        VALUES (?, ?, ?, ?, NULL, '{}', 'quarantined', 3, ?, ?, ?, ?)`, id, kind, AT, AT, AT, AT + 86_400_000, AT, AT);
      state.storage.sql.exec(`INSERT INTO schedule_runs (id, schedule_id, kind, fired_at, attempt, outcome, error_class, settled_at) VALUES (?, ?, ?, ?, 3, 'quarantined', 'run', ?)`,
        `${id}:${AT}:3`, id, kind, AT, AT);
    }
    expect(dueFailureNotices(state.storage.sql, state.storage.kv, AT + 1_000, 'UTC').map(notice => notice.scheduleId)).toEqual(['heartbeat-tick']);
  });
});
