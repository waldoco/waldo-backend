import type { ToolName } from '@waldo/contracts';

// Every run Waldo starts is offered these in its function list when it holds them, not one find_tools hop away: the owner's
// past conversation, and closing a loop whose time has passed.
export const LOOK_BACK_DIRECT: readonly ToolName[] = ['search_episodes', 'close_loop'];

// What a run Waldo started is told about the rest of the owner's history, which it reads with its own tools when the work
// needs it: whether to look, and for what, is the model's call.
export const LOOK_BACK = 'Only the newest of your conversation with the owner is shown here. Everything they said before, on every surface (the app, WhatsApp, email, iMessage), is in search_episodes, and what you know about them is in read_memory. When this work touches something the owner may have talked about before (a project, a person, a plan, a promise), search for it before you write, and use what you find.';
