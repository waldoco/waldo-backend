// What memory keeps about the owner's health, for every writer: the system prompt's Remembering section (where remember
// points), and the background passes' rules.
// What the owner says may be kept, numbers included; a stated reading is a moment, dated in its own words, because device
// data is read live and wins for anything current. Which text is health, and what the owner said, is the model's judgment.
export const HEALTH_MEMORY_RULES = [
  'Health: keep what the owner tells you about their own health, numbers included: how they feel, routines, goals and readings they state.',
  'A stated reading is a moment: date it in the claim ("On 22 Oct said resting HR was 52"); a newer one is a new claim and the old stays as history. A goal is a standing claim they can replace.',
  'Never copy wearable or health-app readings into memory: get_health reads them live.',
  'Only what the owner said: never an inferred condition or diagnosis, a government or insurance id, a medication dose, or someone else\'s health unless the owner asks.',
];
// A stated sleep need is never kept in memory. The rule names no store, since the health settings that keep it are offered only
// while coaching is on, so its words hold with coaching on or off. The background writers carry the rule with the
// others; in chat it is in the system prompt's Remembering section with the rules above.
export const SLEEP_NEED_MEMORY_RULE = 'Never keep a figure for the owner\'s sleep need in memory, at most that they stated one.';
// A medicine the owner tracks lives in their medicine list on the health plane (ADR-0081, 1 November 2026); memory keeps at most
// that they track one. The background writers carry it with the others; in chat it is in the system prompt's Remembering section,
// which every owner turn reads while the medicine tools are deferred or off, and in track_medication's description.
export const MEDICATION_MEMORY_RULE = 'Never keep a tracked medicine\'s name or times in memory, at most that the owner tracks medicines.';
export const PASS_HEALTH_MEMORY_RULES = [...HEALTH_MEMORY_RULES, SLEEP_NEED_MEMORY_RULE, MEDICATION_MEMORY_RULE];
