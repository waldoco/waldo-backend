import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STAGING_WORKER_URL, deployedWorker, edgeFreshness, edgeImportClosure, edgeFunctionCheck, importChanges, edgeFunctionFacts, evaluateProbe, functionSlugs, main, verdict, versionFacts } from './staging-gate.mjs';

const V1 = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';
const V3 = '33333333-3333-4333-8333-333333333333';
const deployment = (created_on, versions) => ({ id: created_on, created_on, author_email: 'owner@example.com', versions });

test('current deployment is the newest; rollback target is the newest earlier single version', () => {
  const list = [
    deployment('2026-10-12T00:00:00Z', [{ version_id: V2, percentage: 100 }]),
    deployment('2026-10-13T00:00:00Z', [{ version_id: V3, percentage: 100 }]),
    deployment('2026-10-11T00:00:00Z', [{ version_id: V1, percentage: 100 }]),
  ];
  assert.deepEqual(deployedWorker(list), { versions: [{ id: V3, percentage: 100 }], createdOn: '2026-10-13T00:00:00Z', rollbackTo: V2 });
});

test('a split deployment reports every version and skips its own versions as a rollback target', () => {
  const list = [
    deployment('2026-10-11T00:00:00Z', [{ version_id: V1, percentage: 100 }]),
    deployment('2026-10-12T00:00:00Z', [{ version_id: V2, percentage: 100 }]),
    deployment('2026-10-13T00:00:00Z', [{ version_id: V2, percentage: 90 }, { version_id: V3, percentage: 10 }]),
  ];
  const worker = deployedWorker(list);
  assert.deepEqual(worker.versions, [{ id: V2, percentage: 90 }, { id: V3, percentage: 10 }]);
  assert.equal(worker.rollbackTo, V1);
});

test('a single deployment has no rollback target; malformed output is rejected', () => {
  assert.equal(deployedWorker([deployment('2026-10-13T00:00:00Z', [{ version_id: V1, percentage: 100 }])]).rollbackTo, null);
  for (const bad of [[], {}, null, [{ created_on: 'x', versions: [{ version_id: 'not-a-uuid', percentage: 100 }] }]]) {
    assert.throws(() => deployedWorker(bad), /deployments_shape/);
  }
});

test('version facts carry only the id, stamped release and browser binding presence', () => {
  const version = {
    id: V3, metadata: { created_on: '2026-10-13T00:00:00Z', author_email: 'owner@example.com' },
    resources: { bindings: [
      { type: 'plain_text', name: 'WALDO_RELEASE', text: '929fd79' },
      { type: 'plain_text', name: 'WALDO_OWNER_TELEGRAM_ID', text: '123' },
      { type: 'secret_text', name: 'TELEGRAM_WEBHOOK_SECRET' },
      { type: 'browser', name: 'BROWSER' },
    ] },
  };
  assert.deepEqual(versionFacts(version), { id: V3, release: '929fd79', browser: true });
  assert.deepEqual(versionFacts({ id: V3, resources: { bindings: [] } }), { id: V3, release: null, browser: false });
  assert.throws(() => versionFacts({ id: V3 }), /version_shape/);
});

test('healthz passes only for a stamped release that matches the expected SHA', () => {
  const ok = { status: 200, body: { ok: true, release: '929fd79' } };
  assert.equal(evaluateProbe('healthz', ok).pass, true);
  assert.equal(evaluateProbe('healthz', ok, '929fd79a8c9289aaaaaaaaaaaaaaaaaaaaaaaaaa').pass, true);
  assert.equal(evaluateProbe('healthz', ok, 'a8c9289aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa').pass, false);
  assert.equal(evaluateProbe('healthz', { status: 200, body: { ok: true, release: 'unreleased' } }).pass, false);
  assert.equal(evaluateProbe('healthz', { status: 200, body: { ok: true, release: null } }).pass, false);
  assert.equal(evaluateProbe('healthz', { status: 503, body: null }).pass, false);
});

