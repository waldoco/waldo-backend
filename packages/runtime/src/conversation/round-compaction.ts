import type { LLMToolTurn } from '@waldo/contracts';
import type { ToolOutputStore } from './tool-output-store';
import { toolOfCall } from '../tools/loader';

// A run's older tool rounds, once more of them stand than one request replays or the call would pass its model's ceiling,
// give way to a summary the model writes of them, and every result they held stays readable by the id the note names. One
// step for every run on the tool loop: the owner's turn, a run Waldo starts and a task worker. Nothing is dropped: a result
// is stored before it is set aside, or keeps the id its cleared note already named.
export const ROUND_SUMMARY_INSTRUCTION = [
  'Summarise the tool rounds below for your own later use in this same run: you are about to continue it without them in view.',
  'Write plain bullets: what each read or action found or did, every fact, name, date, figure and id you may still need, what failed and why, and what is still to do.',
  'Keep health readings and what the owner said about their health as written, numbers included. If an earlier summary is given, carry forward everything in it that still matters.',
  'Each result stays readable by its id, so say which call a fact came from rather than copying long text.',
].join('\n');

// The model's summary of the set-aside rounds, given the summary of any rounds set aside before them.
export type RoundSummariser = (rounds: string, earlier: string | null) => Promise<string>;

const STORED = /stored as ([\w.:-]+); call read_tool_output/;
// A loaded tool is named as the tool that ran, not use_tool.
const label = (turn: LLMToolTurn) => `${toolOfCall(turn.call)} ${turn.call.arguments}`;

export const roundCompaction = (offload: ToolOutputStore | undefined, summarise: RoundSummariser | undefined) => {
  let through = 0, summary: string | null = null, note = '';
  const handles: string[] = [];
  return {
    // How many turns from the start are set aside.
    get through() { return through; },
    // Sets aside turns up to `to` (a round's start): each result is stored or keeps its stored id, the model summarises them
    // with the summary before, and the note is rebuilt. A summary that fails leaves the ids, never the run.
    async setAside(turns: readonly LLMToolTurn[], to: number): Promise<boolean> {
      if (to <= through) return false;
      const aside = turns.slice(through, to), texts: string[] = [];
      for (const turn of aside) {
        // A cleared result's stub names its stored copy: the summary is written from that copy, which the store keeps.
        const named = STORED.exec(turn.output)?.[1];
        const held = named !== undefined && offload?.keep?.(named) === true;
        const text = held ? (await offload!.read(named, 0, Number.MAX_SAFE_INTEGER))?.text ?? turn.output : turn.output;
        const stored = named === undefined ? offload?.put(text, { call_id: turn.call.call_id }) : undefined;
        if (stored) offload?.keep?.(stored.id);
        const id = named ?? stored?.id;
        texts.push(`${label(turn)}\n${text}`);
        handles.push(id ? `- ${label(turn)}: read_tool_output ${id}` : `- ${label(turn)}: not stored; run it again if you need it`);
      }
      if (summarise) {
        try { summary = (await summarise(texts.join('\n\n'), summary)).trim() || summary; } catch { /* the ids carry every result */ }
      }
      through = to;
      note = `[Earlier in this run: ${through} tool results are set aside, so the request stays within what the model reads.`
        + `${summary ? `\nYour summary of them:\n${summary}` : ''}\nEach result stays readable with read_tool_output and its id:\n${handles.join('\n')}]`;
      return true;
    },
    // The turns a request shows: the ones not set aside, the first led by the note.
    shown(turns: readonly LLMToolTurn[]): readonly LLMToolTurn[] {
      if (through === 0) return turns;
      const [first, ...rest] = turns.slice(through);
      return first ? [{ ...first, output: `${note}\n\n${first.output}` }, ...rest] : [];
    },
  };
};
