import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { BASELINE_PATH, checkSizes, lineCount } from '../guards/guard-hot-file-sizes.mjs';

const root = new URL('../../', import.meta.url);
const baseline = JSON.parse(readFileSync(new URL(BASELINE_PATH, root), 'utf8'));

test('the four hot files are listed and each sits at or under its record', () => {
  assert.deepEqual(Object.keys(baseline).sort(), ['packages/runtime/src/channels/approvals.ts', 'packages/runtime/src/channels/owner-do.ts', 'packages/runtime/src/channels/owner-turn.ts', 'packages/runtime/src/llm/provider.ts']);
  const files = Object.fromEntries(Object.keys(baseline).map((path) => [path, lineCount(readFileSync(new URL(path, root), 'utf8'))]));
  assert.deepEqual(checkSizes(files, baseline, []), []);
});

test('line counts match wc -l', () => {
  assert.equal(lineCount(''), 0);
  assert.equal(lineCount('a\n'), 1);
  assert.equal(lineCount('a\nb'), 2);
  assert.equal(lineCount('a\nb\n'), 2);
});

test('a file over its record fails; one under it or deleted passes', () => {
  assert.equal(checkSizes({ f: 11 }, { f: 10 }, []).length, 1);
  assert.deepEqual(checkSizes({ f: 9 }, { f: 10 }, []), []);
  assert.deepEqual(checkSizes({ f: null }, { f: 10 }, []), []);
});

test('lowering a record passes; raising one or dropping a path fails against an earlier copy', () => {
  assert.deepEqual(checkSizes({ f: 8 }, { f: 9 }, [{ label: 'HEAD', sizes: { f: 10 } }]), []);
  assert.match(checkSizes({ f: 11 }, { f: 11 }, [{ label: 'HEAD', sizes: { f: 10 } }]).join('\n'), /raised from 10 to 11/);
  assert.match(checkSizes({}, {}, [{ label: 'HEAD', sizes: { f: 10 } }]).join('\n'), /dropped from the baseline/);
  assert.match(checkSizes({ f: 1 }, { f: 'x' }, []).join('\n'), /not a line count/);
});