test('webhook ingress must refuse an unsigned call with 403, not 404 (unconfigured) or 2xx', () => {
  for (const name of ['telegram-unsigned', 'gmail-push-unsigned']) {
    assert.equal(evaluateProbe(name, { status: 403, body: null }).pass, true);
    for (const status of [200, 400, 404, 500]) assert.equal(evaluateProbe(name, { status, body: null }).pass, false);
  }
});

test('connector proxy refusal is accepted at the gateway or inside the function, nowhere else', () => {
  assert.equal(evaluateProbe('connector-proxy-unsigned', { status: 401, body: null }).pass, true);
  assert.equal(evaluateProbe('connector-proxy-unsigned', { status: 200, body: { error: { status: 401, message: 'unsigned proxy call' } } }).pass, true);
  assert.equal(evaluateProbe('connector-proxy-unsigned', { status: 200, body: { error: { status: 404, message: 'connector proxy is not configured' } } }).pass, false);
  assert.equal(evaluateProbe('connector-proxy-unsigned', { status: 200, body: { data: null } }).pass, false);
  assert.equal(evaluateProbe('connector-proxy-unsigned', { status: 502, body: null }).pass, false);
});

test('an unknown probe name is a programming error', () => {
  assert.throws(() => evaluateProbe('nope', { status: 200, body: null }), /unknown_probe/);
});

test('verdict: any FAIL fails, otherwise any UNAVAILABLE is incomplete', () => {
  assert.equal(verdict([{ result: 'PASS' }, { result: 'PASS' }]), 'PASS');
  assert.equal(verdict([{ result: 'PASS' }, { result: 'UNAVAILABLE' }]), 'INCOMPLETE');
  assert.equal(verdict([{ result: 'UNAVAILABLE' }, { result: 'FAIL' }]), 'FAIL');
  assert.equal(verdict([]), 'FAIL');
});

test('edge function facts keep only slug, version, status and JWT setting; a missing function is reported', () => {
  const list = [
    { id: 'x', slug: 'connector-proxy', name: 'connector-proxy', version: 42, status: 'ACTIVE', verify_jwt: false, updated_at: 1760400000000, ezbr_sha256: 'ab' },
    { id: 'y', slug: 'other', version: 1, status: 'ACTIVE', verify_jwt: true, updated_at: 1 },
  ];
  assert.deepEqual(edgeFunctionFacts(list, ['connector-proxy', 'mint-agent-jwt']), [
    { slug: 'connector-proxy', version: 42, status: 'ACTIVE', verifyJwt: false, updatedAt: '2025-10-14T00:00:00.000Z' },
    { slug: 'mint-agent-jwt', missing: true },
  ]);
  assert.throws(() => edgeFunctionFacts({}, ['connector-proxy']), /functions_shape/);
  assert.throws(() => edgeFunctionFacts([{ slug: 'connector-proxy', version: 'x' }], ['connector-proxy']), /functions_shape/);
});

test('without credentials the gate probes, prints only allow-listed fields and reports INCOMPLETE', async (t) => {
  const replies = {
    '/healthz': [200, { ok: true, release: '929fd79', secret: 'BODY-CANARY' }],
    '/telegram/webhook': [403, null],
    '/events/gmail': [403, null],
    '/functions/v1/connector-proxy': [200, { error: { status: 401, message: 'unsigned proxy call' } }],
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push([new URL(url).pathname, init.method, Object.keys(init.headers ?? {})]);
    const [status, body] = replies[new URL(url).pathname];
    return new Response(body ? JSON.stringify(body) : 'forbidden', { status });
  });
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  assert.equal(await main(['--expect-sha', '929fd79a8c9289'], {}), 2);
  assert.deepEqual(requests.map(([path, method]) => `${method} ${path}`), ['GET /healthz', 'POST /telegram/webhook', 'POST /events/gmail', 'POST /functions/v1/connector-proxy']);
  assert.ok(requests.every(([, , headers]) => headers.every((h) => h === 'content-type')), 'probes carry no credential header');
  assert.deepEqual(lines.filter((l) => /^(PASS|FAIL|UNAVAILABLE) /.test(l)).map((l) => l.split(' |')[0]), [
    'PASS healthz', 'PASS telegram-unsigned', 'PASS gmail-push-unsigned', 'PASS connector-proxy-unsigned', 'UNAVAILABLE worker-version', 'UNAVAILABLE supabase',
  ]);
  assert.ok(!lines.join('\n').includes('BODY-CANARY'));
  assert.equal(lines.at(-1), 'GATE INCOMPLETE');
});

