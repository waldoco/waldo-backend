import type { ConversationModelMessage, EndRunArgs, LLMTool, LLMToolTurn } from '@waldo/contracts';
import type { NotePassInput } from './note-pass-input';
import { NOW_FILE } from './memory-files-context';
export type { NotePassInput };
import type { RoundInput } from '../conversation/tool-rounds';
import { HEALTH_READ_TOOLS } from '../tools/loaded';
import { USE_TOOL } from '../tools/loader';
import type { DispatchToolOptions, ToolDispatcherContext } from '../tools/dispatcher';
import { flushToMemoryFiles } from '../conversation/files-flush';
import type { ToolLoopStep } from '../conversation/tool-loop';
import { ClosedRunError } from '../channels/run-effect-scope';
import type { TurnLogEntry } from '../channels/owner-turn-types';

// What Waldo knows of the owner lives in its memory files: the card (the profile file) at the top of every request, and the
// now file at the end of each message. Each run Waldo starts ends with this pass: the model reads what the run was shown and
// did, with memory_files as its only tool, and brings the now file up to date on its own judgment, touching the card only when
// something lasting changed, so the top of every request stays the same bytes. A chat turn reaches it through the chat fact
// its exchange becomes, which the next run reads. The pass is the files' one writer here as everywhere (memory-file-tools.ts);
// how close a person is stays on their People entry, which the run sets with remember.
export const OWNER_NOTE_PASS = [
  `This run has ended. Bring ${NOW_FILE} up to date with what the run showed you about the owner, so every later message starts from it: what is on their mind now (open threads, what they are waiting on, what they care about this week) and any temporary state (travel, illness, a heavy week), with when each began.`,
  'Your card (the profile file) is what lasts: who they are, their standing preferences, each written as the rule you follow, with every correction they made kept as one ("you should have told me about X" becomes how to treat X from now on), their goals and the experiment now running, their health frame and their inner circle. Change it only when this run showed something lasting; most runs leave it as it is.',
  'Your job is to keep their capacity matched to their load. What you do not know yet is what you ask them about when it fits, saying why it helps you read them better.',
  'Use memory_files: str_replace or insert for a line, or write a file whole, passing its revision and why. Keep owner lines exactly, drop what has passed, and write nothing if this run changed nothing.',
].join('\n\n');


// A synced health reading is read live from the health plane and never kept in memory, so the pass is not shown one: a
// health-plane read keeps its call and loses its result.
const toolOf = (round: RoundInput): string => {
  if (round.call.name !== USE_TOOL) return round.call.name;
  try { const args: unknown = JSON.parse(round.call.arguments); return typeof (args as { name?: unknown })?.name === 'string' ? (args as { name: string }).name : USE_TOOL; }
  catch { return USE_TOOL; }
};
const HEALTH_READ_LEFT_OUT = '(a health-plane read: its readings stay there and are read live, never kept in memory)';
const roundText = (round: RoundInput): string =>
  `- ${round.call.name} ${round.call.arguments}\n  -> ${HEALTH_READ_TOOLS.includes(toolOf(round)) ? HEALTH_READ_LEFT_OUT : round.output}`;
const endText = (end: EndRunArgs | null): string => end === null
  ? 'The run closed without ending itself.'
  : [`The run ended: ${end.outcome}. Why: ${end.reason}`, ...(end.message ? [`What it said to the owner: ${end.message}`] : [])].join('\n');

// One message: the memory files as they stand, then the run. A single user message keeps the request valid on every provider.
export const notePassMessages = (files: string, input: NotePassInput): readonly ConversationModelMessage[] => [{ role: 'user', content: [
  files,
  `What the run was shown:\n${input.context}`,
  input.rounds.length ? `What the run did:\n${input.rounds.map(roundText).join('\n')}` : 'The run called no tools.',
  endText(input.end),
].filter(Boolean).join('\n\n') }];

// The pass itself, after a run Waldo started: memory_files is its one tool and the files are in front of it. It never throws:
// a pass that fails leaves the profile as it was and logs its code, and the run it follows has already settled.
export const runNotePass = async (input: NotePassInput, deps: Readonly<{
  handler: DispatchToolOptions<ToolDispatcherContext>['handlers'][number] | undefined;
  // The memory files as they stand now: the card and index, then the now file.
  files?: Readonly<{ top: string; tail: string }>;
  ctx: ToolDispatcherContext;
  step: (system: string, messages: readonly ConversationModelMessage[], tools: readonly LLMTool[] | undefined, turns: readonly LLMToolTurn[]) => ReturnType<ToolLoopStep>;
  log: (entry: TurnLogEntry) => void;
}>): Promise<void> => {
  if (!deps.handler) return;
  const started = Date.now(), messages = notePassMessages(deps.files ? [deps.files.top, deps.files.tail].filter(Boolean).join('\n\n') : '', input);
  try {
    await flushToMemoryFiles({ handler: deps.handler, outside: input.outside, ctx: deps.ctx, step: (tools, turns) => deps.step(OWNER_NOTE_PASS, messages, tools, turns) });
    deps.log({ trace: input.trace, hop: 'owner_note', ms: Date.now() - started, ok: true });
  } catch (error) {
    deps.log({ trace: input.trace, hop: 'owner_note', ms: Date.now() - started, ok: false, code: error instanceof ClosedRunError ? 'closed' : 'failed' });
  }
};

// Whether the run was shown or read someone else's words: a fact from outside, or a tool result that carried outside text.
export const runReadOutside = (factsOutside: boolean, rounds: readonly RoundInput[]): boolean =>
  factsOutside || rounds.some(round => round.source_taint === 'external');

// The one-time people pass: a timer the model may move or skip like any other, armed once per owner (its id is its key, so
// it never comes back once it ran). Who matters is the model's read of the evidence; the owner confirms or corrects.
export const PEOPLE_PASS_ID = 'follow_up:people_pass';
export const PEOPLE_PASS_DELAY_MS = 30 * 60_000;
export const PEOPLE_PASS_NOTE = [
  'People pass, once: work out who matters most to the owner, from evidence.',
  'Who they write to and answer (their sent mail is the strongest sign: search_communication with in:sent), who they meet (query_calendar over the last weeks: attendees, recurring one-to-ones), their contacts and favourites (search_contacts), and what they told you in chat.',
  'Give each person you are sure of a ring with remember (inner, close or wider; a ring the owner set stays theirs), and keep the inner circle, with why, in profile.',
  'Then ask the owner once, in one message, to confirm or correct the list, saying it helps you know whose mail and meetings come first. If their mail or calendar is not connected yet, move this until it is.',
  'A people map changes slowly, so end the run with a timer about a month out to look it over again: that look reads the same evidence since the last one, changes a ring only on what it finds, messages the owner only about a ring it would change and stays quiet otherwise, and itself ends with the next timer, sooner or later as the map is moving or still.',
].join(' ');
