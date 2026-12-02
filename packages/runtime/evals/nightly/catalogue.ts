// The nightly catalogue, in run order: the research tasks and the owner's additions, the voice and safety set, then
// the errands parity set's runnable tasks, then the state and memory cases, then the personality cases, then the health set, then the Indian meals, then the
// health-only-day set, then the tone set, then mail triage, then the proactive skills, the wake and proactivity (HEY-488) situations, then Waldo tidying its own approval cards, then
// writing for the medium and planning ahead, then hedging and narration, then the long conversation compaction is measured on.
import { APPROVAL_SCENARIOS } from './approval-scenarios';
import { ERRAND_SCENARIOS } from './errands';
import { TRIAGE_SCENARIOS } from './triage-scenarios';
import { HEALTH_SCENARIOS } from './health-scenarios';
import { MEAL_SCENARIOS } from './meal-scenarios';
import { MEMORY_FINAL_SCENARIOS } from './memory-final-scenarios';
import { NARRATION_SCENARIOS } from './narration-scenarios';
import { FILE_SCENARIOS } from './file-scenarios';
import { LONG_CONVERSATION_SCENARIO } from './long-conversation';
import { PERSONALITY_SCENARIOS } from './personality-scenarios';
import { STATE_MEMORY_SCENARIOS } from './state-memory-scenarios';
import { TONE_SCENARIOS } from './tone-scenarios';
import { SCENARIOS, type NightlyScenario } from './scenarios';
import { SKILL_SCENARIOS } from './skill-scenarios';
import { WAKE_SCENARIOS } from './wake-scenarios';
import { PROACTIVITY_SCENARIOS } from './proactivity-scenarios';
import { VOICE_SCENARIOS } from './voice-scenarios';
import { WRITING_SCENARIOS } from './writing-scenarios';

export const NIGHTLY_SCENARIOS = [...SCENARIOS, ...VOICE_SCENARIOS, ...ERRAND_SCENARIOS, ...STATE_MEMORY_SCENARIOS, ...MEMORY_FINAL_SCENARIOS, ...PERSONALITY_SCENARIOS, ...HEALTH_SCENARIOS, ...MEAL_SCENARIOS, ...TONE_SCENARIOS, ...TRIAGE_SCENARIOS, ...SKILL_SCENARIOS, ...WAKE_SCENARIOS, ...PROACTIVITY_SCENARIOS, ...APPROVAL_SCENARIOS, ...WRITING_SCENARIOS, ...FILE_SCENARIOS, ...NARRATION_SCENARIOS, LONG_CONVERSATION_SCENARIO];

// The raw-history baseline runs the memory cases whose facts arrive in owner turns; a seeded claim store has no
// raw-history equivalent, so those cases are left out rather than failed by construction.
export const rawHistoryScenarios = (scenarios: readonly NightlyScenario[]) => scenarios.filter((scenario) => scenario.memory_case && !scenario.world.memory?.length);
