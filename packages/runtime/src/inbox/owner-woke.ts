import type { InboxFactInput } from '@waldo/contracts';

// The owner's night ended: a phone upload or a wearable sync carried a night that just ended (health/wake-notice.ts). It
// reaches the loop as one device fact per local morning, so a second signal the same morning (a wearable after the phone)
// is a duplicate and wakes nothing. Nothing about the night rides in it: no time, duration or reading. Whether to bring the
// Brief forward, or say anything at all, is the model's call.
const localDay = (at: number, zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
export const ownerWokeFact = (at: number, timeZone: string): InboxFactInput => ({
  dedupe_key: `device:owner_woke:${localDay(at, timeZone)}`,
  occurred_at: at,
  body: { kind: 'device', device_id: 'owner', event: 'owner_woke', detail: 'the night ended, from their sleep readings' },
});
