import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { BINDING_BUDGET, checkConfig, checkMigrationSwitches, checkSources, MIGRATION_SWITCHES, runbookSecretNames } from '../guards/guard-switches-binding.mjs';
import { parseJsonc } from '../jsonc.mjs';
import { flatConfig } from '../wrangler-vars.mjs';

const root = new URL('../../', import.meta.url);
const config = parseJsonc(readFileSync(new URL('packages/runtime/wrangler.jsonc', root), 'utf8'));
const secrets = runbookSecretNames(readFileSync(new URL('docs/ops/PRODUCTION_ALPHA_RUNBOOK_2026-10-22.md', root), 'utf8'));
const clone = () => structuredClone(config);

test('the runbook names the deployed secrets, an upper bound on what Cloudflare counts', () => {
  assert.ok(secrets.length >= 32, `${secrets.length} names`);
  assert.ok(secrets.includes('OPENAI_API_KEY') && secrets.includes('WEATHERKIT_PRIVATE_KEY') && secrets.includes('TWILIO_AUTH_TOKEN'));
  assert.deepEqual(runbookSecretNames('### 1.3 Worker secrets\n\nno table\n### 1.4'), []);
});

test('the config as it stands passes, and every switch is flat-equal to what the Worker reads', () => {
  assert.deepEqual(checkConfig(config, secrets).bad, []);
});

test('the 1808c6ed shape, every switch its own var, fails on the binding count and on the flat vars', () => {
  const { bad } = checkConfig(flatConfig(config), secrets);
  assert.ok(bad.some((line) => line.includes(`over ${BINDING_BUDGET}`)), bad.join('\n'));
  assert.ok(bad.some((line) => line.includes('var "DEVICE_WEATHER" must go in WALDO_SWITCHES')), bad.join('\n'));
});

test('a new flat var, a non-string switch, a name in both places, an oversized object or no runbook names each fail', () => {
  const cases = [
    [(c) => { c.env.staging.vars.NEW_SWITCH = '1'; }, 'var "NEW_SWITCH" must go in WALDO_SWITCHES'],
    [(c) => { c.vars.WALDO_SWITCHES.DEVICE_PLACE = 1; }, 'WALDO_SWITCHES.DEVICE_PLACE must be a string'],
    [(c) => { c.vars.WALDO_SWITCHES.WALDO_ENVIRONMENT = 'staging'; }, '"WALDO_ENVIRONMENT" is declared both flat and in WALDO_SWITCHES'],
    [(c) => { c.env.staging.vars.WALDO_SWITCHES.FILLER = 'x'.repeat(5000); }, 'bytes, over'],
    [(c) => { delete c.env.staging.vars.WALDO_SWITCHES; }, 'staging: WALDO_SWITCHES must be an object'],
  ];
  for (const [mutate, expected] of cases) {
    const c = clone();
    mutate(c);
    const { bad } = checkConfig(c, secrets);
    assert.ok(bad.some((line) => line.includes(expected)), `${expected}:\n${bad.join('\n')}`);
  }
  assert.ok(checkConfig(config, []).bad.some((line) => line.includes('no secret names')));
});

const doClass = (superArgs) => `import { DurableObject } from 'cloudflare:workers';
export class SomeDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) { super(${superArgs}); }
}`;

test('a Durable Object or entrypoint that does not flatten its env, or any other way around the seam, fails', () => {
  assert.deepEqual(checkSources([{ path: 'src/some-do.ts', text: doClass('ctx, withSwitches(env)') }]), []);
  assert.match(checkSources([{ path: 'src/some-do.ts', text: doClass('ctx, env') }]).join(), /class SomeDO must call super\(ctx, withSwitches\(env\)\)/);
  assert.match(checkSources([{ path: 'src/some-do.ts', text: 'export class Quiet extends DurableObject<Env> {}' }]).join(), /class Quiet must call/);
  assert.match(checkSources([{ path: 'src/w.ts', text: 'export class W extends WorkerEntrypoint<Env> { constructor(c, e) { super(c, e); } }' }]).join(), /class W must call/);
  assert.deepEqual(checkSources([{ path: 'src/retired-durable-objects.ts', text: 'export class TracerDO extends DurableObject<Env> {}' }]), []);
  assert.match(checkSources([{ path: 'src/a.ts', text: "import { env as bindings } from 'cloudflare:workers';" }]).join(), /imports env from cloudflare:workers/);
  assert.match(checkSources([{ path: 'src/a.ts', text: 'const on = process.env.DEVICE_PLACE;' }]).join(), /reads process.env/);
  assert.deepEqual(checkSources([{ path: 'src/cli/local-chat.ts', text: 'const key = process.env.OPENAI_API_KEY;' }]), []);
});

