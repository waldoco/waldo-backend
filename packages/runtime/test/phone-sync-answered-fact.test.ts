import { describe, expect, it } from 'vitest';
import { loopFact } from '../src/inbox/loop-port';
import { phoneSyncAnswerFacts } from '../src/output/live-sync';

const T = Date.UTC(2026, 11, 7, 9, 0, 0);
const stored = (input: ReturnType<typeof phoneSyncAnswerFacts>[number], seq: number) =>
  ({ seq, dedupe_key: input.dedupe_key, occurred_at: input.occurred_at, received_at: input.occurred_at, age_ms: 0, trace_id: null, body: input.body });

describe('a phone_sync_answered fact as the run reads it', () => {
  it('names the request it answers and the tool that reads what landed, for every pull topic', () => {
    const topics = ['health_ingest', 'phone_calendar', 'contacts', 'location', 'device', 'screen_time'] as const;
    const facts = phoneSyncAnswerFacts(topics.map(topic => ({ request_id: 'sync-12', topic })), T).map((input, index) => loopFact(stored(input, index + 1)));
    for (const fact of facts) expect(fact).toMatchObject({ kind: 'device', source: 'phone', summary: expect.stringContaining('sync-12') });
    expect(facts.map(fact => fact.read_with?.split(' ')[0])).toEqual(['get_health', 'query_phone_calendar', 'search_contacts', 'get_location_history', 'get_device_context', 'get_screen_time']);
  });
});
