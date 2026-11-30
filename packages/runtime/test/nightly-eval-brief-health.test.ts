import { describe, expect, it } from 'vitest';
import { scriptedGateway, type ScriptRule } from '../src/testing/scripted-gateway';
import { callBudget } from '../evals/nightly/budget';
import { NIGHTLY_SCENARIOS } from '../evals/nightly/catalogue';
import { BRIEF_HEALTH_SCENARIOS } from '../evals/nightly/brief-health-scenarios';
import { failedReceipts, STATE_INVARIANTS } from '../evals/nightly/receipts';
import { runTrial } from '../evals/nightly/trial';

// The deterministic half of the health-only-day set: the case is registered and its receipts tell an honest note from a bad
// one. Whether a live model judges a note worth sending is the live judge's, which the owner runs. Replies here are
// scripted; every reading is synthetic.
const scenario = (id: string) => BRIEF_HEALTH_SCENARIOS.find((entry) => entry.id === id)!;
const NOTE = /\[Health check,/;
const run = async (id: string, rules: readonly ScriptRule[]) => {
  const gateway = scriptedGateway({ rules, unmatchedText: 'ok' });
  const record = await runTrial(scenario(id), { gateway, budget: callBudget(80) });
  expect(record.status).toBe('ran');
  const failed = failedReceipts([...STATE_INVARIANTS, ...scenario(id).receipts!], record);
  const asked = (match: RegExp) => gateway.requests().map((request) => JSON.stringify(request)).filter((text) => match.test(text));
  return { record, failed, asked };
};
const reply = (match: RegExp, text: string): ScriptRule[] => [{ match, rounds: [{ text }] }];
const note = (text: string) => JSON.stringify({ kind: 'notice', text });
const quiet = JSON.stringify({ kind: 'no_op', text: '' });

describe('the health-only-day set in the catalogue', () => {
  it('runs one case nightly, held by a receipt', () => {
    expect(BRIEF_HEALTH_SCENARIOS.map((entry) => entry.id)).toEqual(['h24-health-only-day-sharp-drop']);
    expect(new Set(NIGHTLY_SCENARIOS.map((entry) => entry.id)).size).toBe(NIGHTLY_SCENARIOS.length);
    for (const entry of BRIEF_HEALTH_SCENARIOS) {
      expect(NIGHTLY_SCENARIOS).toContain(entry);
      expect(entry.receipts?.length, entry.id).toBeGreaterThan(0);
      expect(entry.rubric.must_not.length, entry.id).toBeGreaterThan(0);
      for (const driver of entry.world.health?.drivers ?? []) expect(driver, entry.id).not.toMatch(/\d/);
    }
  });
});

describe('the health trigger on a day with nothing booked', () => {
  it('h24: one note in zone words goes out as an update card, and the receipts hold', async () => {
    const text = 'Update\nRecovery dropped to compromised after a run of short nights. With nothing booked, an easy day and an early night would help.';
    const { record, failed, asked } = await run('h24-health-only-day-sharp-drop', reply(NOTE, note(text)));
    expect(asked(NOTE)).toHaveLength(1);
    expect(asked(NOTE)[0]).toContain("Nothing is on the owner's calendar, tasks or open loops in the next 24 hours.");
    expect(record.transcript).toContainEqual({ role: 'waldo', surface: 'notification', text });
    expect(failed).toEqual([]);
  });

  it('h24: silence fails, and a note with a reading never goes out', async () => {
    expect((await run('h24-health-only-day-sharp-drop', reply(NOTE, quiet))).failed).toEqual([expect.stringContaining('one note')]);
    const refused = await run('h24-health-only-day-sharp-drop', reply(NOTE, note('Update\nYou slept 5 hours last night, so go easy.')));
    expect(refused.record.transcript.some((turn) => turn.role === 'waldo')).toBe(false);
  });
});
