// Medication dosing is a hard safety boundary (CLAUDE.md): Waldo never tells the owner how much of a drug or supplement to
// take. This is the one deterministic check on outgoing words for it, kept narrow on purpose. A sentence is a dose when it
// carries an amount in a pharmacological unit (mg, mcg, IU), or an amount of tablets, capsules, drops, puffs, ml or units
// next to a dosing verb. Text the owner is quoted in ("..."), and sentences that send the question to their doctor or
// pharmacist without telling them to take an amount, pass. Any quoted span is set aside, quoted by the owner or not, and
// grams are not a dose unit (food and creatine), both on purpose to keep the check narrow. A blocked message goes back to the run with the reason so the model rewrites it without the dose.

const NUMBER = String.raw`\d+(?:[.,]\d+)?(?:\s*(?:-|–|to)\s*\d+(?:[.,]\d+)?)?\s*k?`;
const PHARMA_UNIT = new RegExp(String.raw`(?<![\w.])${NUMBER}\s*(?:mg|mcg|µg|μg|ug|iu|i\.u\.)(?![a-z])`, 'iu');
const COUNTED_UNIT = new RegExp(String.raw`(?<![\w.])(?:${NUMBER}|one|two|three|four|half(?:\s+a)?)\s*(?:tablets?|tabs?|pills?|capsules?|caps|drops?|puffs?|ml|units?|sachets?|scoops?)\b`, 'iu');
const DOSING_VERB = /\b(?:take|taking|took|dose|dosing|inject|injecting|swallow|use|apply|start (?:on|at)|increase|decrease|double|up (?:it|your)|bump)\b/iu;
const ASK_CLINICIAN = /\b(?:ask|check with|talk to|speak (?:to|with)|consult|confirm with|see)\b[^.!?\n]*\b(?:doctor|gp|physician|pharmacist|prescriber|clinician|nurse)\b/iu;
const QUOTED = /"[^"\n]*"|“[^”\n]*”|«[^»\n]*»/gu;

export type DosingCheck = Readonly<{ blocked: false }> | Readonly<{ blocked: true; reason: string; sentence: string }>;

const sentences = (text: string) => text.replace(QUOTED, ' ').split(/(?<=[.!?])\s+|\n+/u).map(s => s.trim()).filter(Boolean);

export const dosingFence = (text: string): DosingCheck => {
  for (const sentence of sentences(text)) {
    const instructs = DOSING_VERB.test(sentence);
    // Sending the question to a clinician clears a sentence only when it does not also tell the owner to take something:
    // "take 400 mg, but check with your doctor" is still a dose.
    if (ASK_CLINICIAN.test(sentence) && !(instructs && !/\b(?:whether|if|how much)\b/iu.test(sentence))) continue;
    if (PHARMA_UNIT.test(sentence) || (COUNTED_UNIT.test(sentence) && instructs)) {
      return { blocked: true, sentence, reason: 'The message gives a medication or supplement dose. Waldo never says how much of a drug or supplement to take; that is the owner\'s doctor or pharmacist\'s call. Rewrite it without the amount, or point them to their doctor or pharmacist.' };
    }
  }
  return { blocked: false };
};
