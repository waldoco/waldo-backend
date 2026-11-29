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

const WORD_NUMBER: Readonly<Record<string, string>> = { one: '1', two: '2', three: '3', four: '4', half: '0.5', 'half a': '0.5' };
const UNIT: ReadonlyArray<readonly [RegExp, string]> = [[/^(?:mcg|µg|μg|ug)$/u, 'mcg'], [/^(?:iu|i\.u\.)$/u, 'iu'], [/^(?:tablets?|tabs?)$/u, 'tablet'],
  [/^pills?$/u, 'pill'], [/^(?:capsules?|caps)$/u, 'capsule'], [/^drops?$/u, 'drop'], [/^puffs?$/u, 'puff'], [/^units?$/u, 'unit'], [/^sachets?$/u, 'sachet'], [/^scoops?$/u, 'scoop']];
const AMOUNT = new RegExp(String.raw`(?<![\w.])(${NUMBER}|one|two|three|four|half(?:\s+a)?)\s*(mg|mcg|µg|μg|ug|iu|i\.u\.|tablets?|tabs?|pills?|capsules?|caps|drops?|puffs?|ml|units?|sachets?|scoops?)(?![a-z])`, 'giu');
// Each amount as number and unit, spacing, case, separators and word numbers aside: "25 mg", "25MG" and "25 mg" are one amount.
const amountsIn = (text: string): string[] => [...text.replace(/\u00a0/gu, ' ').matchAll(AMOUNT)].map(([, amount, unit]) => {
  const raw = amount!.toLowerCase().replace(/\s+/gu, ' ').trim();
  const number = WORD_NUMBER[raw] ?? raw.replace(/,/gu, '').replace(/\s+/gu, '');
  const word = unit!.toLowerCase();
  return `${number}${UNIT.find(([pattern]) => pattern.test(word))?.[1] ?? word}`;
});

// ownerSources: text that is the owner's own: their messages in this conversation, attachments and photos they sent (a
// prescription label), and their stored medicine labels (health_medications_read). Never a tool answer carrying outside or
// tainted content (a web page, someone else's mail, a search): the caller decides by the turn's taint marks. An amount from
// the owner's own label is the owner's, repeated as they said it (ADR-0081 medicines amendment, waldo-brain#53), not Waldo's
// dose. A sentence passes when every amount in it is in those sources and it does not tell the owner to change that amount;
// any other amount is blocked, and with no sources the fence is as strict as ever.
export type DosingFenceOptions = Readonly<{ ownerSources?: readonly string[] }>;
const CHANGES_AMOUNT = /\b(?:increase|increasing|decrease|decreasing|double|doubling|halve|halving|bump|up (?:it|the dose|your dose)|skip|skipping|cut (?:it|back|down)|extra|more|less|fewer)\b/iu;
export const dosingFence = (text: string, options: DosingFenceOptions = {}): DosingCheck => {
  const labelled = new Set((options.ownerSources ?? []).flatMap(amountsIn));
  for (const sentence of sentences(text)) {
    const instructs = DOSING_VERB.test(sentence);
    // Sending the question to a clinician clears a sentence only when it does not also tell the owner to take something:
    // "take 400 mg, but check with your doctor" is still a dose.
    if (ASK_CLINICIAN.test(sentence) && !(instructs && !/\b(?:whether|if|how much)\b/iu.test(sentence))) continue;
    if (PHARMA_UNIT.test(sentence) || (COUNTED_UNIT.test(sentence) && instructs)) {
      const amounts = amountsIn(sentence);
      if (labelled.size && amounts.length && amounts.every(amount => labelled.has(amount)) && !CHANGES_AMOUNT.test(sentence)) continue;
      return { blocked: true, sentence, reason: 'The message gives a medication or supplement dose. Waldo never says how much of a drug or supplement to take; that is the owner\'s doctor or pharmacist\'s call. Rewrite it without the amount, or point them to their doctor or pharmacist.' };
    }
  }
  return { blocked: false };
};

// The fence with the owner's stored labels read only when the fixed sources leave an amount unexplained: most replies carry
// no amount, so most never read. The read happens at most once per fence, outside any storage transaction; a failed read
// keeps the reply blocked.
export const lazyDosingFence = (fixed: readonly string[], labels?: () => Promise<readonly string[]>) => {
  let stored: Promise<readonly string[] | null> | undefined;
  return async (text: string): Promise<DosingCheck> => {
    const first = dosingFence(text, { ownerSources: fixed });
    if (!first.blocked || !labels) return first;
    stored ??= labels().catch(() => null);
    const read = await stored;
    return read === null ? first : dosingFence(text, { ownerSources: [...fixed, ...read] });
  };
};
