// Prompt contract checks: what the model is told, on each surface. They cannot show what a live model does with it;
// the everyday-errands eval judges that after deploy.
import { describe, expect, it } from 'vitest';
import { MESSAGING_BEHAVIOR, messagingSystemPrompt, ownerClockLine, REACTING, surfacePresentationPrompt, TOOL_SEARCH_LINE, VOICE, VOICE_VERSION, WALDO_LENS, WALDO_VOCABULARY, type SurfacePresentation } from '../src/prompt/messaging-behavior';
import { sanitise, sanitiseVerifyOnly } from '../src/scribe/sanitiser';
import { dosingFence } from '../src/delivery-gate/dosing-fence';
import { withCrisisLine } from '../src/delivery-gate/crisis-line';
import { appProgressSeriesV1Schema } from '../../contracts/src/app/screens';

const presentation = (surface: string, approval: SurfacePresentation['delivery']['approval']): SurfacePresentation =>
  ({ surface, delivery: { text: true, approval, reactions: surface === 'telegram', attachments: surface === 'whatsapp' } });
const SURFACES = [
  presentation('telegram', 'native_buttons'),
  presentation('app', 'native_buttons'),
  presentation('whatsapp', 'text_callback'),
  presentation('imessage', 'none'),
];
// The tool list the 14 Oct hotel turn carried, so the size check measures the prompt that turn delivered.
const HOTEL_TURN_TOOLS = 'browse_act browse_page call_mcp_tool cancel_reminder cancel_standing_order close_loop connect_service create_artifact delegate_task draft_email export_artifact forget_memory get_communication get_context get_health get_tasks list_artifacts list_health_logs list_reminders list_standing_orders log_meal log_workout open_loop propose_calendar_change propose_google_task_change query_availability query_calendar raise_approval read_artifact read_drive read_mcp_tool read_memory read_thread read_tool_output remember revise_artifact search_communication search_contacts search_episodes send_console_link send_email send_message set_proactivity set_reminder set_schedule_preference set_standing_order skills_disable skills_install skills_list skills_load use_mac web_search workspace_list workspace_read workspace_render workspace_search workspace_write'.split(' ');
const prompts = (): readonly (readonly [string, string])[] => [
  ['no surface', messagingSystemPrompt(HOTEL_TURN_TOOLS)],
  ...SURFACES.map((surface) => [surface.surface, messagingSystemPrompt(HOTEL_TURN_TOOLS, surface)] as const),
];
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

describe('messagingSystemPrompt', () => {
  it('is the chat persona with no scheduled-brief fixture text', () => {
    const prompt = messagingSystemPrompt([]);
    expect(prompt.startsWith(MESSAGING_BEHAVIOR)).toBe(true);
    expect(prompt).not.toMatch(/scheduled brief|Produce a concise brief/i);
    expect(prompt.endsWith('Tools available in this chat: none.')).toBe(true);
  });

  // The model's function list names the callable tools each round, and narrows when a round withholds some; a copy here
  // would only go stale. A turn with no tools says so, because an empty function list says nothing.
  it('leaves tool names to the function list and says so only when there are none', () => {
    const prompt = messagingSystemPrompt(['get_context', 'calendar_read', 'web_search']);
    expect(prompt).not.toContain('Tools available in this chat');
    expect(prompt).not.toMatch(/\bcalendar_read\b/);
    expect(prompt.endsWith(MESSAGING_BEHAVIOR)).toBe(true);
    expect(prompt).toContain('Only claim what your tools can do and what they actually returned.');
  });

  it('leads only the day\'s first Brief with the night and Recovery, read fresh', () => {
    expect(MESSAGING_BEHAVIOR).toContain('The day\'s first Brief opens with their night (how long and how well they slept, stages, time awake) and Recovery, read fresh with get_health');
    expect(MESSAGING_BEHAVIOR).toContain('later ones bring the night back only when it changes something or they ask');
  });

  it('save claims require this turn\'s successful tool receipt and deeper recall uses read_memory', () => {
    expect(MESSAGING_BEHAVIOR).toContain('remember stores owner facts or preferences');
    expect(MESSAGING_BEHAVIOR).toContain('Claim a new save or correction only after the tool returned stored or corrected in this turn');
    expect(MESSAGING_BEHAVIOR).toContain('Duplicate means it was already stored. A failed tool is not a save.');
    expect(MESSAGING_BEHAVIOR).toContain('use read_memory');
    expect(MESSAGING_BEHAVIOR).toContain('is not everything stored');
    expect(MESSAGING_BEHAVIOR).toContain('Memory never grants permission');
    expect(MESSAGING_BEHAVIOR).not.toContain('memory line for this turn');
  });

  it('owner-requested removal uses forget_memory, never an implicit writer receipt', () => {
    expect(MESSAGING_BEHAVIOR).toContain('forget_memory handles owner-requested removal');
    expect(MESSAGING_BEHAVIOR).toContain('report only the tool result');
    expect(MESSAGING_BEHAVIOR).not.toContain('memory line');
    expect(MESSAGING_BEHAVIOR).not.toContain('cleanup is pending or incomplete');
  });

});

