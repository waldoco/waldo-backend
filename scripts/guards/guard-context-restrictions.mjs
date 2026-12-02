#!/usr/bin/env node
// Guard: only the fence list may restrict what the model reads or does. It counts, per runtime source file, four shapes a
// restriction takes: a count cap (a constant named *_PER_DAY, *_PER_TURN, *_PER_HOUR, *_DAILY, *_MAX or MAX_*), a cut of
// text (.slice(0, N) by a named constant or a literal of 100 or more), withholding ("withheld"/"withhold"), and a filter over
// tools. The counts recorded in guard-context-restrictions.baseline.json only go down: a file over its count fails, and a
// recorded count raised against its committed copy at HEAD or at the merge base with main fails. A file not in the baseline
// is held to zero. A line that is one of the fences (auth and signatures, consent, the model's malicious-intent flag on a way out, cards for
// credentials, payments and deletion, dosing, schema, the spend budget and loop breaker, provider rules, the owner's own
// settings, health readings kept out of long-term memory, forget and erase) says so with a `fence:` comment naming which,
// and is not counted; the reviewer judges the claim.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DISPOSITION = 'block';
const NAME = 'guard-context-restrictions';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BASELINE_PATH = 'scripts/guards/guard-context-restrictions.baseline.json';
const SCOPE = 'packages/runtime/src';

export const RULES = {
  count_cap: /\bconst\s+(?:[A-Z][A-Z0-9_]*(?:_PER_(?:DAY|TURN|HOUR|NIGHT|RUN|WEEK)|_DAILY(?:_[A-Z0-9_]+)?|_MAX)|MAX_[A-Z0-9_]+)\s*=/g,
  text_cut: /\.slice\(0,\s*(?:[A-Z][A-Z0-9_]*|[1-9]\d{2,}(?:_\d{3})*)\s*\)/g,
  withholding: /withh[oe]ld/gi,
  tool_hiding: /\btools?\b[\w.()]*\.filter\(/g,
};
const FENCE = /\bfence:\s*\S/;

// Matches of each rule in one file's text; a line marked as a fence is passed over.
export const countRestrictions = (text) => {
  const counts = {};
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) continue;
    for (const [rule, pattern] of Object.entries(RULES)) {
      const found = line.match(pattern)?.length ?? 0;
      if (found) counts[rule] = (counts[rule] ?? 0) + found;
    }
  }
  return counts;
};

// current and baseline: path -> { rule: count }. previous: earlier copies of the baseline. Answers the violations, one line each.
export const checkRestrictions = (current, baseline, previous) => {
  const bad = [];
  for (const [path, counts] of Object.entries(current)) for (const [rule, count] of Object.entries(counts)) {
    const allowed = baseline[path]?.[rule] ?? 0;
    if (count > allowed) bad.push(`${path}: ${count} ${rule} match(es), over its recorded ${allowed}. Only the fence list may restrict the model: use the spend budget, page instead of cutting, or mark a real fence with a \`fence: <which>\` comment for review.`);
  }
  for (const { label, counts } of previous) for (const [path, rules] of Object.entries(baseline)) for (const [rule, recorded] of Object.entries(rules)) {
    const before = counts?.[path]?.[rule] ?? 0;
    if (recorded > before) bad.push(`${path}: recorded ${rule} raised from ${before} to ${recorded} (${label}); a recorded count may only go down.`);
  }
  return bad;
};

const sourceFiles = (dir) => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return sourceFiles(path);
  return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
});
export const scan = () => Object.fromEntries(sourceFiles(SCOPE).sort().flatMap((path) => {
  const counts = countRestrictions(readFileSync(join(ROOT, path), 'utf8'));
  return Object.keys(counts).length ? [[relative(ROOT, join(ROOT, path)), counts]] : [];
}));

const git = (args) => { try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
const baselineAt = (ref) => { const text = git(['show', `${ref}:${BASELINE_PATH}`]); try { return text === null ? null : JSON.parse(text); } catch { return null; } };

const main = () => {
  const current = scan();
  // --write records the current counts. Raising one still fails the check against the committed copy.
  if (process.argv.includes('--write')) { writeFileSync(join(ROOT, BASELINE_PATH), `${JSON.stringify(current, null, 2)}\n`); process.stdout.write(`${NAME}: baseline written\n`); return; }
  const baseline = JSON.parse(readFileSync(join(ROOT, BASELINE_PATH), 'utf8'));
  const previous = [];
  const head = baselineAt('HEAD');
  if (head) previous.push({ label: 'HEAD', counts: head });
  const base = git(['merge-base', 'HEAD', 'origin/main'])?.trim();
  const atBase = base ? baselineAt(base) : null;
  if (atBase) previous.push({ label: `merge base ${base.slice(0, 9)}`, counts: atBase });
  const bad = checkRestrictions(current, baseline, previous);
  if (bad.length) { process.stderr.write(`${NAME}: ${bad.length} violation(s)\n${bad.map((line) => `  ${line}\n`).join('')}`); process.exit(1); }
  const room = Object.entries(baseline).flatMap(([path, rules]) => Object.entries(rules).filter(([rule, recorded]) => (current[path]?.[rule] ?? 0) < recorded).map(([rule]) => `${path} ${rule}`));
  process.stdout.write(`${NAME}: ok${room.length ? ` (${room.length} count(s) below the record; lower them with --write)` : ''}\n`);
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
