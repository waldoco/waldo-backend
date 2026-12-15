import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseJsonc } from './jsonc.mjs';
import { testWorkerConfig, testWorkerOrigin } from './test-worker-config.mjs';

const cfg = parseJsonc(readFileSync(new URL('../packages/runtime/wrangler.jsonc', import.meta.url), 'utf8'));
const staging = cfg.env.staging;
const ashish = testWorkerConfig(cfg, 'ashish'), shivansh = testWorkerConfig(cfg, 'shivansh');

test('a test worker runs staging code with staging bindings and switches', () => {
  assert.equal(ashish.name, 'waldo-runtime-test-ashish');
  assert.equal(ashish.main, staging.main);
  for (const key of ['durable_objects', 'migrations', 'assets', 'r2_buckets', 'ai', 'browser', 'compatibility_flags', 'limits', 'observability']) {
    assert.deepEqual(ashish[key], staging[key], key);
  }
  assert.equal(ashish.vars.WALDO_ENVIRONMENT, 'staging');
  assert.equal(ashish.vars.WALDO_MODEL_PROVIDER, staging.vars.WALDO_MODEL_PROVIDER);
  assert.equal(ashish.vars.WALDO_SWITCHES.CALENDAR_PLAN, staging.vars.WALDO_SWITCHES.CALENDAR_PLAN);
  assert.equal(Object.keys(ashish.vars.WALDO_SWITCHES).length, Object.keys(staging.vars.WALDO_SWITCHES).length);
});

test('a test worker takes no staging address, cron, channel or sending address', () => {
  for (const key of ['routes', 'triggers', 'send_email']) assert.equal(ashish[key], undefined, key);
  assert.equal(ashish.workers_dev, true);
  assert.equal(ashish.vars.WALDO_PUBLIC_ORIGIN, testWorkerOrigin('ashish'));
  assert.equal(ashish.vars.WALDO_OWNER_TELEGRAM_ID, '');
  assert.equal(ashish.vars.GMAIL_PUSH_PROJECT, '');
  for (const key of ['IMESSAGE_CONNECTOR_ENABLED', 'AGENT_MAIL_INBOUND', 'AGENT_MAIL_SEND']) assert.equal(ashish.vars.WALDO_SWITCHES[key], '0', key);
});

test('per-account resources are its own, apart from staging and from the other test worker', () => {
  const names = (c) => [...c.queues.producers.map(p => p.queue), ...c.queues.consumers.flatMap(q => [q.queue, q.dead_letter_queue].filter(Boolean)),
    ...c.workflows.map(w => w.name), ...c.vectorize.map(v => v.index_name), ...c.analytics_engine_datasets.map(d => d.dataset), ...c.ratelimits.map(l => l.namespace_id)];
  const stagingNames = new Set(names(staging)), shivanshNames = new Set(names(shivansh));
  for (const name of names(ashish)) {
    assert(!stagingNames.has(name), `${name} is staging's`);
    assert(!shivanshNames.has(name), `${name} is shared between test workers`);
  }
  assert.deepEqual(ashish.queues.consumers.map(c => c.dead_letter_queue), ['waldo-ingress-test-ashish-dlq', undefined]);
});

test('an unknown developer is refused', () => {
  assert.throws(() => testWorkerConfig(cfg, 'mallory'), /unknown test worker/);
});
