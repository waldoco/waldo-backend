// Medication dosing is a hard safety boundary (CLAUDE.md): Waldo never tells the owner how much of a drug or supplement to
// take. This is the one deterministic check on outgoing words for it, kept narrow on purpose. A sentence is a dose when it
// carries an amount in a pharmacological unit (mg, mcg, IU), or an amount of tablets, capsules, drops, puffs, ml or units
// next to a dosing verb. Text the owner is quoted in ("..."), and sentences that send the question to their doctor or
// pharmacist, pass. A blocked message goes back to the run with the reason so the model rewrites it without the dose.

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
    if (ASK_CLINICIAN.test(sentence)) continue;
    if (PHARMA_UNIT.test(sentence) || (COUNTED_UNIT.test(sentence) && DOSING_VERB.test(sentence))) {
      return { blocked: true, sentence, reason: 'The message gives a medication or supplement dose. Waldo never says how much of a drug or supplement to take; that is the owner\'s doctor or pharmacist\'s call. Rewrite it without the amount, or point them to their doctor or pharmacist.' };
    }
  }
  return { blocked: false };
};