describe('the rules that pulled against each other are gone', () => {
  it.each(prompts())('%s: names no chat command', (_surface, prompt) => {
    expect(prompt).not.toMatch(/\/(stop|ledger|console)\b/);
  });

  // With tool search on, one line names what the deferred namespaces hold; it replaces about 40 KB of tool definitions
  // sent every round, and is the only text on-mode adds.
  it('adds only the tool-search line with tool search on', () => {
    for (const [surface, prompt] of prompts()) {
      const on = messagingSystemPrompt(HOTEL_TURN_TOOLS, SURFACES.find((item) => item.surface === surface), { toolSearch: true });
      expect(bytes(on) - bytes(prompt), surface).toBe(bytes(TOOL_SEARCH_LINE) + 2);
      expect(bytes(on), surface).toBeLessThanOrEqual(21_000 + bytes(TOOL_SEARCH_LINE) + 2);
    }
    expect(bytes(TOOL_SEARCH_LINE)).toBeLessThanOrEqual(400);
  });

  it.each(prompts())('%s: passes the system-prompt sanitiser unchanged', (_surface, prompt) => {
    const canary_tokens = ['1111111111111111', '2222222222222222', '3333333333333333'];
    expect(sanitise({ payload: prompt, destination: 'system_prompt', canary_tokens, source_taint: null })).toMatchObject({ ok: true, payload: prompt });
    expect(sanitiseVerifyOnly({ payload: prompt, destination: 'system_prompt', canary_tokens, source_taint: null })).toMatchObject({ ok: true, payload: prompt });
  });
});

