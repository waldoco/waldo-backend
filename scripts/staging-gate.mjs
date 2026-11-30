#!/usr/bin/env node
// Read-only staging deploy gate: what is deployed, is it healthy, how to roll back.
// Smoke probes need no credential and only exercise refusal paths. Identity reads use the
// existing staging secrets when present and are reported UNAVAILABLE when not. Nothing here
// deploys, rolls back or writes; only allow-listed fields are printed, never response bodies.
//   node scripts/staging-gate.mjs [--expect-sha <7-40 hex>]
// Optional env: CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID (Worker), SUPABASE_ACCESS_TOKEN (edge functions, migrations).
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareHistory, localManifest, readHistory, STAGING_PROJECT as PROJECT } from './staging-migration-preflight.mjs';
import { parseJsonc } from './jsonc.mjs';

// The origin the staging Worker issues its links and callbacks on (WALDO_PUBLIC_ORIGIN), so the gate probes that host.
export const STAGING_WORKER_URL = parseJsonc(readFileSync(new URL('../packages/runtime/wrangler.jsonc', import.meta.url), 'utf8')).env.staging.vars.WALDO_PUBLIC_ORIGIN;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{7,40}$/;

export function deployedWorker(list) {
  const valid = Array.isArray(list) && list.length > 0 && list.every((d) => typeof d?.created_on === 'string'
    && Array.isArray(d.versions) && d.versions.length > 0
    && d.versions.every((v) => UUID.test(v?.version_id) && Number.isFinite(v.percentage)));
  if (!valid) throw new Error('deployments_shape');
  const ordered = [...list].sort((a, b) => b.created_on.localeCompare(a.created_on));
  const [current, ...earlier] = ordered;
  const live = new Set(current.versions.map((v) => v.version_id));
  const target = earlier.find((d) => d.versions.length === 1 && !live.has(d.versions[0].version_id));
  return {
    versions: current.versions.map((v) => ({ id: v.version_id, percentage: v.percentage })),
    createdOn: current.created_on,
    rollbackTo: target?.versions[0].version_id ?? null,
  };
}

export function versionFacts(version) {
  if (!UUID.test(version?.id) || !Array.isArray(version.resources?.bindings)) throw new Error('version_shape');
  const { bindings } = version.resources;
  const release = bindings.find((b) => b.type === 'plain_text' && b.name === 'WALDO_RELEASE')?.text;
  return { id: version.id, release: typeof release === 'string' ? release : null, browser: bindings.some((b) => b.type === 'browser' && b.name === 'BROWSER') };
}

// Supabase skips underscore-prefixed function directories (shared helpers); so does this.
export function functionSlugs(entries) {
  return entries.filter((e) => e.dir && !e.name.startsWith('_')).map((e) => e.name).sort();
}

export function edgeFunctionFacts(list, slugs) {
  if (!Array.isArray(list)) throw new Error('functions_shape');
  return slugs.map((slug) => {
    const fn = list.find((f) => f?.slug === slug);
    if (!fn) return { slug, missing: true };
    if (!Number.isInteger(fn.version) || typeof fn.status !== 'string' || !Number.isFinite(fn.updated_at)) throw new Error('functions_shape');
    return { slug, version: fn.version, status: fn.status, verifyJwt: fn.verify_jwt === true, updatedAt: new Date(fn.updated_at).toISOString() };
  });
}

// The ADR-0066 proof issuer is pinned to the spike project and throws on any other SUPABASE_URL, and nothing
// consumes it, so it stays off staging (docs/ops/PRODUCTION_ALPHA_RUNBOOK_2026-10-22.md). Deployed, it fails.
const KEPT_UNDEPLOYED = new Set(['mint-agent-jwt']);

export function edgeFunctionCheck(f) {
  const facts = f.missing ? null : `version ${f.version} ${f.status}`;
  if (KEPT_UNDEPLOYED.has(f.slug)) return facts ? ['FAIL', `${facts} deployed, but it must stay undeployed`] : ['PASS', 'not deployed, on purpose'];
  if (!facts) return ['FAIL', 'not deployed'];
  return [f.status === 'ACTIVE' ? 'PASS' : 'FAIL', `${facts} verify_jwt ${f.verifyJwt} updated ${f.updatedAt}`];
}

