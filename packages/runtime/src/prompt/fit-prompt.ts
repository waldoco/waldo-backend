import { deriveContextBudgetChars, SANITISE_DESTINATION_POLICIES, type ModelName } from '@waldo/contracts';
import type { ToolOutputStore } from '../conversation/tool-output-store';

// What a job's prompt may hold on a model: half its context budget, so a job reads in seconds. A job builder pages its data
// under this, so the guard below never has to cut it.
export const jobPromptChars = (model: ModelName): number =>
  Math.floor(deriveContextBudgetChars(model, SANITISE_DESTINATION_POLICIES.internal_context.max_chars) / 2);

const wireSize = (content: string) => JSON.stringify([{ role: 'user', content }]).length;

type Omission = (lines: number, from: number) => string;
const omitted: Omission = (lines) => `[${lines} lines omitted from the middle to fit the model's context; look them up if needed]`;
const stored = (id: string): Omission => (lines, from) =>
  `[${lines} lines from the middle are not shown here: the whole text is stored as ${id}; read them with read_tool_output from offset ${from}]`;

// Keeps the opening and the closing of a prompt, where our builders put the header and the instruction, and shows the
// data in between by reference. Whole lines when they fit; characters when one line is itself too large.
const cutMiddle = (text: string, budget: number, omission: Omission): string => {
  const half = Math.floor(budget / 2);
  const lines = text.split('\n');
  const head: string[] = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > half) break;
    head.push(line);
    used += line.length + 1;
  }
  const tail: string[] = [];
  used = 0;
  for (let index = lines.length - 1; index >= head.length; index -= 1) {
    if (used + lines[index]!.length + 1 > half) break;
    tail.unshift(lines[index]!);
    used += lines[index]!.length + 1;
  }
  const opening = head.length > 0 ? head.join('\n') : text.slice(0, half);
  const closing = tail.length > 0 ? tail.join('\n') : text.slice(Math.max(text.length - half, 0));
  return `${opening}\n${omission(Math.max(lines.length - head.length - tail.length, 1), opening.length)}\n${closing}`;
};

// The one size guard for every prompt a scheduled or event-driven job hands the owner agent. A job's data grows with the
// owner (ledger, update backlog, mail), so the guard sits at the seam all of them share and no builder has to remember it.
export const fitsPromptBudget = (text: string, capChars: number): boolean => wireSize(text) <= capChars;

// With a store (the run's, which its read_tool_output reads), the whole text is kept there and the middle is paged from it;
// only a run with the store switched off loses the middle.
export const fitPromptToBudget = (text: string, capChars: number, store?: ToolOutputStore): string => {
  if (wireSize(text) <= capChars) return text;
  const omission = store === undefined ? omitted : stored(store.put(text).id);
  let budget = capChars;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const fitted = cutMiddle(text, Math.max(budget, 0), omission);
    const excess = wireSize(fitted) - capChars;
    if (excess <= 0) return fitted;
    budget -= excess + 64;
  }
  return cutMiddle(text, 0, omission);
};