test('an invalid expected SHA is refused before any probe', async () => {
  await assert.rejects(main(['--expect-sha', 'main'], {}), /expect_sha_invalid/);
});

test('the function-level refusal counts only on HTTP 200', () => {
  const inner = { error: { status: 401, message: 'unsigned proxy call' } };
  for (const status of [201, 403, 500, 502]) assert.equal(evaluateProbe('connector-proxy-unsigned', { status, body: inner }).pass, false, String(status));
});

test('--expect-sha without a value is refused, not treated as absent', async () => {
  await assert.rejects(main(['--expect-sha'], {}), /expect_sha_invalid/);
});

test('edge functions to check are the deployable directories, not _shared helpers', () => {
  assert.deepEqual(functionSlugs([{ name: '_shared', dir: true }, { name: 'connector-proxy', dir: true }, { name: 'README.md', dir: false }, { name: 'a-fn', dir: true }]), ['a-fn', 'connector-proxy']);
});

test('a function kept undeployed passes only while it is absent; every other function must be deployed and active', () => {
  const live = { version: 3, status: 'ACTIVE', verifyJwt: false, updatedAt: '2026-10-24T00:00:00.000Z' };
  assert.deepEqual(edgeFunctionCheck({ slug: 'mint-agent-jwt', missing: true }), ['PASS', 'not deployed, on purpose']);
  assert.deepEqual(edgeFunctionCheck({ slug: 'mint-agent-jwt', ...live }), ['FAIL', 'version 3 ACTIVE deployed, but it must stay undeployed']);
  assert.deepEqual(edgeFunctionCheck({ slug: 'connector-proxy', missing: true }), ['FAIL', 'not deployed']);
  assert.deepEqual(edgeFunctionCheck({ slug: 'connector-proxy', ...live }), ['PASS', 'version 3 ACTIVE verify_jwt false updated 2026-10-24T00:00:00.000Z']);
  assert.equal(edgeFunctionCheck({ slug: 'connector-proxy', ...live, status: 'THROTTLED' })[0], 'FAIL');
});

test('the staging target constants are shared with the probe suite and migration preflight', async () => {
  const preflight = await import('./staging-migration-preflight.mjs');
  assert.equal(preflight.STAGING_PROJECT, 'togdshayyxycitzckpqv');
  assert.match(readFileSync(new URL('./probe-staging.mjs', import.meta.url), 'utf8'), /import \{ STAGING_WORKER_URL \} from '\.\/staging-gate\.mjs'/);
  const { parseJsonc } = await import('./jsonc.mjs');
  const staging = parseJsonc(readFileSync(new URL('../packages/runtime/wrangler.jsonc', import.meta.url), 'utf8')).env.staging.vars.WALDO_PUBLIC_ORIGIN;
  assert.equal(STAGING_WORKER_URL, staging, 'the gate probes the origin the staging Worker issues, from one config value');
  assert.equal(new URL(STAGING_WORKER_URL).origin, STAGING_WORKER_URL);
  assert.match(readFileSync(new URL('../packages/runtime/scripts/staging-sweep.mjs', import.meta.url), 'utf8'), /import \{ STAGING_WORKER_URL \} from '\.\.\/\.\.\/\.\.\/scripts\/staging-gate\.mjs'/);
});

