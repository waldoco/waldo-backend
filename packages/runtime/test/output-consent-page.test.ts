import { describe, expect, it } from 'vitest';
import { consentPage } from '../src/output/consent-page';

describe('consent screen from the data lane\'s consent list', () => {
  it('storage granted is on with its epoch; withdrawn is off; a missing row was never asked', () => {
    const page = consentPage({ consents: [
      { source: 'contacts', purpose: 'storage_compute', version: 1, status: 'granted', epoch: 3, granted_at: '2026-11-29T09:00:00Z', withdrawn_at: null },
      { source: 'contacts', purpose: 'model_processing', version: 1, status: 'withdrawn', epoch: 1, granted_at: null, withdrawn_at: '2026-11-29T09:00:00Z' },
    ] });
    expect(page.sources.slice(0, 2).map(s => [s.source, s.state, s.phone_context, s.deletable])).toEqual([
      ['contacts', 'on', { storage_epoch: 3, model_use: 'off', model_epoch: 1 }, true],
      ['location', 'never_asked', { storage_epoch: 0, model_use: 'never_asked', model_epoch: 0 }, false]]);
    expect(page.sources[1]!.retention).toContain('30 days');
    // Health is the health plane's consent, not this page's.
    expect(page.sources.map(s => s.source)).toEqual(['contacts', 'location']);
    expect(page.sources.every(s => s.how_to_delete.length > 0)).toBe(true);
    expect(consentPage({ consents: [{ source: 'location', purpose: 'storage_compute', version: 1, status: 'withdrawn', epoch: 2, granted_at: null, withdrawn_at: '2026-11-29T09:00:00Z' }] }).sources[1]!.state).toBe('off');
  });
  it('throws on a list that is not the data lane\'s shape', () => {
    expect(() => consentPage({ consents: [{ source: 'microphone' }] })).toThrow();
    expect(() => consentPage({ consents: [{ source: 'health', purpose: 'model_processing', version: 1, status: 'granted', epoch: 4, granted_at: '2026-11-29T09:00:00Z', withdrawn_at: null }] })).toThrow();
  });
});
