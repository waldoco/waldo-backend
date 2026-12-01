import type { InboxFact } from '../tasks/loop-ports';
import type { ToldEntry } from '../tasks/loop-ports';
import type { LoopJob } from '../tasks/loop-jobs';

// What every run sees, and nothing chosen for it. The fixed base (instructions, catalogue) is cached and never
// carries per-owner text; everything below is the run's own message, after the cache marker:
//   standing files: goals, Waldo's notes and the life-model summary, the told-today record, the time and zone, facts such
//   as night and the owner's quiet hours;
//   every new inbox fact since the last run, in order, unfiltered (a long backlog is paged and says so, never dropped);
//   an inventory of what exists and the tool that reads it.
// No relevance score, no health-tool window, no per-path "what changed" text: the model fetches what it needs.

export type InventoryLine = Readonly<{ what: string; count: number | null; read_with: string }>;
export type RunContextInput = Readonly<{
  now: number; zone: string; localNow: string;
  why: string;
  goals: string; notes: string; lifeSummary: string;
  // MEMORY_FILES: the memory files section (memory/memory-files-context). Given, it stands first and replaces "Your notes"
  // (notes.md holds them); '' when the host already put the files in the cached system text. Absent, the text is as before.
  files?: string;
  told: readonly ToldEntry[];
  facts: readonly InboxFact[];
  // Where the shown page ended when more facts wait; null when this run shows every new fact.
  nextCursor: string | null;
  timers: readonly LoopJob[];
  standingFacts: readonly string[];
  inventory: readonly InventoryLine[];
}>;

const time = (at: number, zone: string) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);

export const OUTCOME_INSTRUCTION = [
  'Long work (research, reading many mails, drafting) can go to start_task, so this run need not wait for it; say what you started. A finished task arrives as a fact on a later run.',
  'End the run with end_run; nothing you write outside it is sent. send (message: what the owner hears now) or ask_owner (message: the one question only they can answer);',
  'follow_up with until ("YYYY-MM-DDTHH:MM", local time) to run again then and decide what to say, or without until when you changed things and have nothing to add; nothing_to_send to say nothing. The reason is for the record.',
  'timers: [{"op":"add","at":"YYYY-MM-DDTHH:MM","note":"..."},{"op":"move","id":"...","at":"..."},{"op":"skip","id":"...","reason":"..."}] set follow-ups or move or skip the Brief, Check-in or Close.',
  'safety: "self_harm" or "medical_emergency" on a message when the owner may act on thoughts of harming themselves or may be in a medical emergency; delivery adds the emergency number for their country under your words.',
].join('\n');

export const runContextText = (input: RunContextInput): string => {
  const told = input.told.length
    ? input.told.map(entry => `- ${time(entry.at, input.zone)} ${entry.kind} on ${entry.surface}: ${entry.words}`).join('\n')
    : '- nothing yet today';
  const facts = input.facts.length
    ? input.facts.map(fact => `- ${time(fact.at, input.zone)} [${fact.kind} · ${fact.source}${fact.external ? ' · outside sender' : ''}] ${fact.summary}${fact.read_with ? ` (read with ${fact.read_with}, ref ${fact.id})` : ''}`).join('\n')
    : '- nothing new since the last run';
  const timers = input.timers.length
    ? input.timers.map(job => `- ${job.id} at ${job.due_at === null ? "unset" : time(job.due_at, input.zone)} (${job.set_by}): ${job.note}`).join('\n')
    : '- none';
  return [
    input.files ?? '',
    `Now: ${input.localNow} (${input.zone}). This run: ${input.why}`,
    input.standingFacts.length ? `Facts:\n${input.standingFacts.map(line => `- ${line}`).join('\n')}` : '',
    `Goals:\n${input.goals || '- none set'}`,
    input.files === undefined ? `Your notes:\n${input.notes || '- none'}` : '',
    input.lifeSummary,
    `Told today (check each against the time now: a moment that has passed is closed, never raised again as still ahead; say what changed instead):\n${told}`,
    `New since the last run:\n${facts}${input.nextCursor !== null ? `\n- (more facts wait: call whats_new_since with cursor ${input.nextCursor} to read them now; any you leave come back on the next run)` : ''}`,
    `Timers:\n${timers}`,
    `What exists:\n${input.inventory.map(line => `- ${line.what}${line.count === null ? '' : ` (${line.count})`}: ${line.read_with}`).join('\n')}`,
    OUTCOME_INSTRUCTION,
  ].filter(Boolean).join('\n\n');
};
