import type { EndRunArgs, LLMToolTurn } from '@waldo/contracts';

// What the note pass (owner-note.ts) reads of a run Waldo started. Kept apart from the pass so the responder's interface
// names it without pulling the tool catalogue into every package that reads that interface.
export type NotePassInput = Readonly<{
  trace: string;
  // The run's own starting text: its moment, the facts it was shown (chat exchanges among them) and why it ran.
  context: string;
  // The tool rounds the run took, as it read them.
  rounds: readonly Pick<LLMToolTurn, 'call' | 'output' | 'source_taint'>[];
  end: EndRunArgs | null;
  // Someone else's words were in what the run was shown or read: what the pass writes is marked outside.
  outside: boolean;
}>;