// An edge function bundles the runtime files it imports at its own deploy, so a Worker deploy does not update them. When any
// of them changed on this branch after the edge was deployed, the edge serves older code than the Worker calls (the
// 30 November connector-proxy refused the Worker's new Gmail read as an unknown operation).
const REPO = fileURLToPath(new URL('..', import.meta.url));
export function edgeImportClosure(slug) {
  const seen = new Set(), queue = [join('supabase/functions', slug, 'index.ts')];
  while (queue.length) {
    const file = normalize(queue.pop());
    if (seen.has(file) || file.startsWith('..') || !existsSync(join(REPO, file))) continue;
    seen.add(file);
    for (const [, spec] of readFileSync(join(REPO, file), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+\.ts)['"]/g)) queue.push(join(dirname(file), spec));
  }
  return [...seen].map((file) => relative('.', file)).sort();
}
const git = (args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' }).trim();
// The branch as it stood when the edge was deployed, against this checkout: which imported files differ. Content, not
// dates, so a merge that only moved history does not count. A shallow clone cannot see the older commit.
export function importChanges(files, updatedAt) {
  if (!files.length) return { files: [] };
  if (git(['rev-parse', '--is-shallow-repository']) === 'true') return { shallow: true };
  const base = git(['rev-list', '-1', '--first-parent', `--before=${updatedAt}`, 'HEAD']);
  if (!base) return { shallow: true };
  return { files: git(['diff', '--name-only', base, 'HEAD', '--', ...files]).split('\n').filter(Boolean) };
}
export function edgeFreshness(f, changes) {
  if (f.missing) return null;
  if (changes.shallow) return ['UNAVAILABLE', 'needs full git history to compare'];
  return changes.files.length
    ? ['FAIL', `${changes.files.length} imported file(s) differ from the branch at the edge deploy ${f.updatedAt} (${changes.files.slice(0, 3).join(', ')}): redeploy it from this SHA`]
    : ['PASS', `imported code unchanged since the edge deploy ${f.updatedAt}`];
}

const sameSha = (a, b) => SHA.test(a) && SHA.test(b) && (a.startsWith(b) || b.startsWith(a));
const EXPECTATIONS = {
  healthz: ({ status, body }, expectSha) => {
    const release = typeof body?.release === 'string' ? body.release : null;
    const pass = status === 200 && body?.ok === true && SHA.test(release ?? '') && (!expectSha || sameSha(release, expectSha));
    return { pass, observed: `${status} release ${SHA.test(release ?? '') ? release : 'unstamped'}` };
  },
  'telegram-unsigned': ({ status }) => ({ pass: status === 403, observed: String(status) }),
  'gmail-push-unsigned': ({ status }) => ({ pass: status === 403, observed: String(status) }),
  // The gateway refuses with 401 when JWT verification is on; otherwise the function itself
  // answers 200 carrying its own 401 refusal.
  'connector-proxy-unsigned': ({ status, body }) => {
    const inner = body?.error?.status === 401 && body.error.message === 'unsigned proxy call';
    return { pass: status === 401 || (status === 200 && inner), observed: status === 200 ? `200 inner ${body?.error?.status ?? 'none'}` : String(status) };
  },
};

export function evaluateProbe(name, response, expectSha) {
  const expectation = EXPECTATIONS[name];
  if (!expectation) throw new Error('unknown_probe');
  return expectation(response, expectSha);
}

export function verdict(checks) {
  if (!checks.length || checks.some((c) => c.result === 'FAIL')) return 'FAIL';
  return checks.some((c) => c.result === 'UNAVAILABLE') ? 'INCOMPLETE' : 'PASS';
}

const probe = async (url, init) => {
  const response = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  return { status: response.status, body };
};

const wrangler = (args) => {
  try {
    return JSON.parse(execFileSync('npx', ['--no-install', 'wrangler', ...args, '--env', 'staging', '--json'], {
      cwd: fileURLToPath(new URL('../packages/runtime/', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000,
    }));
  } catch { throw new Error(`wrangler_${args[0]}_failed`); }
};

const supabaseFunctions = async (token) => {
  const response = await fetch(`https://api.supabase.com/v1/projects/${PROJECT}/functions`, {
    method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`functions_http_${response.status}`);
  return response.json();
};

const reason = (error) => (/^[a-z0-9_]+$/.test(error?.message) ? error.message : 'unexpected_error');

// A fresh deploy can take a few seconds to reach every edge; only a pinned release is retried.
const HEALTHZ_TRIES = 3;
const HEALTHZ_WAIT_MS = 10000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function main(argv = process.argv.slice(2), env = process.env, wait = sleep) {
  const at = argv.indexOf('--expect-sha');
  const expectSha = at >= 0 ? argv[at + 1] : '';
  if (at >= 0 && !SHA.test(expectSha ?? '')) throw new Error('expect_sha_invalid');
  const checks = [];
  const record = (name, result, observed) => {
    checks.push({ name, result });
    console.log(`${result} ${name} | ${observed}`);
  };

  console.log('== Is it healthy? (unauthenticated, refusal paths only)');
  const probes = [
    ['healthz', `${STAGING_WORKER_URL}/healthz`, { method: 'GET' }],
    ['telegram-unsigned', `${STAGING_WORKER_URL}/telegram/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
    ['gmail-push-unsigned', `${STAGING_WORKER_URL}/events/gmail`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
    ['connector-proxy-unsigned', `https://${PROJECT}.supabase.co/functions/v1/connector-proxy`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }],
  ];
  let release = null;
  for (const [name, url, init] of probes) {
    const tries = name === 'healthz' && expectSha ? HEALTHZ_TRIES : 1;
    for (let attempt = 1; ; attempt += 1) {
      let outcome;
      try {
        const response = await probe(url, init);
        outcome = evaluateProbe(name, response, expectSha);
        if (name === 'healthz' && outcome.pass) release = response.body.release;
      } catch (error) { outcome = { pass: false, observed: `unreachable ${error?.name ?? 'error'}` }; }
      if (outcome.pass || attempt === tries) {
        record(name, outcome.pass ? 'PASS' : 'FAIL', tries > 1 ? `${outcome.observed} (try ${attempt}/${tries})` : outcome.observed);
        break;
      }
      await wait(HEALTHZ_WAIT_MS);
    }
  }

  console.log('== What is deployed?');
  let worker = null;
  if (env.CLOUDFLARE_API_TOKEN && env.CLOUDFLARE_ACCOUNT_ID) {
    try {
      worker = deployedWorker(wrangler(['deployments', 'list']));
      const facts = worker.versions.map((v) => ({ ...versionFacts(wrangler(['versions', 'view', v.id])), percentage: v.percentage }));
      for (const f of facts) record('worker-version', SHA.test(f.release ?? '') ? 'PASS' : 'FAIL', `${f.id} ${f.percentage}% release ${f.release ?? 'none'} deployed ${worker.createdOn}`);
      record('browser-binding', facts.every((f) => f.browser) ? 'PASS' : 'FAIL', facts.map((f) => `${f.id} ${f.browser ? 'present' : 'absent'}`).join(', '));
      if (facts.length === 1 && release) record('healthz-matches-version', sameSha(release, facts[0].release ?? '') ? 'PASS' : 'FAIL', `healthz ${release} version ${facts[0].release ?? 'none'}`);
    } catch (error) { record('worker-version', 'FAIL', reason(error)); }
  } else record('worker-version', 'UNAVAILABLE', 'CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID not set');

  if (env.SUPABASE_ACCESS_TOKEN) {
    const slugs = functionSlugs(readdirSync(new URL('../supabase/functions/', import.meta.url), { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory() })));
    try {
      for (const f of edgeFunctionFacts(await supabaseFunctions(env.SUPABASE_ACCESS_TOKEN), slugs)) {
        record(`edge-function ${f.slug}`, ...edgeFunctionCheck(f));
        const fresh = KEPT_UNDEPLOYED.has(f.slug) ? null : edgeFreshness(f, importChanges(edgeImportClosure(f.slug), f.updatedAt));
        if (fresh) record(`edge-fresh ${f.slug}`, ...fresh);
      }
    } catch (error) { record('edge-functions', 'FAIL', reason(error)); }
    try {
      const { appliedVersions, pending } = compareHistory(localManifest(new URL('../supabase/migrations/', import.meta.url)), await readHistory(env.SUPABASE_ACCESS_TOKEN, PROJECT));
      record('migrations', 'PASS', `last applied ${appliedVersions.at(-1) ?? 'none'}, ${pending.length} pending against this checkout`);
    } catch (error) { record('migrations', 'FAIL', reason(error)); }
  } else record('supabase', 'UNAVAILABLE', 'SUPABASE_ACCESS_TOKEN not set');

  console.log('== How do we roll back? (printed only, never run here)');
  const target = worker?.rollbackTo ?? '<previous-version-id from: npx wrangler deployments list --env staging>';
  console.log(`Worker: scripts/staging-rollback.sh ${target} --confirm ${target} --message '<reason>'`);
  console.log('Edge function: redeploy it from the previous reviewed SHA; Supabase keeps no restorable prior version.');
  console.log('Migrations: forward-only. Write a new reviewed migration; see docs/ops/REVIEWED_STAGING_MIGRATION_ROUTE.md.');

  const result = verdict(checks);
  console.log(`GATE ${result}`);
  return result === 'PASS' ? 0 : result === 'INCOMPLETE' ? 2 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => { console.error(`GATE FAIL ${reason(error)}`); process.exitCode = 1; });
}
