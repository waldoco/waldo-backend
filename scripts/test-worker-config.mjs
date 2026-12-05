#!/usr/bin/env node
// A developer's test Worker: staging's own config, rebuilt on every deploy so it can never drift from staging, with what
// must not be shared moved aside. It runs the same entry, switches and bindings as staging, and shares staging's Supabase
// project (sign-in, owner directory, health plane) and artifact bucket. Its Durable Objects are its own, so an owner
// starts with a fresh chat and memory there. It takes no chat channel (Telegram, WhatsApp, Photon, Gmail push and Waldo's
// own mail each deliver to one address, which stays staging), runs no cron (staging's daily sweep already covers the
// shared database), and has its own queues, workflow, recall index, counters and rate limits, because each of those is
// one per account or would mix with staging's.
// Usage: node scripts/test-worker-config.mjs <who>   writes packages/runtime/wrangler.test-<who>.jsonc (git-ignored)
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from './jsonc.mjs';

export const TEST_WORKERS = { ashish: 0, shivansh: 1 };
export const WORKERS_DEV_SUBDOMAIN = 'piyushfulper3210';
// The account staging runs on. Named in the config so a developer signed in to several accounts cannot deploy elsewhere.
export const STAGING_ACCOUNT_ID = '31680869a0e27d263df99818ceca94fb';
export const testWorkerName = (who) => `waldo-runtime-test-${who}`;
export const testWorkerOrigin = (who) => `https://${testWorkerName(who)}.${WORKERS_DEV_SUBDOMAIN}.workers.dev`;
export const testWorkerResources = (who) => ({
  queue: `waldo-ingress-test-${who}`,
  deadLetterQueue: `waldo-ingress-test-${who}-dlq`,
  workflow: `waldo-backfill-test-${who}`,
  recallIndex: `waldo-recall-test-${who}`,
  dataset: `waldo_ingress_test_${who}`,
});

// Vars a test Worker sets for itself. WALDO_ENVIRONMENT stays "staging": the runtime turns staging's browser and
// diagnostics on by that name, and a test Worker must behave as staging does. Its traces are told apart by release,
// which the deploy wrapper stamps test-<who>-<sha>.
const OWN_VARS = (who) => ({
  WALDO_PUBLIC_ORIGIN: testWorkerOrigin(who),
  WALDO_OWNER_DO_NAMESPACE: '',
  WALDO_OWNER_TELEGRAM_ID: '',
  GMAIL_PUSH_PROJECT: '',
});
const OWN_SWITCHES = { IMESSAGE_CONNECTOR_ENABLED: '0', AGENT_MAIL_INBOUND: '0', AGENT_MAIL_SEND: '0' };
// Staging-only: its address, its cron, and Waldo's sending address.
const DROPPED = ['name', 'routes', 'triggers', 'send_email'];

export const testWorkerConfig = (cfg, who) => {
  if (!(who in TEST_WORKERS)) throw new Error(`unknown test worker "${who}"; one of: ${Object.keys(TEST_WORKERS).join(', ')}`);
  const staging = cfg?.env?.staging;
  if (!staging?.vars?.WALDO_SWITCHES) throw new Error('wrangler.jsonc has no env.staging to copy');
  const own = structuredClone(staging);
  for (const key of DROPPED) delete own[key];
  const r = testWorkerResources(who), slot = TEST_WORKERS[who];
  const queues = staging.queues ? {
    producers: staging.queues.producers.map(p => ({ ...p, queue: r.queue })),
    consumers: staging.queues.consumers.map(c => c.queue.endsWith('-dlq')
      ? { ...c, queue: r.deadLetterQueue }
      : { ...c, queue: r.queue, ...(c.dead_letter_queue ? { dead_letter_queue: r.deadLetterQueue } : {}) }),
  } : undefined;
  return {
    name: testWorkerName(who),
    account_id: STAGING_ACCOUNT_ID,
    compatibility_date: cfg.compatibility_date,
    ...own,
    workers_dev: true,
    vars: { ...own.vars, ...OWN_VARS(who), WALDO_SWITCHES: { ...own.vars.WALDO_SWITCHES, ...OWN_SWITCHES } },
    // Rate limit namespaces are per account: a test Worker counts on its own, away from staging's 1001/1002.
    ratelimits: own.ratelimits.map((limit, i) => ({ ...limit, namespace_id: String(2001 + slot * 10 + i) })),
    ...(queues ? { queues } : {}),
    ...(own.workflows ? { workflows: own.workflows.map(w => ({ ...w, name: r.workflow })) } : {}),
    ...(own.vectorize ? { vectorize: own.vectorize.map(v => ({ ...v, index_name: r.recallIndex })) } : {}),
    ...(own.analytics_engine_datasets ? { analytics_engine_datasets: own.analytics_engine_datasets.map(d => ({ ...d, dataset: r.dataset })) } : {}),
  };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const who = process.argv[2];
  const root = fileURLToPath(new URL('..', import.meta.url));
  const cfg = parseJsonc(readFileSync(`${root}packages/runtime/wrangler.jsonc`, 'utf8'));
  const out = `${root}packages/runtime/wrangler.test-${who}.jsonc`;
  writeFileSync(out, `${JSON.stringify(testWorkerConfig(cfg, who), null, 2)}\n`);
  console.log(out);
}
