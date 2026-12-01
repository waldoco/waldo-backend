import { ownerRunFacts } from '../../src/tools/run-authority';

// The facts the responder gives the owner's own chat turn, and a run Waldo started for a job, derived as in production.
// A dispatch context that names no facts is checked as the strictest run, so a test of a real run names one of these.
export const OWNER_CHAT_RUN = ownerRunFacts({ ownerTurn: true, chat: true, jobRun: false, runScope: true, asyncTools: false, probeSuppressesMemory: false });
export const WALDO_JOB_RUN = ownerRunFacts({ ownerTurn: false, chat: false, jobRun: true, runScope: true, asyncTools: false, probeSuppressesMemory: false });
