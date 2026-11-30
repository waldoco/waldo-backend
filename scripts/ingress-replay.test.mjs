import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, replay, replayable } from './ingress-replay.mjs';

const letter = (owner, source, n) => ({ v: 1, trace_id: `trace${n}0000`, do_name: owner, source, dedupe_key: `${source}-${n}`, received_at: 1, payload: { account: 'conn-1', history_id: `${n}` } });
const store = {
  'deadletter/owner-a/1.json': letter('owner-a', 'gmail', 1),
  'deadletter/owner-a/2.json': letter('owner-a', 'gcal', 2),
  'deadletter/owner-b/3.json': letter('owner-b', 'gmail', 3),
  'deadletter/owner-b/4.json': letter('owner-a', 'gmail', 4),
  'deadletter/owner-b/5.json': 'not json',
};
const fakeApi = () => {
  const sent = [];
  return {
    sent,
    listKeys: async (prefix) => Object.keys(store).filter((key) => key.startsWith(prefix)),
    read: async (key) => (typeof store[key] === 'string' ? store[key] : JSON.stringify(store[key])),
    queueId: async () => 'queue-1',
    send: async (queueId, body) => { sent.push([queueId, body]); return true; },
  };
};

test('a dry run counts what it would replay and sends nothing', async () => {
  const api = fakeApi();
  const tally = await replay({ api, filter: { apply: false, owner: null, source: null } });
  assert.deepEqual(tally, { kept: 5, replay: 3, filtered: 0, malformed: 2, sent: 0, failed: 0, bySource: { gmail: 2, gcal: 1 } });
  assert.equal(api.sent.length, 0);
});

test('apply sends each matching letter unchanged; owner and source filters narrow it', async () => {
  const api = fakeApi();
  const tally = await replay({ api, filter: { apply: true, owner: 'owner-a', source: 'gmail' } });
  assert.deepEqual(tally, { kept: 2, replay: 1, filtered: 1, malformed: 0, sent: 1, failed: 0, bySource: { gmail: 1 } });
  assert.deepEqual(api.sent, [['queue-1', letter('owner-a', 'gmail', 1)]]);
});

test('a letter filed under another owner, or not an ingress message, is never replayed', () => {
  assert.equal(replayable('deadletter/owner-b/4.json', letter('owner-a', 'gmail', 4), {}), 'malformed');
  assert.equal(replayable('deadletter/owner-a/x.json', { ...letter('owner-a', 'gmail', 1), v: 2 }, {}), 'malformed');
  assert.equal(replayable('deadletter/owner-a/x.json', null, {}), 'malformed');
});

test('arguments are a closed set', () => {
  assert.deepEqual(parseArgs(['--owner', 'owner-a', '--source', 'gmail', '--apply']), { apply: true, owner: 'owner-a', source: 'gmail' });
  assert.deepEqual(parseArgs([]), { apply: false, owner: null, source: null });
  assert.throws(() => parseArgs(['--source', 'fax']), /invalid argument/);
  assert.throws(() => parseArgs(['--owner', '../x']), /invalid argument/);
  assert.throws(() => parseArgs(['--delete']), /invalid argument/);
});
