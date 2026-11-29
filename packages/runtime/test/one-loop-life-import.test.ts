import { env } from 'cloudflare:workers';
import { runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { Claim } from '../src/memory/claims';
import { lifeModel } from '../src/memory/life-model';
import { goalsFile, importClaims } from '../src/memory/life-model-import';

const claim = (id: number, kind: string, text: string, source: string): Claim =>
  ({ id, kind, text, source, evidence: '', origin: null, status: 'active', created_at: '', last_seen_at: '', seen_count: 1 });

describe('life model import from claims', () => {
  it('copies once, owner-said as locked, refuses an inferred health number, and renders goals', async () => {
    await runInDurableObject(env.OWNER_DO!.get(env.OWNER_DO!.idFromName('import-1')), (_i, state) => {
      const model = lifeModel(state.storage.sql);
      const claims = [claim(1, 'goal', 'Run a half marathon in March', 'stated'), claim(2, 'preference', 'Likes early meetings', 'inferred'), claim(3, 'health', 'Resting heart rate around 58', 'inferred')];
      expect(importClaims(model, claims, 1)).toEqual({ copied: 2, present: 0, refused: 1 });
      expect(importClaims(model, claims, 2)).toEqual({ copied: 0, present: 2, refused: 1 });
      expect(model.get('claim-1')).toMatchObject({ set_by: 'owner', locked: true, kind: 'projects' });
      expect(model.get('claim-2')).toMatchObject({ set_by: 'waldo', locked: false, kind: 'profile' });
      expect(goalsFile(model)).toBe('- Run a half marathon in March');
    });
  });
});
