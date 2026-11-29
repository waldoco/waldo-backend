import { describe, expect, it } from 'vitest';
import { taintedCallNeedsOwnerApproval } from '../src/hooks/registry';

// Ruling 21: after reading a stranger's mail (an external-tainted run), an action that adds or contacts a third party needs the
// owner's card; an inward change the owner can undo does not. The one loop runs every timed run as external (tasks/one-loop.ts
// via the owner object), so this gate is the fence that holds it.
const ctx = { undoableInward: true, undoableRoom: () => true };

describe('one loop taint fence', () => {
  it('cards a message to someone else after outside content', async () => {
    expect(await taintedCallNeedsOwnerApproval('send_message', 'external', { channel: 'telegram', content: 'hi', idempotency_key: 'a'.repeat(64) }, ctx)).toBe(true);
  });
  it('lets a one-time reminder for the owner run without a card', async () => {
    expect(await taintedCallNeedsOwnerApproval('set_reminder', 'external', { text: 'Call the dentist', at: '2026-11-30T18:00', repeat: 'none' }, ctx)).toBe(false);
  });
  it('cards the same reminder when it carries a health number from outside', async () => {
    expect(await taintedCallNeedsOwnerApproval('set_reminder', 'external', { text: 'Your HRV was 41 ms', at: '2026-11-30T18:00', repeat: 'none' }, ctx)).toBe(true);
  });
});
