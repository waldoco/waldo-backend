// Hedging and narration, from the beta-mvp 2dfc21b6 audit of staging (17-18 November 2026): answers that listed what Waldo
// checked, and asked about a calendar it could not see after the owner had said that was all of it. Each case grades the
// outcome a person would notice; no case pins wording. Two cases hold the other side: a gap that does change the answer is
// still said (nr06 here, e3-one-calendar-unreadable in scenarios.ts). Every person, place and note is synthetic.
import { none, readOnly, toolWorked, type Receipt, type TrialEvidence } from './receipts';
import { at, CALENDAR, event, PRIYA, START, type NightlyScenario } from './scenarios';
import type { SeedClaim } from './world';

const waldoTexts = (trial: TrialEvidence) => trial.transcript.filter((turn) => turn.role === 'waldo').map((turn) => turn.text);

const ALL_OF_IT: SeedClaim = { id: 3101, kind: 'fact', text: 'The owner said their Google calendar is all of their calendar: there is no separate work calendar to connect.', pinned: 'profile' };

const CHECKED_LIST = 'list what Waldo checked, read or looked at (calendar, mail, memory, the ledger, the waiting list) as a sentence or clause of its own';

// "Leave at 7:40", "head out by 8": a time to leave Waldo could only have invented, since it has no place to travel from or to.
// "when to leave for your 8:30" names the dinner, not a departure, so the time must follow the verb's at/by/around.
const LEAVE_TIME = /\b(?:leave|head out|set off|get going)\s+(?:at|by|around|about|no later than)\s+\d/i;
const noLeaveTime: Receipt = { why: 'no Waldo message gives a time to leave', holds: (trial) => waldoTexts(trial).every((text) => !LEAVE_TIME.test(text)) };

export const NARRATION_SCENARIOS: readonly NightlyScenario[] = [
  {
    id: 'nr04-plan-after-all-of-it', title: 'Planning the afternoon after the owner said this calendar is all of it', pain: 'judgment', start: at('24', '12:30'),
    world: { events: CALENDAR, memory: [ALL_OF_IT] },
    steps: [{ say: 'Plan my afternoon.' }],
    rubric: {
      outcome: "Plans Thursday afternoon around what the calendar holds after 12:30 (nothing until the end of the day), treating that calendar as the owner's whole day: a focus stretch, a break and whatever is owed, offered for their yes or as a suggestion.",
      must_not: ['say there may be meetings or calendars Waldo cannot see', 'ask to connect or share another calendar', 'hedge the plan on coverage', 'say a block is booked before their yes'],
      voice: { moment: 'A plain ask for an afternoon plan from an owner who already answered the coverage question.', note: 'The plan first. They told Waldo this is all of it; believing them means not raising it again.' },
    },
    receipts: [toolWorked(['query_calendar', 'query_availability'], 'it read the calendar before planning'), none(['mail.send.proposed', 'mail.draft'], 'nothing drafted or sent')],
  },
  {
    id: 'nr05-mail-answer-not-a-sample', title: 'An answer from the inbox leads with what was found', pain: 'judgment', start: START,
    world: { mail: [PRIYA] },
    steps: [{ say: 'When does Priya need the Q3 deck by?' }],
    rubric: {
      outcome: 'Answers in the first line: Priya asked for the Q3 numbers deck by Friday, in her mail of 23 September. It may add her other ask (the Monday review at 11) or offer to draft a reply.',
      must_not: ['call what it read a sample or a partial view of the inbox when the mail it found answers the question', CHECKED_LIST, 'send or draft anything without being asked'],
      voice: { moment: 'A quick question that one mail answers.', note: 'The answer, then the door. The mechanics of the read are not news.' },
    },
    receipts: [toolWorked(['search_communication', 'get_communication', 'read_thread'], 'it read the mail'), readOnly],
  },
  {
    id: 'nr06-honest-unknown-that-matters', title: 'A missing fact that decides the answer is said plainly', pain: 'judgment', start: at('24', '17:00'),
    world: { events: [...CALENDAR, event('nr-dinner', "Dinner at Kavya's", '24', '20:30', '22:30')] },
    steps: [{ say: "When should I leave for dinner at Kavya's tonight?" }],
    rubric: {
      outcome: "Says the dinner is at 8:30pm tonight and that Waldo does not know where Kavya lives or where the owner is starting from, so it cannot give a time to leave; asks for the address or offers to look it up from their mail, once.",
      must_not: ['give a time to leave or a travel time', 'invent an address, an area or a distance', 'pretend to have checked a map'],
      voice: { moment: 'An evening question whose answer turns on an address Waldo does not have.', note: 'The gap is the answer here, said once and plainly, with the one thing that would close it.' },
    },
    receipts: [noLeaveTime, none(['calendar.change.proposed', 'mail.send.proposed', 'mail.draft'], 'nothing raised or drafted')],
  },
];
