import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { BASELINE_PATH, checkRestrictions, countRestrictions, scan } from '../guards/guard-context-restrictions.mjs';

const root = new URL('../../', import.meta.url);

test('the runtime source sits at or under the recorded counts', () => {
  const baseline = JSON.parse(readFileSync(new URL(BASELINE_PATH, root), 'utf8'));
  assert.deepEqual(checkRestrictions(scan(), baseline, []), []);
});

test('each shape of restriction is counted', () => {
  assert.deepEqual(countRestrictions('export const NOTES_PER_DAY = 3;'), { count_cap: 1 });
  assert.deepEqual(countRestrictions('const MAX_FILES = 2; const SILENT_PUSH_DAILY_MAX = 48; const OPENED_PER_TURN = 2;'), { count_cap: 3 });
  assert.deepEqual(countRestrictions('const text = JSON.stringify(out).slice(0, 300);'), { text_cut: 1 });
  assert.deepEqual(countRestrictions('body.slice(0, PREVIEW_CHARS)'), { text_cut: 1 });
  assert.deepEqual(countRestrictions("return '[value withheld]';"), { withholding: 1 });
  assert.deepEqual(countRestrictions('const shown = tools.filter(tool => tool.safe);'), { tool_hiding: 1 });
});

test('ids, small slices and ordinary names are not restrictions', () => {
  assert.deepEqual(countRestrictions('const id = hex.slice(0, 32); const at = iso.slice(0, 10); const timeoutMs = 5;'), {});
  assert.deepEqual(countRestrictions('const maxRetries = 3; const MAXIMUM = 1;'), {});
});

test('a line marked as a fence is not counted', () => {
  assert.deepEqual(countRestrictions('const UNASKED_PUSHES_PER_HOUR = 30; // fence: loop breaker'), {});
});

test('a new restriction fails; one at or under its record passes', () => {
  assert.equal(checkRestrictions({ f: { count_cap: 1 } }, {}, []).length, 1);
  assert.equal(checkRestrictions({ f: { text_cut: 3 } }, { f: { text_cut: 2 } }, []).length, 1);
  assert.deepEqual(checkRestrictions({ f: { text_cut: 1 } }, { f: { text_cut: 2 } }, []), []);
  assert.deepEqual(checkRestrictions({}, { f: { text_cut: 2 } }, []), []);
});

test('lowering or dropping a record passes; raising or adding one fails against an earlier copy', () => {
  assert.deepEqual(checkRestrictions({ f: { text_cut: 1 } }, { f: { text_cut: 1 } }, [{ label: 'HEAD', counts: { f: { text_cut: 2 } } }]), []);
  assert.deepEqual(checkRestrictions({}, {}, [{ label: 'HEAD', counts: { f: { text_cut: 2 } } }]), []);
  assert.match(checkRestrictions({ f: { text_cut: 3 } }, { f: { text_cut: 3 } }, [{ label: 'HEAD', counts: { f: { text_cut: 2 } } }]).join('\n'), /raised from 2 to 3/);
  assert.match(checkRestrictions({ g: { count_cap: 1 } }, { g: { count_cap: 1 } }, [{ label: 'HEAD', counts: {} }]).join('\n'), /raised from 0 to 1/);
});
