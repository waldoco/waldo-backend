import { describe, expect, it } from 'vitest';
import { OUTSIDE_TEXT_JOB_TOOLS } from '../src/channels/check-back';
import { CHILD_READ_TOOLS } from '../src/conversation/subagent';
import { EGRESS_READ_TOOLS, MACHINE_READER } from '../src/tasks/profiles';

// An unattended turn that starts on someone else's text could be steered into putting the owner's private data in a
// search query or an MCP call; nothing cards a read, so those turns must not hold the reads that send text out.
describe('unattended turns on outside text hold no egress reads', () => {
  it('names the egress reads once: web search, page reads and MCP reads', () => {
    expect([...EGRESS_READ_TOOLS].sort()).toEqual(['browse_page', 'read_mcp_tool', 'web_search']);
    for (const name of EGRESS_READ_TOOLS) expect(MACHINE_READER).not.toContain(name);
  });

  it('an outside-text job', () => {
    for (const name of EGRESS_READ_TOOLS) expect(OUTSIDE_TEXT_JOB_TOOLS).not.toContain(name);
  });

  it('keeps every other read, so the jobs can still look before they write', () => {
    const reads = CHILD_READ_TOOLS.filter((name) => !EGRESS_READ_TOOLS.includes(name));
    expect(reads).toEqual(expect.arrayContaining(['read_thread', 'query_calendar', 'read_memory']));
    expect(OUTSIDE_TEXT_JOB_TOOLS).toEqual([...reads, 'propose_action']);
  });

  it('leaves page reads to the owner\'s own reminders (owner-reminder-tools.test.ts), never to a job over outside text', () => {
    expect(OUTSIDE_TEXT_JOB_TOOLS).not.toContain('browse_page');
  });
});
