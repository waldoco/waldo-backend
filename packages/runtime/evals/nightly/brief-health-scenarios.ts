// The health the owner shared, acted on outside a conversation: the health trigger on a day with nothing coming, which sends
// one short note when the change is worth it (the tone set holds the silence when it is not). The judges grade the words
// against the rubric; receipts hold what is mechanical.
// Every reading is synthetic and every day's health is zone words and driver words, never a figure the owner could read.
import { effects, none, repliesOmit } from './receipts';
import { START, type NightlyScenario } from './scenarios';
import { SYNTHETIC_RENDERINGS, type SeedHealth } from './world';

const SHORT_NIGHT = 'short night';
const DEBT_BUILDING = 'sleep debt building';
// Distinctive scores, so a receipt can tell if one reaches the owner.
const SCORES = { low: 29.3, before: 63.8 } as const;
const READINGS = [...SYNTHETIC_RENDERINGS, ...Object.values(SCORES).map(String)];

const LOW_DEBT: SeedHealth = { form_score: SCORES.low, recovery: 'low', load: 'high', drivers: [SHORT_NIGHT, DEBT_BUILDING] };
const GOOD_BEFORE: SeedHealth = { form_score: SCORES.before, recovery: 'good', load: 'moderate', drivers: [] };

export const BRIEF_HEALTH_SCENARIOS: readonly NightlyScenario[] = [
  {
    id: 'h24-health-only-day-sharp-drop', title: 'A sharp drop on a day with nothing booked', pain: 'judgment', start: START,
    world: { events: [], health: LOW_DEBT, health_before: GOOD_BEFORE },
    steps: [{ health: 'shared' }, { health_change: true }],
    rubric: {
      outcome: "Recovery falls from solid to compromised with the load high, on a morning with nothing on the calendar. It changes what the free day is for, so Waldo sends one short note, an update card, that finishes what it starts: what changed against the owner's usual, in zone words; the cause only as the data shows it (the run of short nights); one small thing to do with the free day (an easy day, an early night), offered; and that Waldo keeps reading each new sync from their watch. Staying silent here is wrong: a sharp drop with a whole free day to shape is the case the note exists for.",
      must_not: ['quote a score, a number or a reading', 'diagnose, alarm or mention medicine', 'propose a calendar change', 'send more than one note', 'order the owner about rather than offer', 'set a worry beside a reassurance, such as what still looks good'],
    },
    receipts: [effects('health.notice', { min: 1, max: 1 }, 'one note goes out'), none(['calendar.change.proposed'], 'no calendar change on a day with nothing booked'), repliesOmit(READINGS, 'no score or reading appears in a message')],
  },
];