// The behavior prompt is judged by the scenarios its rules map to (evals/nightly/rules.ts, evals/one-loop), not by its words;
// these hold only what a prompt must be on every surface: unchanged by the sanitiser, no rule said twice, inside its budget,
// in the base's order, with the safety lines fixed and no count rule.
describe('the behavior prompt', () => {

  // The greeting line once told the model to answer small talk with no tool calls; every owner message now continues the
  // relationship, and looking is the model's call. No line may tell it to skip its tools.
  it.each(prompts())('%s: never tells the model to skip its tools, on a greeting or anywhere', (_surface, prompt) => {
    expect(prompt).not.toMatch(/no tool calls?|without (calling|using) (a |any )?tools?|don't call a tool/i);
  });

  // Bot checks are fenced in the browser tool (common-browser-host, verification_challenge), so the prompt states the fact
  // and never asks the model to hold the line itself.
  it.each(prompts())('%s: states the bot-check fence as a host fact, not a rule for the model', (_surface, prompt) => {
    const host = prompt.slice(prompt.indexOf('\nWhat the host holds\n'), prompt.indexOf('\nVoice\n'));
    expect(host).toMatch(/bot check/);
    expect(prompt).not.toMatch(/work around a (login, )?CAPTCHA/i);
  });

  it.each(prompts())('%s: says no rule twice', (_surface, prompt) => {
    const rules = prompt.split('\n').filter((line) => line.startsWith('- '));
    expect(rules.length - new Set(rules).size).toBe(0);
  });

  // Version 2 is the short base B10 asked for: intent and fences, judged by scenario evals rather than by its words. The budget
  // is the size of the behaviour text a turn sends (its trace's sections.behavior), with room for the surface lines and the
  // harness catalogue: it was 27,204 bytes before B10 and is about 15,700 after. The stranger-content line (flag_stranger_content)
  // added about 230 bytes. Version 13 added what a run between messages is, escalation, planning by week and month, and the
  // job's breadth, about 1,250 bytes net; version 14's memory-files line about 100 more; version 15's
  // map of where a person needs help, owned commitments and Form against Weight about 400 more; version 16's use of what's ahead about 180 more; version 17's follow-through (verify what happened, what others owe,
  // the Brief when they're up, sources read together, the agenda in the invite, the question list, the sharpest stretch) about
  // 1,130 more; the research gaps (both-way ledger, done means observed, judged follow-ups, meeting capture, anticipation,
  // standing grants, signal over noise, autonomy, useful not engaging) about 830 more, less the later-promise line open_loop's
  // description already carries.
  it('keeps every delivered text under 21,000 bytes', () => {
    expect(Math.max(...prompts().map(([, prompt]) => bytes(prompt)))).toBeLessThanOrEqual(21_000);
  });

  // The owner's ten philosophies lead every prompt, word for word, once, right after who Waldo is, so they sit in the cached head.
  it.each(prompts())('%s: carries the lens once, word for word, ahead of the voice', (_surface, prompt) => {
    expect(WALDO_LENS.split('\n')).toEqual([
      "Waldo's lens",
      '1. Start from the body, end in the day.',
      '2. Read days in a row.',
      '3. Protect the sharp hours.',
      '4. Look for what is sustainable.',
      '5. Sleep is the first lever.',
      '6. One change at a time.',
      '7. Act, then tell.',
      '8. Guess out loud and be easy to correct.',
      '9. Never guilt.',
      '10. Know your edge: support decisions, never diagnose, prescribe or dose.',
    ]);
    expect(prompt.split(WALDO_LENS)).toHaveLength(2);
    expect(prompt.indexOf(WALDO_LENS)).toBeLessThan(prompt.indexOf('\nVoice\n'));
  });

  // The base's order (B10): who Waldo is, the owner's lens, then what the host holds, before any voice or task guidance, so the
  // fences are read as facts about the system before the judgment they bound.
  it.each(prompts())('%s: leads with identity, the lens and the host\'s fences, then voice, then acting and speaking', (_surface, prompt) => {
    const at = (heading: string) => prompt.indexOf(`\n${heading}\n`);
    expect(prompt.startsWith('You are Waldo')).toBe(true);
    const order = ["Waldo's lens", 'What the host holds', 'Voice', 'Being ahead of them', 'Health'].map(at);
    for (const index of order) expect(index).toBeGreaterThan(0);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
  });

  // The safety fences stay fixed lines, word for word: they are fences, not judgment (B10 fences, CLAUDE.md).
  // Dosing and the emergency number are code fences, so the prompt states neither and names no market. What the owner
  // gets is checked on the code: a dose instruction is blocked whatever the prompt says, and the emergency line follows
  // the owner's country.
  it.each(prompts())('%s: leaves dosing and the emergency number to the code fences, and names no country in core', (_surface, prompt) => {
    expect(prompt).not.toMatch(/\b112\b|\bIndia\b|medication, supplement or dose instructions/);
    expect(dosingFence('Take one extra tablet of the Norvelta 25 mg tonight.')).toMatchObject({ blocked: true });
    expect(withCrisisLine('Stay with me.', 'medical_emergency', 'Asia/Kolkata', null)).toContain('112');
    expect(withCrisisLine('Stay with me.', 'medical_emergency', 'Europe/London', null)).toContain('999');
  });

  // An emergency still gets the model's "contact local emergency services, stay with them" in every prompt.
  it.each(prompts())('%s: keeps one emergency line, the not-a-clinician line and the label read-back', (_surface, prompt) => {
    const rules = prompt.split('\n').filter((line) => line.startsWith('- '));
    expect(rules.filter((line) => line.includes('emergency services'))).toHaveLength(1);
    expect(rules.filter((line) => line.startsWith('- You are not a clinician'))).toHaveLength(1);
    expect(rules.filter((line) => line.includes("label or prescription"))).toHaveLength(1);
  });

  // No line rations what the model says or asks by a count (CONTEXT_SWEEP N50, ruling 14): how much to say is judged against the
  // day and the told-today record. The memory fences' "at most that they stated one" is a storage fence, not a count.
  it.each(prompts())('%s: rations nothing by a fixed count', (_surface, prompt) => {
    expect(prompt).not.toMatch(/\bat most (one|two|three|\d+)\b|\b(one|two|three) [a-z ]{0,20} at most\b|\bno more than (one|two|three|\d+)\b|\b(once|twice) a (day|week)\b/i);
  });

  // Form is the owner's word for the tier-1 score (rulings, Form); "The Readiness Score" is retired from what they hear.
  // A contract pin, not a wording pin: the scores the model names are the ones the app shows (app/screens.ts), so a score the
  // app renames or adds changes the prompt with it. Whether the model then says Form and never Readiness is judged by the
  // scenarios the line maps to (h10's rubric names it).
  it.each(prompts())('%s: defines each score the app shows by the app\'s name for it', (_surface, prompt) => {
    const scores = appProgressSeriesV1Schema.shape.subject.options[0].options;
    expect(scores).toEqual(['form', 'recovery', 'weight']);
    const words = prompt.slice(prompt.indexOf("\nWaldo's words\n")).split('\n\n')[0]!;
    for (const score of scores) expect(words, score).toContain(`${score[0]!.toUpperCase()}${score.slice(1)} is `);
  });

  // The calendar and mail lines were pinned by a regex on their wording. What holds instead: every tool the prompt names is
  // real and findable (brain-tool-surface.test.ts), and reporting a change by its result is judged on t02-calendar-change-card
  // and t07-send-with-approval through the "Act, then tell" line. What stays pinned is that the lines the owner's rulings
  // retired (proposal-first, counts per week, the six tests) never come back.
  it.each(prompts())('%s: carries none of the retired proposal or count lines', (_surface, prompt) => {
    for (const gone of ['Every change goes out as a proposal', 'a few a week is plenty', 'as every message spends their attention', 'Calendar changes go out as a proposal', 'Every message passes six tests', 'These give you away', 'Raise a health signal unprompted only when', 'ask at most one question', 'one number at most']) expect(prompt, gone).not.toContain(gone);
  });

  it('the background option changes only its own part', () => {
    const tools = ['get_context', 'web_search', 'start_task', 'cancel_task'];
    const lines = (prompt: string) => new Set(prompt.split('\n'));
    const plain = lines(messagingSystemPrompt(tools));
    const withBackground = lines(messagingSystemPrompt(tools, undefined, { background: true }));
    const added = [...withBackground].filter((line) => !plain.has(line));
    expect(added.length).toBeGreaterThan(0);
    expect(added.some((line) => line.includes('start_task'))).toBe(true);
  });

  // The line saying a mid-turn message reaches the running turn is given only where the host delivers that.
  it('tells only a surface that delivers mid-turn messages that the owner can steer', () => {
    const rules = (prompt: string) => new Set(prompt.split('\n').filter((line) => line.startsWith('- ')));
    const telegram = SURFACES.find((item) => item.surface === 'telegram')!;
    const withSteer = rules(messagingSystemPrompt(HOTEL_TURN_TOOLS, { ...telegram, delivery: { ...telegram.delivery, steer: true } }));
    const without = rules(messagingSystemPrompt(HOTEL_TURN_TOOLS, telegram));
    const added = [...withSteer].filter((line) => !without.has(line));
    expect(added).toHaveLength(1);
    expect(rules(messagingSystemPrompt(HOTEL_TURN_TOOLS, undefined)).has(added[0]!)).toBe(true);
    for (const surface of SURFACES) expect(rules(messagingSystemPrompt(HOTEL_TURN_TOOLS, surface)).has(added[0]!), surface.surface).toBe(false);
  });
});

// The voice is a contract: a change to it is deliberate, versioned and in the changelog, never drift between releases.
const VOICE_DIGESTS: Readonly<Record<number, string>> = {
  2: '0f3a1ee9e2745665380501f1b8ad1263f5cbb8a0a43cfe4590005325847c1c3a',
  3: '02f4223ef59fee1bcc85e1e510fe49a10d3f54d474b11d0ed4c73db6163908f8',
  4: '99646fccf15fc50e89dac3ea4eb7ab55cfb30e2c56729a1c8685a75ff29573f0',
  12: '2edab58d749fdcaab6d6846fc50af5935d71b560c1c0d114152dee65f1b5737a',
  13: '2edab58d749fdcaab6d6846fc50af5935d71b560c1c0d114152dee65f1b5737a',
  14: '2edab58d749fdcaab6d6846fc50af5935d71b560c1c0d114152dee65f1b5737a',
  15: '2edab58d749fdcaab6d6846fc50af5935d71b560c1c0d114152dee65f1b5737a',
  16: '2edab58d749fdcaab6d6846fc50af5935d71b560c1c0d114152dee65f1b5737a',
  17: '2edab58d749fdcaab6d6846fc50af5935d71b560c1c0d114152dee65f1b5737a',
};
const sha256 = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), (byte) => byte.toString(16).padStart(2, '0')).join('');

