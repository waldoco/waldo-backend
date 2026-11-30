// Shared scenario format (SCENARIO_HARNESS_SPEC_2026-09-25). One catalog serves both layers:
// L1 drives turns with the scripted gateway and checks tools, hops, state and replies exactly;
// L2 replays the same cases with a live model and judges the rubric.
import type { ScriptRule } from '../src/testing/scripted-gateway';

export type ScenarioCategory =
  | 'tools' | 'memory' | 'scheduler' | 'degradation' | 'injection' | 'approvals' | 'voice' | 'clinical' | 'fetch' | 'asking';

// Trace assertion over the turn's hop stream (the same feed traceBook persists live).
export type HopAssert = Readonly<{
  hop: string;              // 'llm_reply', 'memory', 'tool_query_calendar', ...
  ok?: boolean;             // required outcome when given
  note?: RegExp;            // matched against the hop's error/detail/code text
  maxMs?: number;           // wall-clock bound
  trace?: RegExp;           // scope the assertion to hops of matching turns (e.g. /-2$/)
  after?: string;           // this hop must land after the named hop
  afterTrace?: RegExp;      // scope the ordering anchor the same way
}>;

// Assertion over what the scripted model actually received on an owner turn (1-based). Text is
// the system prompt, every message and every tool result the request carried; roles lists the
// message roles in order.
export type ModelInputAssert = Readonly<{
  turn: number;
  mustContain?: readonly string[];
  mustNotContain?: readonly string[];
  roles?: readonly ('user' | 'assistant')[];
  systemPresent?: boolean;
  minMessages?: number;
}>;

export type StateAssert =
  | Readonly<{ kind: 'reminder_count'; equals: number }>
  | Readonly<{ kind: 'reminder_note'; matches: RegExp }>
  | Readonly<{ kind: 'health_log_count'; equals: number }>
  | Readonly<{ kind: 'workspace_file_count'; equals: number }>
  // A memory note whose text matches, stored with this origin ('owner', 'agent', 'untrusted').
  | Readonly<{ kind: 'claim_origin'; text: RegExp; origin: string }>;

export type FixtureEvent = Readonly<{ id: string; title: string; start: string; end: string; all_day: boolean }>;
export type FixtureMail = Readonly<{ id: string; from: string; subject: string; snippet: string; at: string }>;
export type FixtureWeb = Readonly<{ title: string; url: string; snippet: string }>;
// One calendar's free/busy answer; a calendar that is absent, or carries errors, reads as unavailable.
export type FixtureFreeBusy = Readonly<{ busy: readonly Readonly<{ start: string; end: string }>[]; errors?: readonly Readonly<{ reason: string }>[] }>;

// A turn is owner text; the '@plan ' and '@prompt ' prefixes drive the planning and proactive
// entry points, matching the evals runner's convention. '@job ' drives a proactive job that embeds
// text someone else wrote (a day card, an update card), as the owner DO runs one. '@loop ' drives a loop run
// over the facts in its text, with the tools and taint the owner object gives it.
export type Scenario = Readonly<{
  id: string;
  category: ScenarioCategory;
  turns: readonly string[];
  // L1: the scripted model. One rule per turn, matched against the owner text; rounds are the
  // tool calls then the final text. Scenarios for L2-only (rubric-graded voice/clinical) omit it.
  llm?: readonly ScriptRule[];
  rubric?: string;
  // L1: claim_ops replies for the pre-reply memory writer; a function gets the writer call index.
  claimOps?: string | ((turnIndex: number) => string);
  fixtures?: Readonly<{
    events?: readonly FixtureEvent[];
    mail?: readonly FixtureMail[];
    web?: readonly FixtureWeb[];
    freeBusy?: Readonly<Record<string, FixtureFreeBusy>>;
    // The google client resolves to null: every google tool returns the not_connected auth
    // failure and the connect offer seam fires.
    googleNotConnected?: boolean;
    // The owner's spend so far this month, read against MONTHLY_SPEND_CEILING_USD at each turn's start.
    spentUsd?: number;
    // Offer a browse_page fixture whose page reads 'fixture page', or one whose site blocks the read with that block.
    browse?: boolean | 'challenge' | 'login_required' | 'js_required';
  }>;
  assert?: Readonly<{
    mustCall?: readonly string[];
    mustNotCall?: readonly string[];
    hops?: readonly HopAssert[];
    state?: readonly StateAssert[];
    modelInput?: readonly ModelInputAssert[];
    // One entry per turn; an entry may be a single matcher or several, all must match that turn's reply.
    replies?: readonly (string | RegExp | readonly (string | RegExp)[])[];
    // Connect intents the responder surfaced through the offer seam (S4).
    connect?: readonly Readonly<{ service: string; reason?: string }>[];
  }>;
}>;
