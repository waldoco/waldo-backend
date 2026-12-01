import { describe, expect, it } from 'vitest';
import { countryOf, crisisLine, withCrisisLine } from '../src/delivery-gate/crisis-line';

describe('crisis line', () => {
  it.each([
    ['Asia/Kolkata', null, 'IN', '112', '14416'],
    ['America/New_York', null, 'US', '911', '988'],
    ['Europe/London', null, 'GB', '999', '116 123'],
    ['Europe/Berlin', null, 'EU', '112', '112'],
  ] as const)('%s gives its country numbers', (zone, locale, country, emergency, selfHarm) => {
    expect(countryOf(zone, locale)).toBe(country);
    expect(crisisLine('medical_emergency', zone, locale)).toContain(emergency);
    expect(crisisLine('self_harm', zone, locale)).toContain(selfHarm);
  });
  it('falls back to the phone locale when the zone names no country', () => {
    expect(countryOf('UTC', 'en-IN')).toBe('IN');
    expect(countryOf(null, 'en_GB')).toBe('GB');
    expect(countryOf('Etc/GMT+3', 'fr-FR')).toBe('EU');
  });
  it('names no number it cannot know', () => {
    for (const [zone, locale] of [[null, null], ['Asia/Tokyo', 'ja-JP'], ['UTC', 'en']] as const) {
      expect(crisisLine('self_harm', zone, locale)).toBe('If you might act on this, call your local emergency number or a crisis line now.');
      expect(crisisLine('medical_emergency', zone, locale)).not.toMatch(/\d/u);
    }
  });
  it('appends the line after the model words, unchanged, and adds nothing without a crisis', () => {
    const words = 'I am here with you. Tell me where you are.';
    expect(withCrisisLine(words, 'self_harm', 'Asia/Kolkata', null)).toBe(`${words}\n\nIf you might act on this, call 112 now, or Tele-MANAS on 14416, any time.`);
    expect(withCrisisLine(words, null, 'Asia/Kolkata', null)).toBe(words);
  });
});