test('deploy-staging runs the gate after every deploy and as a read-only operation', async () => {
  const { parse } = await import('yaml');
  const workflow = parse(readFileSync(new URL('../.github/workflows/deploy-staging.yml', import.meta.url), 'utf8'));
  assert.ok(workflow.on.workflow_dispatch.inputs.operation.options.includes('gate'));
  const deploySteps = workflow.jobs.deploy.steps;
  assert.equal(deploySteps.at(-1).run, 'node scripts/staging-gate.mjs --expect-sha "$GITHUB_SHA"');
  assert.equal(deploySteps.at(-1).if, undefined, 'the gate runs only when the deploy step succeeded');
  const gate = workflow.jobs.gate;
  assert.equal(gate.if, "inputs.operation == 'gate'");
  assert.ok(!gate.steps.some((s) => /wrangler|deploy-runtime|staging-rollback\.sh|supabase |db push/.test(s.run ?? '')));
  assert.ok(!gate.steps.some((s) => (s.run ?? '').includes('${{')), 'inputs reach run: only through env');
});

const stubProbes = (t, releases) => {
  let healthz = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname;
    if (path === '/healthz') return Response.json({ ok: true, release: releases[Math.min(healthz++, releases.length - 1)] });
    if (path === '/functions/v1/connector-proxy') return Response.json({ error: { status: 401, message: 'unsigned proxy call' } });
    return new Response('forbidden', { status: 403 });
  });
  t.mock.method(console, 'log', () => {});
  return () => healthz;
};

test('healthz waits for the expected release to propagate: up to 3 tries, 10 s apart', async (t) => {
  const tries = stubProbes(t, ['a8c9289', 'a8c9289', '929fd79']);
  const waits = [];
  assert.equal(await main(['--expect-sha', '929fd79a8c9289'], {}, async (ms) => { waits.push(ms); }), 2);
  assert.equal(tries(), 3);
  assert.deepEqual(waits, [10000, 10000]);
});

test('healthz fails after 3 tries of a stale release, and never retries without an expected SHA', async (t) => {
  const tries = stubProbes(t, ['a8c9289']);
  const waits = [];
  assert.equal(await main(['--expect-sha', '929fd79a8c9289'], {}, async (ms) => { waits.push(ms); }), 1);
  assert.equal(tries(), 3);
  assert.equal(waits.length, 2);
  const untargeted = stubProbes(t, ['unreleased']);
  assert.equal(await main([], {}, async () => { throw new Error('must not wait'); }), 1);
  assert.equal(untargeted(), 1);
});

test('an edge function\'s import closure follows relative .ts imports and stays inside the repo', () => {
  const files = edgeImportClosure('connector-proxy');
  assert.ok(files.includes('supabase/functions/connector-proxy/index.ts'));
  assert.ok(files.includes('packages/runtime/src/connectors/google.ts'));
  assert.ok(files.every((file) => !file.startsWith('..') && file.endsWith('.ts')));
});

test('an edge function is stale when code it imports differs from the branch at its deploy', () => {
  const deployed = { updatedAt: '2026-11-05T08:35:26.073Z' };
  assert.deepEqual(edgeFreshness(deployed, { files: ['packages/runtime/src/connectors/google.ts'] }),
    ['FAIL', '1 imported file(s) differ from the branch at the edge deploy 2026-11-05T08:35:26.073Z (packages/runtime/src/connectors/google.ts): redeploy it from this SHA']);
  assert.deepEqual(edgeFreshness(deployed, { files: [] }), ['PASS', 'imported code unchanged since the edge deploy 2026-11-05T08:35:26.073Z']);
  assert.equal(edgeFreshness(deployed, { shallow: true })[0], 'UNAVAILABLE');
  assert.equal(edgeFreshness({ missing: true }, { files: ['x'] }), null);
});

test('the 5 November connector-proxy would have failed against this checkout; the redeployed one passes', () => {
  const closure = edgeImportClosure('connector-proxy');
  assert.equal(edgeFreshness({ updatedAt: '2026-11-05T08:35:26.073Z' }, importChanges(closure, '2026-11-05T08:35:26.073Z'))[0], 'FAIL');
  assert.deepEqual(importChanges([], '2026-11-05T08:35:26.073Z'), { files: [] });
});
