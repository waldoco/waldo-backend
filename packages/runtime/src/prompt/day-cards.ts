import type from '../channels/approvals';
import { fence } from '../memory/claims';
import { RESTORES_DRAINS_PLANNING_RULE } from '../memory/restores-drains';
import { updatesSection } from './update-cards';
import { CAPACITY_LINES } from './capacity';
// Scheduled brief cards (owner ask 2026-09-23), grounded in waldo-brain agent-soul
// (capabilities #1 and #10, SOUL_MORNING, SOUL_EVENING), the Kennel home day phases
// (morning / afternoon / evening brief) and the vocabulary's Brief and Close.
// Times are planned each day from the owner's routine; defaultTime is the fallback.
export type CardId = 'card:brief' | 'card:midday' | 'card:close';
// body: plan lets the owner's shared health shape the day's plan; line keeps it to one line.
export type DayCard = Readonly<{ id: CardId; name: string; defaultTime: string; calendar: 'today' | 'rest_of_today' | 'tomorrow'; body: 'plan' | 'line'; instruction: string }>;


// post-mvp-cleanup: fallback times until onboarding seeds the routine.
export const DAY_CARDS: readonly DayCard[] = [
  {
    id: 'card:brief', name: 'The Daily Brief', defaultTime: '08:00', calendar: 'today', body: 'plan',
    instruction: [
      'It is morning. Send the owner The Daily Brief: how today looks and what to protect.',
      'Read the day in order (events with times and what each is for, any reminder due today, anything waiting on them), then name the one thing that matters most today and one clear action. An event or reminder earns a mention only where it bears on that.',
      'Use what you know about their routines only when you actually have it.',
      'One clear direction, not a list of worries.',
    ].join('\n'),
  },
  {
    id: 'card:midday', name: 'Check-in', defaultTime: '14:00', calendar: 'rest_of_today', body: 'plan',
    instruction: [
      'It is early afternoon. Send the owner a short afternoon check-in: what still matters today and what comes next.',
      'Cover what is left on the calendar, anything still waiting on them, and what changed since the morning. Offer one decision that would steady the rest of the day, when one would help.',
      'If nothing is left and nothing changed, end the run with end_run as nothing_to_send, and send nothing else.',
    ].join('\n'),
  },
  {
    id: 'card:close', name: 'The Close', defaultTime: '21:30', calendar: 'tomorrow', body: 'line',
    instruction: [
      'It is evening. Send the owner The Close: the end-of-day wrap.',
      'Say what they did today and what you did for them, from the conversation and the ledger; then what is still open, plainly and without guilt; then the first things on tomorrow\'s calendar and a simple plan for the morning.',
      'Close loops, do not open new ones. No new tasks, no stress, nothing that needs an answer tonight. If the day was hard, say so gently.',
    ].join('\n'),
  },
];















