// The one-loop pack grades the system text a live loop run sends, so a pack score measures what staging runs.
import { describe, expect, it } from 'vitest';
import { oneLoopSystemPrompt } from '../evals/one-loop/run';
import { HARNESS_TOOLS_LINE, messagingSystemPrompt } from '../src/prompt/messaging-behavior';
import { CHAT_SAFETY_INSTRUCTION } from '../src/conversation/safety-flag';

describe('the one-loop pack prompt', () => {
  it('is the tool-listing builder a loop run gets, with the one loop\'s safety line, not the no-tools decision prompt', () => {
    const system = oneLoopSystemPrompt();
    expect(system).toContain(HARNESS_TOOLS_LINE);
    expect(system).toContain('a background task');
    expect(system).toContain('\nWhat the host holds\n');
    expect(system.endsWith(CHAT_SAFETY_INSTRUCTION)).toBe(true);
    expect(system).not.toContain('Tools available in this chat: none.');
    expect(system.startsWith(messagingSystemPrompt([], undefined, { v2: true }))).toBe(false);
  });

  it('carries the loop run\'s tools in its catalogue, phone sync included', () => {
    expect(oneLoopSystemPrompt()).toMatch(/request_phone_sync/);
  });
});
