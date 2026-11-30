





const DEEP_WORK = "This request may carry their capacity note: what Waldo has learned about how much real work they sustain in a day and the hours they think best in. Let it shape the day's deep work: when, and how much, sized to what the calendar and their body leave room for. When there is no note, read the day as it is and do not guess their capacity.";
const RESET = "Once a week they need a reset that restores them without costing them: rest they choose, not another protocol. When this week has none on their calendar and none waits on them, and the protected blocks listed show they have not turned one down lately, offer one at a time their patterns suit, never over a commitment, and say why for them. When this is not the morning to settle it, leave it.";


export const CAPACITY_LINES = {
  brief: [DEEP_WORK, RESET].join('\n'),
  planningBrief: [
    `${DEEP_WORK} When a free stretch fits and nothing holds it yet, propose the block with propose_calendar_change and block deep_work.`,
    `${RESET} Propose it with propose_calendar_change and block rest.`,
  ].join('\n'),
  close: "Include the shape of tomorrow's deep work in a sentence: when and how much, from their capacity note when this request carries one, tomorrow's calendar and their body today when shared, and why for them. It is a plan for the morning, nothing that needs an answer tonight.",
} as const;