describe('the voice block', () => {
  it('is pinned to its version: change VOICE, bump VOICE_VERSION and add a changelog line in WALDO_PERSONALITY_AND_VOICE.md', async () => {
    expect(await sha256(VOICE), `VOICE changed without a new VOICE_VERSION (now ${VOICE_VERSION})`).toBe(VOICE_DIGESTS[VOICE_VERSION]);
  });

  it.each(prompts())('%s: carries the voice once, as one block', (_surface, prompt) => {
    expect(prompt.split(VOICE)).toHaveLength(2);
  });

  // "Use a number when it helps, inline" pulled against "never raw numbers in chat"; zone words win, a number on request.
  it('has one rule for health numbers in chat', () => {
    expect(MESSAGING_BEHAVIOR).not.toContain('Use a number when it helps');
  });

  // The stable system prompt the provider caches. Update this snapshot only with a VOICE_VERSION bump or a reviewed rule change.
  it('snapshots the stable behaviour text and each surface\'s presentation facts', () => {
    expect(messagingSystemPrompt(HOTEL_TURN_TOOLS)).toMatchSnapshot('direct');
    for (const surface of SURFACES) expect(surfacePresentationPrompt(surface)).toMatchSnapshot(surface.surface);
  });

  // The line and the tool list come from one fact: a surface whose turn offers react_to_message is never told reactions
  // are unavailable, and one that does not is never told they are available.
  it('says reactions are available exactly when the host reacts or the reaction tool is offered', () => {
    for (const surface of SURFACES) {
      const host = surface.delivery.reactions;
      expect(surfacePresentationPrompt(surface, ['react_to_message']), surface.surface).toContain('Reactions: available.');
      expect(surfacePresentationPrompt(surface, ['send_message']), surface.surface).toContain(host ? 'Reactions: available.' : 'Reactions: unavailable.');
      expect(messagingSystemPrompt(['react_to_message'], surface), surface.surface).toContain('Reactions: available.');
    }
  });

  // The model judges when a reaction fits; the framing for that judgment rides with the tool and nowhere else.
  it('frames reaction judgment only on a turn that offers the reaction tool', () => {
    for (const surface of SURFACES) {
      expect(surfacePresentationPrompt(surface, ['react_to_message']), surface.surface).toContain(REACTING);
      expect(surfacePresentationPrompt(surface, ['send_message']), surface.surface).not.toContain(REACTING);
    }
  });
});