test('every handler of the Worker\'s default export flattens its env', () => {
  const ok = 'export default { fetch: (r, env, c) => worker.fetch(r, withSwitches(env), c), email: (m, env) => worker.email(m, withSwitches(env)) } satisfies ExportedHandler<Env>;';
  assert.deepEqual(checkSources([{ path: 'src/index.ts', text: ok }]), []);
  assert.match(checkSources([{ path: 'src/index.ts', text: 'export default { ...worker, fetch: (r, env) => worker.fetch(r, withSwitches(env)) };' }]).join(), /default export entry "\.\.\.worker"/);
  assert.match(checkSources([{ path: 'src/index.ts', text: 'export default { scheduled: (c, env, x) => worker.scheduled(c, env, x) };' }]).join(), /handler scheduled must take env and pass withSwitches/);
  assert.match(checkSources([{ path: 'src/index.ts', text: 'export default { fetch: (r, env, c) => { oauthStateSecret(env); return worker.fetch(r, withSwitches(env), c); } };' }]).join(), /handler fetch uses env other than as withSwitches\(env\)/);
  assert.match(checkSources([{ path: 'src/index.ts', text: 'export default { fetch: (r, env, c) => env.DEVICE_PLACE === "1" ? worker.fetch(r, withSwitches(env), c) : none };' }]).join(), /handler fetch uses env other than/);
});

// Moving the switches into WALDO_SWITCHES changed no var the Worker reads: every name 1808c6ed (the last config before the
// move) declared is still declared in the same environment with the same value, except the values named in CHANGED_SINCE,
// which a later change set on purpose, and the names in REMOVED_SINCE, which a later change removed on purpose and which
// must then be absent from every environment.
const BEFORE_MOVE = '1808c6ed83c9d84be2b4ae36ad05e9d27343b772';
const CHANGED_SINCE = {
  production: { MEDICATIONS: '1', WALDO_TOOL_LOADER: 'harness' },
  staging: { OPEN_SIGNUP: '1', PHONE_SMS_VERIFY: '1', WHATSAPP_REENGAGE_TEMPLATE: 'waldo_update_ready', WHATSAPP_REENGAGE_TEMPLATE_LANGUAGE: 'en', MEDICATIONS: '1',
    WHATSAPP_PROACTIVE_TEMPLATE: 'waldo_proactive_update', WHATSAPP_PROACTIVE_TEMPLATE_LANGUAGE: 'en', WALDO_IMESSAGE_PROGRESS: '1', HEALTH_FORM_CURVE: '1' },
};
// Open sign-up has no join cap (owner ruling, 27 Nov 2026): the Worker no longer reads either cap. The daily count and gap of
// Waldo's own unasked messages were never read after the 27 Nov ruling, and were removed. Memory selection went with turn
// recall (stream E5). Waldo's own look went with the general wake (stream E1). The daytime memory pass, and the update sweep's, meeting prep's and triage's switches went with the update sweep. Night is information for every owner, and the interrupt book's holds and owner limits went (stream E1/E4). The day cards' own switches went with the card writer. The spend ceilings folded into the one hard stop. The behavior prompt
// has one version, so its switch went with version 1. The health-protocols skill is on every run, so HEALTH_ACTIONS went. The owner profile view went with the pinned blocks it stood in for.
// The one loop is the only path, so the switches it always brings on (switches.ts) are no longer config (WALDO_TASK_PICKUP,
// added after the move, is in the list below).
const REMOVED_SINCE = ['HEALTH_SOLO_NOTICE', 'WALDO_TOOL_SEARCH', 'WALDO_LIGHT_CHAT', 'WALDO_SECOND_MESSAGE', 'WALDO_ASYNC_TOOLS', 'CAPACITY_PLAN', 'TOMORROW_TODAY', 'CAPACITY_BUDGET', 'PROACTIVE_ACT_AHEAD', 'WAKE_BRIEF_TURNS_PER_DAY', 'BRIEF_DAY_PLAN', 'PROACTIVE_GATE', 'PROACTIVE_URGENT_PER_DAY', 'OPEN_SIGNUP_DAILY_CAP', 'OPEN_SIGNUP_TOTAL_CAP', 'PROACTIVE_INTERRUPTS_PER_DAY', 'PROACTIVE_GAP_MIN', 'MEMORY_SELECTION', 'PROACTIVE_INTERVENTIONS', 'WELCOME_V2', 'PROACTIVE_REVIEW_EVERY_MIN', 'MEMORY_DAYTIME_CONSOLIDATOR', 'GOOGLE_REALTIME_TRIAGE', 'PREP_PUSH_NAMES', 'UPDATE_PUSH_NAMES', 'CALENDAR_GROUNDED_PREP', 'OPEN_SIGNUP_SPEND_CEILING_USD', 'WALDO_PROMPT_V2', 'HEALTH_ACTIONS', 'OWNER_PROFILE'];
test('the move kept every var the Worker reads, by name and value, in both environments', (t) => {
  const old = spawnSync('git', ['show', `${BEFORE_MOVE}:packages/runtime/wrangler.jsonc`], { cwd: root, encoding: 'utf8' });
  if (old.status !== 0) { t.skip(`${BEFORE_MOVE} is not in this clone's history`); return; }
  const before = parseJsonc(old.stdout), now = flatConfig(config);
  assert.equal(Object.keys(before.vars).length, 109);
  for (const [label, was, is] of [['production', before.vars, now.vars], ['staging', before.env.staging.vars, now.env.staging.vars], ['previews', before.previews.vars, now.previews.vars]]) {
    for (const [name, value] of Object.entries(was)) {
      if (REMOVED_SINCE.includes(name)) assert.ok(!Object.hasOwn(is, name), `${label}: ${name} was removed and must stay absent`);
      else assert.deepEqual([label, name, is[name]], [label, name, CHANGED_SINCE[label]?.[name] ?? value]);
    }
  }
  for (const name of REMOVED_SINCE) assert.ok(Object.hasOwn(before.vars, name), `${name} is not a var ${BEFORE_MOVE} declared, so it cannot be listed as removed`);
});

