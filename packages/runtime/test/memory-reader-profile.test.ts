import { describe, expect, it } from 'vitest';
import { EGRESS_READ_TOOLS } from '../src/tools/records';
import { MEMORY_READER } from '../src/tasks/profiles';

// Owner ruling, 30 November 2026 (ruling 7): the memory workers (weekly review, the nightly passes, the constellation join)
// read mail, calendar and health before they strengthen or retire a claim. They still hold no write, send, approve or way out.
describe('the memory workers\' reader', () => {
  it('reads memory, mail with its files, both calendars and health, and nothing that writes, sends or leaves', () => {
    expect([...MEMORY_READER].sort()).toEqual(['get_communication', 'get_health_baselines', 'query_calendar', 'query_health', 'query_phone_calendar', 'read_mail_attachment',
      'read_memory', 'read_thread', 'read_tool_output', 'search_communication'].sort());
    for (const name of MEMORY_READER) expect(EGRESS_READ_TOOLS).not.toContain(name);
    for (const name of ['remember', 'forget_memory', 'send_email', 'draft_email', 'approve_shown', 'web_search', 'browse_page', 'start_task']) expect(MEMORY_READER).not.toContain(name);
  });
});
