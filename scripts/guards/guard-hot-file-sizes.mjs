#!/usr/bin/env node
// Guard: the four hot files only shrink. Each is held to the line count recorded in guard-hot-file-sizes.baseline.json; a
// file over its count fails. A recorded count may go down (lower it as the file shrinks) but never up: the baseline is
// compared with its committed copy at HEAD and, where the main branch is fetched, with its copy at the merge base.
// A file not yet in the comparison copy is new to the list and is held only to its own count.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DISPOSITION = 'block';
const NAME = 'guard-hot-file-sizes';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BASELINE_PATH = 'scripts/guards/guard-hot-file-sizes.baseline.json';

export const lineCount = (text) => text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);

// files: path -> current line count (null when the file is gone, which is the best shrink). baseline: path -> recorded count.
// previous: earlier copies of the baseline, each path -> count. Answers the violations, one line each.
export const checkSizes = (files, baseline, previous) => {
  const bad = [];
  for (const [path, recorded] of Object.entries(baseline)) {
    if (!Number.isInteger(recorded) || recorded < 0) { bad.push(`${path}: recorded size ${JSON.stringify(recorded)} is not a line count`); continue; }
    const lines = files[path];
    if (lines !== null && lines !== undefined && lines > recorded) bad.push(`${path}: ${lines} lines, over its recorded ${recorded}. Hot files only shrink: move code out, do not raise the baseline.`);
    for (const { label, sizes } of previous) {
      const before = sizes?.[path];
      if (Number.isInteger(before) && recorded > before) bad.push(`${path}: recorded size raised from ${before} to ${recorded} (${label}); a recorded size may only go down.`);
    }
  }
  for (const { label, sizes } of previous) for (const path of Object.keys(sizes ?? {})) {
    if (!(path in baseline)) bad.push(`${path}: dropped from the baseline (was in ${label}); keep it listed, lowered to its size or 0.`);
  }
  return bad;
};

const git = (args) => { try { return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
const baselineAt = (ref) => { const text = git(['show', `${ref}:${BASELINE_PATH}`]); try { return text === null ? null : JSON.parse(text); } catch { return null; } };

const main = () => {
  const baseline = JSON.parse(readFileSync(join(ROOT, BASELINE_PATH), 'utf8'));
  const files = Object.fromEntries(Object.keys(baseline).map((path) => {
    try { return [path, lineCount(readFileSync(join(ROOT, path), 'utf8'))]; } catch { return [path, null]; }
  }));
  const previous = [];
  const head = baselineAt('HEAD');
  if (head) previous.push({ label: 'HEAD', sizes: head });
  const base = git(['merge-base', 'HEAD', 'origin/main'])?.trim();
  const atBase = base ? baselineAt(base) : null;
  if (atBase) previous.push({ label: `merge base ${base.slice(0, 9)}`, sizes: atBase });
  const bad = checkSizes(files, baseline, previous);
  if (bad.length) { process.stderr.write(`${NAME}: ${bad.length} violation(s)\n${bad.map((line) => `  ${line}\n`).join('')}`); process.exit(1); }
  const room = Object.entries(baseline).filter(([path, recorded]) => files[path] !== null && files[path] < recorded).map(([path, recorded]) => `${path} ${files[path]}/${recorded}`);
  process.stdout.write(`${NAME}: ok${room.length ? ` (shrunk below the record; lower it: ${room.join(', ')})` : ''}\n`);
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
