// What memory keeps about the owner's health, for every writer: the system prompt's Remembering section (where remember
// points), and the background passes' rules.
// What the owner says, and Waldo's own reads, may be kept, numbers included (owner ruling, 1 December 2026); a reading is a
// moment, dated, because synced series are read live and win for anything current. Which text is health is the model's judgment.
export const HEALTH_MEMORY_RULES = [
  'Health: keep what the owner tells you about their own health, numbers included: how they feel, routines, goals and readings they state.',
  'A stated reading is a moment: date it in the claim ("On 22 Oct said resting HR was 52"); a newer one is a new claim and the old stays as history. A goal is a standing claim they can replace.',
  'Your own reads of their health may be kept too, numbers included, dated and marked as yours. Synced wearable series stay where get_health reads them live, not copied in whole.',
  'A condition the owner names in their own words is kept, dated, as theirs; your own read stays an observation marked as yours, never a diagnosis. Keep no government or insurance id, and no one else\'s health unless the owner asks.',
];
// A stated sleep need is a dated moment like any stated reading; the health settings hold the current figure while coaching is on.
// The background writers carry the rule with the others; in chat it is in the system prompt's Remembering section.
export const SLEEP_NEED_MEMORY_RULE = 'A sleep need the owner states is kept as a dated moment; with coaching on, their health settings hold the current one.';
// A medicine the owner tracks lives in their medicine list on the health plane (ADR-0081, 1 November 2026), so memory points to it
// rather than copying it. The background writers carry it with the others; in chat it is in the Remembering section and in
// track_medication's description.
export const MEDICATION_MEMORY_RULE = 'Tracked medicines live in the medicine list: read it with list_medications, not a copy in memory.';
export const PASS_HEALTH_MEMORY_RULES = [...HEALTH_MEMORY_RULES, SLEEP_NEED_MEMORY_RULE, MEDICATION_MEMORY_RULE];
