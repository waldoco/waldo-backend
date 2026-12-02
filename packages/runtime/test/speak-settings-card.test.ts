import { describe, expect, it } from 'vitest';
import { speakSettingNeedsCard } from '../src/hooks/registry';

// The owner's when-and-where-to-speak settings are theirs: the owner's own ask changes them at once; a change Waldo starts, or
// one in a run the model flagged for stranger content, goes on their card.
const owner = { ownerMessage: { ownWordsOnly: true }, runOrigin: 'owner', flaggedMalicious: () => false };
const QUIET = { quiet_start: null, quiet_end: null, volume: 'high' };
const BRIEF = { action: 'time', card: 'brief', time: '06:00' };

describe('a change to when and where Waldo speaks', () => {
  it('goes at once when the owner asked in their own words', () => {
    expect(speakSettingNeedsCard('set_proactivity', QUIET, owner)).toBe(false);
    expect(speakSettingNeedsCard('set_schedule_preference', BRIEF, owner)).toBe(false);
  });
  it('goes on the card when Waldo starts it or the run is flagged', () => {
    expect(speakSettingNeedsCard('set_proactivity', QUIET, { runOrigin: 'waldo' })).toBe(true);
    expect(speakSettingNeedsCard('set_proactivity', QUIET, { ...owner, flaggedMalicious: () => true })).toBe(true);
    expect(speakSettingNeedsCard('set_schedule_preference', { action: 'off', kind: 'daily_brief' }, { runOrigin: 'waldo' })).toBe(true);
    expect(speakSettingNeedsCard('set_schedule_preference', BRIEF, { ...owner, ownerMessage: { ownWordsOnly: false } })).toBe(true);
  });
  it('leaves the time zone, which follows the phone, and every other tool to their own rules', () => {
    expect(speakSettingNeedsCard('set_schedule_preference', { action: 'timezone', timezone: 'Pacific/Auckland' }, { runOrigin: 'waldo' })).toBe(false);
    expect(speakSettingNeedsCard('set_reminder', {}, { runOrigin: 'waldo' })).toBe(false);
  });
});