test('switches added after the move and then removed stay absent in both environments', () => {
  const now = flatConfig(config);
  for (const vars of [now.vars, now.env.staging.vars]) for (const name of ['EVENT_PUSH_PER_DAY', 'GENERAL_WAKE', 'WAKE_EVENT_GAP_MIN', 'HELD_RAISE', 'SEPARATE_TOGGLES', 'NIGHT_RULE', 'BRIEF_BODY_REVISION', 'OWNER_SPEND_CEILING_USD', 'MEMORY_OUTSIDE_NOTES', 'ONE_LOOP', 'WALDO_TASK_PICKUP', 'PROACTIVE_OVER_TELEGRAM', 'WALDO_LEAN_SCHEDULED', 'MODEL_SET_WAKES', 'MEMORY_FILES']) assert.ok(!Object.hasOwn(vars, name), name);
});

test('a migration switch past its removal date fails wherever it still stands; before it, or once removed, it passes', () => {
  // A sample entry over a switch both environments declare, so the check stays tested while no migration is under way.
  const name = 'WALDO_TOOL_LOADER', removeAfter = '2026-12-21', sample = new Map([[name, { removeAfter, with: 'the old path' }]]);
  assert.ok(Object.hasOwn(config.vars.WALDO_SWITCHES, name) && Object.hasOwn(config.env.staging.vars.WALDO_SWITCHES, name));
  assert.deepEqual(checkMigrationSwitches(config, removeAfter, sample), []);
  const after = checkMigrationSwitches(config, '2099-01-01', sample);
  assert.ok(after.some(line => line.startsWith(`production: migration switch ${name}`)) && after.some(line => line.startsWith(`staging: migration switch ${name}`)), after.join('; '));
  const removed = clone();
  delete removed.vars.WALDO_SWITCHES[name];
  for (const block of Object.values(removed.env)) if (block.vars?.WALDO_SWITCHES) delete block.vars.WALDO_SWITCHES[name];
  if (removed.previews?.vars?.WALDO_SWITCHES) delete removed.previews.vars.WALDO_SWITCHES[name];
  assert.deepEqual(checkMigrationSwitches(removed, '2099-01-01', sample), []);
  for (const [listed, { removeAfter: date, with: goesWith }] of MIGRATION_SWITCHES) assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(date) && goesWith, listed);
  assert.deepEqual(checkMigrationSwitches(config, new Date().toISOString().slice(0, 10)), []);
});