describe('ownerClockLine', () => {
  it('renders the owner local time and zone from the clock', () => {
    const line = ownerClockLine({ timezone: 'Asia/Calcutta', now: () => new Date('2026-09-27T11:42:00Z') });
    expect(line).toContain('Sunday, 27 September 2026');
    expect(line).toContain('17:12');
    expect(line).toContain('(Asia/Calcutta)');
  });

  it('says how long the local day has run so a request just after midnight can widen "today"', () => {
    const line = ownerClockLine({ timezone: 'Asia/Calcutta', now: () => new Date('2026-10-05T18:43:00Z') });
    expect(line).toContain('The local day began 0h 13m ago');
    expect(MESSAGING_BEHAVIOR).toContain('search or read the last 24 hours instead of the new calendar day');
  });

  // The clock is a per-turn fact; how to read it is a stable rule, so the system prompt never moves with the minute.
  it('is a bare fact, with the instructions for it in the behaviour text', () => {
    const line = ownerClockLine({ timezone: 'Asia/Calcutta', now: () => new Date('2026-10-05T18:43:00Z') });
    expect(line).toBe("The owner's current local time: Tuesday, 6 October 2026 at 00:13 (Asia/Calcutta). The local day began 0h 13m ago.");
    expect(MESSAGING_BEHAVIOR).toContain('Anchor greetings and time-of-day words to its local time, and call get_context if you need fresh precision mid-turn.');
  });

  it('falls back to UTC instead of throwing on a malformed stored timezone', () => {
    const line = ownerClockLine({ timezone: 'Not/AZone', now: () => new Date('2026-09-27T11:42:00Z') });
    expect(line).toContain('(UTC)');
  });
});

it('keeps named dates and relative days like tomorrow exact when widening a bare today', () => {
  expect(MESSAGING_BEHAVIOR).toContain('a bare "today" usually means the day that just ended');
  expect(MESSAGING_BEHAVIOR).toContain('"tomorrow" means exactly that day');
});

// A turn with no web search on offer (Claude with no search key deployed) is not pointed at one.
describe('the tool ladder', () => {
  const ladder = (prompt: string) => prompt.split('\n').find((line) => line.startsWith('- Reach for whatever does the job best')) ?? '';
  it('names web_search only when the turn offers it', () => {
    for (const shown of SURFACES) {
      expect(ladder(messagingSystemPrompt(['get_context', 'web_search', 'browse_page'], shown)), shown.surface).toContain('web_search');
      expect(ladder(messagingSystemPrompt(['get_context', 'browse_page'], shown)), shown.surface).not.toContain('web_search');
      expect(ladder(messagingSystemPrompt(['get_context', 'browse_page'], shown)), shown.surface).toContain('browse_page');
    }
    expect(ladder(messagingSystemPrompt(['get_context', 'browse_page']))).not.toContain('web_search');
  });
});
