import { guardArtifactLinks, receiptUrl } from './artifact-link-guard';
import { inwardReceipt, withInwardReceipts } from './inward-receipts';
import { carriesOut, OUTSIDE_EGRESS_ERROR } from './outside-fence';
import { LLM_TOOL_TURNS_MAX, PROVIDER_OF, toolError, toolNameSchema, toolParameters, type ConnectIntent, type LLMTool, type LLMToolCall, type LLMToolTurn, type ModelName, type Provider, type RungBlockedOutcome, type ToolError, type ToolName } from '@waldo/contracts';
import { dispatchTool, guardLabel, type DispatchToolOptions, type ToolDispatcherContext } from '../tools/dispatcher';
import { toolsWhere } from '../tools/records';
import { recordRead, withWhyParameter } from '../tools/why-trail';
import { CONNECT_BUTTON_SENT, CONNECT_BUTTON_UNSENT } from '../tools/live/connect-text';
import { ClosedRunError } from '../channels/run-effect-scope';
import { FINAL_ANSWER_RESERVE_MS, MODEL_CALL_TIMEOUT_MS, PROMPT_CACHE_TTL_MS, turnDeadlineFor, withCallDeadline } from '../llm/time-budget';
import type { RunEffectScope } from '../channels/run-effect-scope';
import { inMemoryToolOutputStore, type StoredPut, type ToolOutputStore } from './tool-output-store';
import { roundCompaction, type RoundSummariser } from './round-compaction';
import { OversizeError } from '../llm/call-ceiling';
import { readToolOutputHandler } from '../tools/read-tool-output';
import { numericHealthInJsonText } from '../scribe/sanitiser';
import { chosenEnd, replyOfEnd, unchosenEnd, type RunEnd } from './run-end';
import { META_TOOLS, toolOfCall, type RoutedCall, type ToolLoader } from '../tools/loader';
import { actsOnOutside } from '../tools/run-authority';


export const TOOL_OUTPUT_LIMIT = 16_000;

export const TOOL_OUTPUT_HEAD = 4_000;

// head: how much of a stored result the turn itself shows. A task worker's turns outlive its store (its checkpoint carries
// them into the next attempt), so its loop shows the first TOOL_OUTPUT_LIMIT characters.
export const capToolOutput = (output: string, offload: ToolOutputStore, callId?: string, head = TOOL_OUTPUT_HEAD): string => {
  if (output.length <= TOOL_OUTPUT_LIMIT) return output;
  // The call id is the provenance the store records (owner re-review on #212): receipts later
  // honor a marker only when the stored record belongs to the call whose text carries it.
  const stored = offload.put(output, callId === undefined ? undefined : { call_id: callId });
  return `${output.slice(0, head)}\n[full output stored as ${stored.id}: ${stored.stored_chars} characters total; call read_tool_output with this id, offset and length to read more]`;
};

// model: the model that answered, when one did; its provider's cache lifetime decides when old results may be cleared.
// view: whether the turn has read outside content.
export type ToolLoopStep = (
  tools: readonly LLMTool[] | undefined,
  turns: readonly LLMToolTurn[],
  view: Readonly<{ tainted: boolean }>,
) => Promise<Readonly<{ text: string; tool_calls?: readonly LLMToolCall[]; output_items?: readonly Record<string, unknown>[]; model?: ModelName }>>;

// taint is the turn's once this result landed: external when this result, an earlier one, or the turn's own context was.
// parallel_batches is 1 on the first call of a dispatch batch and 0 on the calls that ran beside it, so summing it over a
// turn's tool hops counts its batches.
export type ToolLoopEvent = Readonly<{ call: LLMToolCall; ok: boolean; ms: number; output: string; data?: unknown; error?: string; error_code?: string; retryable?: boolean; code?: string; reason?: string; guard?: string; blocked?: RungBlockedOutcome; taint: 'external' | null; parallel_batches: 0 | 1 }>;

export const toolDefinitions = (handlers: DispatchToolOptions<ToolDispatcherContext>['handlers']): LLMTool[] =>
  handlers.map((handler) => ({
    name: handler.name,
    description: handler.description,
    parameters: handler.takes_why ? withWhyParameter(toolParameters(handler.schema)) : toolParameters(handler.schema),
  }));

// The model judges progress within hard round/shared budgets and run-scope fences. It hears about the budget only near
// the end: in the last rounds, or once under a typical round's time is left before tools are withdrawn.
export const WARN_WINDOW_ROUNDS = 3;
const TOOL_TIME_WARN_MS = 15_000;
// A successful read may run again once any other call ran after it, or once this long has passed; an identical read
// back to back is a loop. A write never runs twice, and the browse tools keep their own session rule.
export const READ_REPEAT_AFTER_MS = MODEL_CALL_TIMEOUT_MS;

// Reads one model response may dispatch together: the records marked concurrent. Running them at once leaves every effect
// where it was. Anything else, and every write, approval or browse call, runs alone in model order.
export const CONCURRENT_READ_TOOLS: ReadonlySet<ToolName> = toolsWhere((record) => record.concurrent);
export const MAX_CONCURRENT_READS = 4;

// 'completed' means the model closed while resources remained. 'budget_exhausted'
// means the loop withdrew tools at its local/shared round cap, 'time_exhausted' that
// it withdrew them, or ended the turn, at the turn's deadline. Keep 'withdrawn' in the
// caller contract for existing child outcome consumers.
export type LoopExit = 'completed' | 'budget_exhausted' | 'time_exhausted' | 'withdrawn';

// The reply when a turn's budget ends and the model has no words of its own: whether it got anywhere, and that a reply
// carries on. Tool names stay out; any effect it made is on the turn's receipt line.
export const unfinishedReply = (exit: Extract<LoopExit, 'budget_exhausted' | 'time_exhausted'>, done: readonly string[]): string =>
  `${exit === 'time_exhausted' ? 'I ran out of time' : 'I reached my limit for one go'}${done.length > 0
    ? " partway through this. Reply and I'll pick it up from where I stopped."
    : " before I got anywhere with this. Reply and I'll try again."}`;
const CLOSING = 'answer now with what you found or did, what is left, and offer to continue';
export const BROWSING_UNAVAILABLE = 'Browsing is unavailable on this Waldo for the rest of this turn; use what you have or say what you could not read.';
// For the browse tools, auth_failed is a configuration fact that cannot clear within a turn (no browser binding, the
// provider unavailable, a rejected key), so after one both are withheld until the turn ends. Keyed on the typed code.
const BROWSE_TOOLS: ReadonlySet<string> = new Set(['browse_page', 'browse_act']);
const TIME_UP_NOTE = `\n[budget: turn time is up - no more tool calls; ${CLOSING}]`;
const BUDGET_UP_NOTE = `\n[budget: tool budget exhausted this turn - no more tool calls; ${CLOSING}]`;
// A closing round that keeps the tool list hears that it closes from the newest result, which no request has sent yet.
const CLOSE_NOTE = `\n[budget: no more tool calls this turn; ${CLOSING}]`;

// Every round resends the turn's tool results. Past this many characters of result text the oldest results are cleared
// (the call stays, its result becomes a short note), down to half of it at once, so a long turn stays inside the model's
// input and the cleared prefix stays byte-stable for the rounds after. The newest round is never cleared.
export const TOOL_RESULTS_KEEP_CHARS = 160_000;
// Once every provider that served the turn has let its prompt cache expire, the next request re-bills the whole prefix
// anyway, so results older than this many latest rounds are cleared then, as Anthropic's tool result clearing keeps the
// latest three tool uses by default. While any cache may be warm, clearing would re-bill everything after the cleared
// result, so nothing is cleared for time.
export const COLD_CACHE_KEEP_ROUNDS = 3;
// A cleared result stays one call away: the note keeps whether it worked and any receipt link, and names the stored
// copy read_tool_output reads back. Without a store, a read can run again; a browse or a write cannot be repeated.
export type ClearedResult = Readonly<{ ok: boolean; receipt: string | null; stored?: StoredPut; repeatable: boolean }>;
const clearedHead = (name: string, ok: boolean) => `[cleared: this ${name.replaceAll('_', ' ')} result from earlier in this turn (${ok ? 'it succeeded' : 'it failed'}) is no longer shown.`;
export const clearedToolResult = (name: string, result: ClearedResult): string => {
  const head = clearedHead(name, result.ok);
  const receipt = result.receipt ? ` Its link: ${result.receipt}.` : '';
  const back = result.stored
    ? ` Its full output is stored as ${result.stored.id}; call read_tool_output with this id to read it again.${result.repeatable ? '' : ' Do not repeat the call.'}`
    : result.repeatable ? ' Run it again if you still need it.' : ' Do not repeat the call; answer from what you know of it.';
  return `${head}${receipt}${back}]`;
};

// A task worker's checkpoint carries the steps it no longer shows as a note at the head of its first resumed result, so a
// resumed attempt knows it already acted. Clearing that result keeps the note.
export const DROPPED_STEPS_NOTE = '[Earlier steps of this task, no longer shown: ';
export const NOTE_END = ']\n\n';
export const leadingNote = (output: string): string => {
  if (!output.startsWith(DROPPED_STEPS_NOTE)) return '';
  const end = output.indexOf(NOTE_END);
  return end === -1 ? '' : output.slice(0, end + NOTE_END.length);
};
// A checkpointed step that cannot be repeated and whose output was left out (it may carry a health reading).
export const UNKEPT_EFFECT = 'Not kept across a restart. This step already ran; do not run it again.';
// Whether a checkpointed call ran to success, or ran with its output left out: its result as it came back, cleared as
// succeeded, or the unkept-effect note.
const ranBefore = (turn: LLMToolTurn): boolean => {
  const output = turn.output.slice(leadingNote(turn.output).length);
  return output.startsWith('{"ok":true') || output === UNKEPT_EFFECT || output.startsWith(clearedHead(turn.call.name, true));
};

// Set once by the first loop of a turn, from the run it serves, and shared with its child loops through the budget.
const turnDeadline = (budget: { deadline?: number } | undefined, scope: RunEffectScope | undefined): number => {
  const deadline = budget?.deadline ?? turnDeadlineFor(scope);
  if (budget !== undefined) budget.deadline = deadline;
  return deadline;
};


export async function runToolLoop(input: Readonly<{
  step: ToolLoopStep;
  handlers: DispatchToolOptions<ToolDispatcherContext>['handlers'];
  ctx: ToolDispatcherContext;
  maxSteps: number;
  offload?: ToolOutputStore;
  // A handler that throws shows the model what it threw (tools/dispatcher.ts showHandlerErrors).
  showHandlerErrors?: boolean;
  onTool?: (event: ToolLoopEvent) => void;
  // Fired with a call's tool name just before it runs (not for a refused repeat or a withheld tool).
  onToolStart?: (tool: string) => void;
  // Fired once, just before the loop returns, with the truthful exit classification.
  onSettle?: (exit: LoopExit) => void;
  // Fired once, beside onSettle, with how the run closed: the end the model chose with end_run, or what the loop saw.
  onRunEnd?: (end: RunEnd) => void;
  // Each receipt line as the change is made, so a run that fails later still leaves what it changed.
  onInward?: (line: string) => void;
  // Applied to the model's words before the receipts are listed under them, so a pass that reads the words' own last line
  // (the chat's safety flag) still finds it there.
  finishWords?: (words: string) => string;
  // Fired when a call closed the turn with its own answer (ctx.closeTurn), with that answer, before the loop returns it.
  onClose?: (reply: string) => void;
  // Shared tool-round budget across a parent turn and its children (subagent orchestration
  // spec): when present, every offered round in EVERY loop holding the same object decrements
  // it, so a turn's stated round cap is absolute - children can never dispatch past it. The
  // first loop also stamps the turn's deadline on it, so a child spends the same time.
  budget?: { remaining: number; deadline?: number };
  // S4 (CONNECT_FLOW_DESIGN 4.4): a tool's typed auth intent is acted on by the responder via
  // the channel's offerConnect seam. Fired at most once per (service, reason) per turn. It answers
  // true when a connect button reached the owner, or the words the model gets instead.
  onConnect?: (intent: ConnectIntent) => Promise<boolean | string>;
  // A task worker's loop: the brain holds the handlers, so it supplies the tool definitions and runs every call. `final` names
  // the tool whose successful call ends the loop (the worker's result), and `mutations` the tools that change state.
  remote?: Readonly<{ tools: readonly LLMTool[]; dispatch(call: LLMToolCall): Promise<LoopToolResult>; mutations?: readonly string[]; final?: string }>;
  // The tool turns a resumed loop starts from (a checkpoint). Finished calls are not run again; the model sees their results.
  // repeatable: whether a resumed call may be offered to run again once its result is cleared. This loop never saw those
  // calls run, so the caller that knows their effect class answers it.
  resume?: Readonly<{ turns: readonly LLMToolTurn[]; repeatable(name: string): boolean }>;
  // The cache profile the step's requests carry (cache_profile), which sets how long their rounds stay cached; a chat's by default.
  cacheProfile?: 'scheduled';
  // Past atChars characters of results, every result but the latest `keep` is cleared at once, never into the newest round,
  // and nothing more is cleared until the results outgrow it again. In place of halving them past TOOL_RESULTS_KEEP_CHARS.
  clearToLatest?: Readonly<{ atChars: number; keep: number }>;
  // How many UTF-8 bytes of tool turns (calls, results and cleared notes, as JSON) the call's hard ceiling leaves room for,
  // given everything else the request carries. Past it every result but the newest round's is cleared, ahead of the other
  // rules; the newest round is sent whole, so one round's results can still carry a call past the ceiling. Undefined, or
  // absent, sets no ceiling.
  resultRoomBytes?: () => number | undefined;
  // The model's summary of the rounds set aside (conversation/round-compaction.ts), made through the run's own model path.
  // Absent, the note still names each result's id.
  summariseRounds?: RoundSummariser;
  // Awaited after each round's results, before the next model call: the worker's checkpoint. A throw ends the loop.
  afterRound?: (turns: readonly LLMToolTurn[]) => Promise<void>;
  // A fence on the final reply (a stop hook): a reason when the words cross a hard boundary (medication dosing). The first
  // time, the reason goes back to the model through noteForModel and the loop runs one more round; a second fenced reply is
  // withheld and the turn ends with fencedReply instead.
  replyFence?: (words: string) => Readonly<{ reason: string }> | null | Promise<Readonly<{ reason: string }> | null>;
  noteForModel?: (note: string) => void;
  fencedReply?: string;
  // Offer the same tool list every round: the list leads the provider's cache prefix, so a change mid-turn re-bills the
  // rest of the turn. Dispatch refuses withheld browsing instead of the menu dropping it.
  stableMenu?: boolean;
  // Builds the round's offered list from this loop's tools: the harness tool loader offers the core and its meta tools, and
  // routes a use_tool call to the call it names before anything below reads the call. Not for a task worker's remote loop.
  loader?: (tools: readonly LLMTool[]) => ToolLoader;
  // A machine turn's check, before each round after the first: true when the owner's own message is waiting, so the turn
  // closes as if its time were up (no more tools, one last answer) and the owner's turn takes the chain.
  yieldNow?: () => boolean;
  // WALDO_THINKING_REPLAY: the closing round offers the same tool list as every round before it, so the request's prefix, and
  // the thinking bound to it, stay as sent; the newest result says no more tools, and a call made anyway is not run.
  // Not for a task worker's remote loop, whose report is itself a tool call.
  keepMenuToClose?: boolean;
  // Told how many calls a closing round made that were not run, with the menu kept.
  onCloseCalls?: (calls: number) => void;
}>): Promise<string> {
  // A loop with no store of its own (a delegated child, a task worker, a memory-files flush) keeps one for the run, so a long
  // result is paged through read_tool_output, never cut. Its reader joins the menu once the store holds something.
  // Its ids are this run's own: a resumed worker's turns name an earlier attempt's ids, which must read as not found here.
  // A task worker's brain keeps a store too, and offers its own reader: that reader stays on the menu from the first round,
  // and a read is served here only when it names an id of this run's store.
  const ownPrefix = `run-${crypto.randomUUID().slice(0, 8)}-`;
  const ownStore = input.offload === undefined ? inMemoryToolOutputStore({ idPrefix: ownPrefix }) : undefined;
  const reader = ownStore && !input.handlers.some((handler) => handler.name === 'read_tool_output') ? readToolOutputHandler(ownStore) : undefined;
  const remoteReads = input.remote?.tools.some((tool) => tool.name === 'read_tool_output') === true;
  const readsHere = (call: LLMToolCall): boolean => {
    if (!reader || call.name !== reader.name) return false;
    if (!remoteReads) return true;
    try { return String((JSON.parse(call.arguments || '{}') as { id?: unknown }).id ?? '').startsWith(ownPrefix); } catch { return false; }
  };
  if (ownStore) {
    const offering: ToolOutputStore = { ...ownStore, put: (output, provenance) => { const stored = ownStore.put(output, provenance); offerReader(); return stored; } };
    input = { ...input, offload: offering, ...(reader ? { handlers: [...input.handlers, reader] as typeof input.handlers } : {}) };
  }
  const offload = input.offload!;
  const loader = input.loader && !input.remote ? input.loader(toolDefinitions(input.handlers)) : undefined;
  const tools = (input.remote ? [...input.remote.tools] : loader ? [...loader.offered] : toolDefinitions(input.handlers)).filter((tool) => !reader || remoteReads || tool.name !== reader.name);
  const offeredNames = new Set(tools.map((tool) => tool.name));
  function offerReader(): void {
    if (!reader || offeredNames.has(reader.name)) return;
    tools.push(...toolDefinitions([reader] as typeof input.handlers));
    offeredNames.add(reader.name);
  }
  const turns: LLMToolTurn[] = [...(input.resume?.turns ?? [])];
  // The turn's whole answer, once a call made it so; the round it came in still runs to its end.
  let closing: string | null = null;
  const closeTurn = (reply: string) => { closing = reply; };
  const seen = new Map<string, LoopToolResult>();
  // A resumed step that cannot be repeated and already ran is refused if called again, as it is within one slice. One whose
  // arguments were left out (they carried a health reading) no longer matches its repeat, so any later call of that tool
  // with a reading in its arguments is taken as the same step.
  const unkeptSteps = new Set<string>();
  for (const turn of input.resume?.turns ?? []) {
    if (input.resume!.repeatable(turn.call.name) || !ranBefore(turn)) continue;
    seen.set(`${turn.call.name}\u0000${turn.call.arguments}`, { ok: true });
    if (turn.call.arguments === '{}' && turn.output.endsWith(UNKEPT_EFFECT)) unkeptSteps.add(turn.call.name);
  }
  const offered = new Map<string, string>();
  const browserActions = new Map<string, number>();
  const browserReads = new Map<string, {handle:string; epoch:number}>();
  const sessionHandle = (data:unknown, field:string):string|undefined => {
    if (!data || typeof data !== 'object' || !(field in data)) return;
    const value=(data as Record<string,unknown>)[field];
    return typeof value==='string' && value.length>0 ? value : undefined;
  };
  // Delivery URLs returned by successful tool receipts this loop; the final reply may show no other artifact link.
  const receiptUrls = new Set<string>();
  // A landed mutation opens a new read epoch. Mutation replay keys survive resets,
  // so a state change cannot re-fire a write. Recovery shares the finite round budget.
  const mutationTools = new Set<string>(input.remote ? input.remote.mutations ?? [] : input.handlers.filter((h) => h.autonomy_gated || h.mutates_state).map((h) => h.name));
  // The scope the turn handed in, which its model step also carries. Read once: a tool hook writes a copy of the
  // context back over input.ctx, so its runScope is a different object after the first dispatch.
  const runScope = input.ctx.runScope;
  const deadline = turnDeadline(input.budget, runScope);
  // Tools that ran this loop and succeeded, for the reply when the budget ends with no words from the model.
  const done: string[] = [];
  // The owner-inward writes this turn made after it read outside text, listed under whatever reply the loop returns.
  const inward: string[] = [];
  let dispatched = 0;
  const readRuns = new Map<string, Readonly<{ dispatched: number; at: number }>>();
  // An exact call that ran again and came back byte-identical, and how many runs in a row did. The model hears the count as
  // a fact and judges it; nothing is refused. Only the exact call counts: distinct calls with alike results (two searches
  // that both find nothing) say nothing about progress.
  const unchangedRuns = new Map<string, Readonly<{ json: string; times: number }>>();
  // A request replays at most LLM_TOOL_TURNS_MAX results. Past that, the older whole rounds are set aside down to half of it,
  // so each round's reasoning items still precede its calls: the model summarises them and the note names each result's id
  // (conversation/round-compaction.ts). A call past its model's ceiling sets aside the same way (see the step below).
  // A resumed checkpoint's rounds start where a reasoning item opens one; turns from a model that sends none each count as one.
  const resumedRounds = turns.some((turn) => turn.prior_items !== undefined);
  const roundStarts: number[] = turns.flatMap((turn, index) => index === 0 || !resumedRounds || turn.prior_items !== undefined ? [index] : []);
  const compaction = roundCompaction(offload, input.summariseRounds);
  const shownTurns = async (): Promise<readonly LLMToolTurn[]> => {
    clearOldResults();
    if (cacheCold(Date.now())) clearThrough(roundStarts.length > COLD_CACHE_KEEP_ROUNDS ? roundStarts[roundStarts.length - COLD_CACHE_KEEP_ROUNDS]! : 0);
    if (turns.length - compaction.through > LLM_TOOL_TURNS_MAX) {
      await compaction.setAside(turns, roundStarts.find((index) => turns.length - index <= LLM_TOOL_TURNS_MAX / 2) ?? roundStarts.at(-1)!);
    }
    return compaction.shown(turns);
  };
  // Results cleared so far, oldest first; clearing only moves forward, so what was sent stays as it was sent.
  let cleared = 0;
  // Per turn entry: the whole result as it came back, and what its cleared note needs. A resumed result is read from its
  // checkpointed text; one already cleared or left out of the checkpoint (null) is short and stays as it is.
  type Kept = Readonly<{ lead: string; full: string; ok: boolean; receipt: string | null; key: string; repeatable: boolean }>;
  const results: (Kept | null)[] = turns.map((turn) => {
    const lead = leadingNote(turn.output), full = turn.output.slice(lead.length);
    const ok = full.startsWith('{"ok":true') ? true : full.startsWith('{"ok":false') ? false : null;
    return ok === null ? null : { lead, full, ok, receipt: null, key: `${turn.call.name}\u0000${turn.call.arguments}`, repeatable: input.resume!.repeatable(turn.call.name) };
  });
  const clearNext = () => {
    const turn = turns[cleared]!, result = results[cleared];
    if (result) {
      const stored = input.offload?.put(result.full, { call_id: turn.call.call_id });
      if (stored) input.offload?.keep?.(stored.id);
      turns[cleared] = { ...turn, output: `${result.lead}${clearedToolResult(toolOfCall(turn.call), { ok: result.ok, receipt: result.receipt, repeatable: result.repeatable, ...(stored ? { stored } : {}) })}` };
      // A cleared read that can repeat runs for real next time, instead of answering from a result the model no longer sees.
      if (result.repeatable && seen.get(result.key)?.ok) seen.delete(result.key);
    }
    cleared += 1;
  };
  const clearThrough = (end: number) => { while (cleared < end) clearNext(); };
  const clearOldResults = () => {
    const newest = roundStarts.at(-1) ?? 0;
    let total = turns.slice(cleared).reduce((sum, turn) => sum + turn.output.length, 0);
    const room = input.resultRoomBytes?.();
    if (room !== undefined && new TextEncoder().encode(JSON.stringify(turns)).byteLength > room) clearThrough(newest);
    if (input.clearToLatest) {
      if (total > input.clearToLatest.atChars) clearThrough(Math.min(newest, turns.length - input.clearToLatest.keep));
      return;
    }
    if (total <= TOOL_RESULTS_KEEP_CHARS) return;
    while (cleared < newest && total > TOOL_RESULTS_KEEP_CHARS / 2) {
      total -= turns[cleared]!.output.length;
      clearNext();
    }
  };
  // When each provider that answered this loop last returned: its cache entry lives from the start of that request, so
  // the return is the latest it can have been refreshed.
  const answeredAt = new Map<Provider, number>();
  const cacheCold = (now: number): boolean => answeredAt.size > 0 && [...answeredAt].every(([provider, at]) => {
    const lifetime = PROMPT_CACHE_TTL_MS[provider]?.[input.cacheProfile ?? 'chat'];
    return lifetime !== undefined && now - at >= lifetime;
  });
  let browsingWithheld = false;
  let outsideFenced = false, cardAsked = false;
  // The outside-egress fence: once it holds, calls that carry text out of the owner's accounts are refused for the rest of the
  // run (outside-fence.ts OUTSIDE_EGRESS_ERROR). It holds only once the model has flagged stranger content in this run as
  // malicious (flaggedMalicious, owner ruling of 1 Dec): no run is fenced for where its words came from. A task worker's remote
  // loop is never fenced here: its reach is its profile's, decided when its job started.
  const flaggedMalicious = input.remote ? undefined : (input.ctx as { flaggedMalicious?: () => boolean }).flaggedMalicious;
  let exit: LoopExit = 'completed';
  let replyFenced = false;
  // Taint the turn started with came from somewhere this loop did not see.
  const ctxOrigins = input.ctx as { taintOrigins?: readonly string[]; toolArgSourceTaint?: unknown };
  ctxOrigins.taintOrigins ??= ctxOrigins.toolArgSourceTaint === 'external' ? ['*'] : [];
  const taintedBy = (origin: string) => { ctxOrigins.taintOrigins = [...(ctxOrigins.taintOrigins ?? ['*']), origin]; };
  // Every return goes through here, so no run ends without its exit and its closed reason.
  const close = (settled: LoopExit, end: RunEnd, reply: string): string => {
    input.onSettle?.(settled);
    input.onRunEnd?.(inward.length ? { ...end, inward: [...inward] } : end);
    return withInwardReceipts(input.finishWords ? input.finishWords(reply) : reply, inward);
  };
  for (let round = 0; ; round += 1) {
    const timeLeft = deadline - Date.now();
    const roundsAvailable = round < input.maxSteps && (input.budget === undefined || input.budget.remaining > 0);
    // A tool round starts only while one full model call is left for the final answer.
    const timeAvailable = timeLeft >= FINAL_ANSWER_RESERVE_MS && !(round > 0 && input.yieldNow?.() === true);
    // propose_action is on every round of every run: the model puts an action on the owner's card whenever it judges the owner
    // should decide. The browse tools leave the menu once browsing is withheld.
    const roundTools = input.stableMenu ? tools : tools.filter((tool) => !(browsingWithheld && BROWSE_TOOLS.has(tool.name)));
    const tainted = cardAsked || actsOnOutside(input.ctx as { flaggedMalicious?: () => boolean });
    const offer = roundTools.length > 0 && roundsAvailable && timeAvailable;
    // An initially empty authority ceiling can reject an illegal request once and
    // give the model a final closing step. This consumes a round and performs no I/O.
    const repairEmptyCeiling = tools.length === 0 && round === 0 && roundsAvailable && timeAvailable;
    if (exit === 'completed' && !roundsAvailable) exit = 'budget_exhausted';
    else if (exit === 'completed' && !timeAvailable) exit = 'time_exhausted';
    // With no time left even for the answer, say so instead of starting a model call that cannot finish.
    if (!offer && !repairEmptyCeiling && timeLeft <= 0) return close('time_exhausted', { reason: 'time_exhausted' }, unfinishedReply('time_exhausted', done));
    if ((offer || repairEmptyCeiling) && input.budget !== undefined) input.budget.remaining -= 1;
    input.ctx.runScope?.admit();
    // Rounds before this one offered the list, and this round's newest result has not been sent.
    const closeOnMenu = input.keepMenuToClose === true && !input.remote && !offer && !repairEmptyCeiling && round > 0 && roundTools.length > 0;
    const newest = closeOnMenu ? turns.at(-1) : undefined;
    if (newest && !newest.output.endsWith(TIME_UP_NOTE) && !newest.output.endsWith(BUDGET_UP_NOTE)) turns[turns.length - 1] = { ...newest, output: newest.output + CLOSE_NOTE };
    let response: Awaited<ReturnType<ToolLoopStep>>;
    let shown = await shownTurns();
    try {
      for (;;) {
        try {
          response = await withCallDeadline(runScope, deadline, () => input.step(offer || closeOnMenu ? roundTools : undefined, shown, { tainted }));
          break;
        } catch (error) {
          // A call past its model's ceiling sets aside every round but the newest, then stores the newest round's results
          // behind their ids, and tries again. Before any tool ran, the caller sends less instead (a run's page of facts);
          // after one ran, its effects stand, so the run ends with what it did rather than starting over.
          if (!(error instanceof OversizeError)) throw error;
          const newest = roundStarts.at(-1) ?? 0;
          if (await compaction.setAside(turns, newest)) { shown = await shownTurns(); continue; }
          if (cleared < turns.length) { clearThrough(turns.length); shown = await shownTurns(); continue; }
          if (dispatched === 0) throw error;
          return close('budget_exhausted', { reason: 'budget_exhausted' }, unfinishedReply('budget_exhausted', done));
        }
      }
    } catch (error) {
      // A model step that fails once the turn's time is gone ends the turn plainly; a closed or stopped run never does.
      if (error instanceof ClosedRunError || runScope?.signal?.aborted || Date.now() < deadline) throw error;
      return close('time_exhausted', { reason: 'time_exhausted' }, unfinishedReply('time_exhausted', done));
    }
    input.ctx.runScope?.admit();
    if (response.model !== undefined) answeredAt.set(PROVIDER_OF[response.model], Date.now());
    // A hosted web search runs inside the model's own call, so its results arrive in the response rather than as a tool
    // result. They taint the rest of the turn the same way (ADR-0049), before this round's calls are dispatched.
    if (response.output_items?.some((item) => item.type === 'web_search_call')) {
      (input.ctx as { toolArgSourceTaint?: unknown }).toolArgSourceTaint = 'external';
      taintedBy('*');
    }
    if (response.tool_calls === undefined || (!offer && !repairEmptyCeiling)) {
      if (closeOnMenu && response.tool_calls?.length) input.onCloseCalls?.(response.tool_calls.length);
      const exhausted = exit === 'budget_exhausted' || exit === 'time_exhausted' ? exit : undefined;
      const words = response.text || (exhausted ? unfinishedReply(exhausted, done) : tools.length === 0 ? "I couldn't act on that here, so nothing was done." : '');
      const fenced = response.text ? await input.replyFence?.(response.text) ?? null : null;
      if (fenced && !replyFenced && input.noteForModel) {
        replyFenced = true;
        input.noteForModel(`[Your reply was not sent. ${fenced.reason}]`);
        continue;
      }
      if (fenced) return close(exit, unchosenEnd(input.fencedReply ?? '', exhausted), input.fencedReply ?? '');
      return close(exit, unchosenEnd(words, exhausted), guardArtifactLinks(words, receiptUrls));
    }
    // This round's calls were written from the request just answered, so they are fenced once the model has flagged the run.
    outsideFenced ||= flaggedMalicious?.() === true;
    let firstCall = true;
    roundStarts.push(turns.length);
    // The model's calls as it made them, which its history replays, and the calls the loop runs for them.
    const calls = response.tool_calls;
    const routed: readonly RoutedCall[] = calls.map((made) => loader?.route(made) ?? { call: made });
    const runCalls = routed.map((route) => route.call);
    // Reads dispatched ahead of their turn in a batch, by call index. A batch starts at the first read of a run of
    // concurrent reads and is fully settled before any of its results is applied, so a hook's context write-back never
    // lands over a taint the loop applied. Results then apply strictly in model order, as if each had just run.
    const early = new Map<number, Promise<Readonly<{ result: LoopToolResult; ms: number }>>>();
    // A task worker's calls run on the brain over RPC; every other loop runs its handlers here.
    const run = (index: number) => {
      const { call, answer } = routed[index]!;
      if (outsideFenced && (carriesOut(call) || carriesOut(calls[index]!))) return Promise.resolve(refusal(OUTSIDE_EGRESS_ERROR, 'forbidden', 'outside_egress_fence'));
      // A worker's own stored results are read here: the brain never held them. Its brain's are read there.
      const remote = input.remote && !readsHere(call) ? input.remote : undefined;
      return answer ? Promise.resolve(answer) : remote ? remote.dispatch(call) : dispatchLoopTool(call, { ...input, toolDeadline: deadline - FINAL_ANSWER_RESERVE_MS, closeTurn });
    };
    let batchLead = true;
    for (const [index, made] of calls.entries()) {
      const call = runCalls[index]!;
      input.ctx.runScope?.admit();
      if (!early.has(index)) {
        const batch = offer ? concurrentBatch(runCalls, index, mutationTools, seen) : [index];
        if (batch.length > 1) {
          for (const member of batch) {
            input.onToolStart?.(runCalls[member]!.name);
            const startedAt = Date.now();
            early.set(member, run(member).then((result) => ({ result, ms: Date.now() - startedAt })));
          }
          await Promise.allSettled(batch.map((member) => early.get(member)!));
          input.ctx.runScope?.admit();
        }
        batchLead = true;
      }
      const started = Date.now();
      const key = `${call.name}\u0000${call.arguments}`;
      const cached = seen.get(key) ?? (unkeptSteps.has(call.name) && numericHealthInJsonText(call.arguments) ? { ok: true } : undefined);
      // Only a completed host action in this exact retained session opens another
      // identical read. Reads and unrelated mutation successes are not action proof.
      const anchor = browserReads.get(key);
      const retainedRead = call.name === 'browse_page' && cached?.ok && anchor
        && sessionHandle(cached.data,'session_handle') === anchor.handle
        && (browserActions.get(anchor.handle) ?? 0) > anchor.epoch;
      const mutation = mutationTools.has(call.name as never);
      const lastRun = readRuns.get(key);
      const readMayRepeat = cached?.ok === true && !mutation && !BROWSE_TOOLS.has(call.name) && lastRun !== undefined
        && (dispatched > lastRun.dispatched || Date.now() - lastRun.at >= READ_REPEAT_AFTER_MS);
      const previous = retainedRead || readMayRepeat ? undefined : cached;
      const runs = !previous && offer && !(browsingWithheld && BROWSE_TOOLS.has(call.name));
      // Preserve settled nonretryable failures and mutation failures verbatim.
      // Replaying them performs no I/O; transient reads may retry within the budget.
      const settled = early.has(index) ? await early.get(index) : undefined;
      if (runs && !settled) input.onToolStart?.(call.name);
      let result = previous
        ? previous.ok
          ? refusal(toolError('repeat_refusal'), 'repeat_refusal')
          : previous
        : !offer
          ? refusal(toolError('tools_withdrawn'), 'not_found', 'handler_unavailable')
          : !runs
            ? refusal(toolError('browsing_withheld', BROWSING_UNAVAILABLE), 'auth_failed', 'withheld_this_turn')
            : settled?.result ?? await run(index);
      if (runs) {
        dispatched += 1;
        readRuns.set(key, { dispatched, at: Date.now() });
        if (result.ok && !META_TOOLS.has(call.name)) done.push(call.name);
        // A change made after reading outside text is listed for the owner, flagged or not: no card, so the list is how they hear of it.
        if (result.ok && ((input.ctx as { toolArgSourceTaint?: unknown }).toolArgSourceTaint === 'external' || actsOnOutside(input.ctx as { flaggedMalicious?: () => boolean }))) {
          const line = inwardReceipt(call.name, call.arguments, result.data);
          if (line !== null) { inward.push(line); input.onInward?.(line); }
        }
        if (result.ok) recordRead(input.ctx.turnReads, call.name, call.arguments, result.data, started);
        else if (result.error_code === 'taint_needs_approval') cardAsked = true;
      }
      // A call whose arguments missed the schema gets the definition back when its function list lacks it (a call through
      // use_tool, or a deferred tool called by name), so its next call can be right.
      if (loader && !result.ok && result.error_code === 'invalid_args' && (routed[index]!.via || !offeredNames.has(call.name))) {
        const definition = loader.definition(call.name);
        if (definition) result = { ...result, tool_definition: definition };
      }
      input.ctx.runScope?.admit();
      const browsingNote = !browsingWithheld && !result.ok && result.code === 'auth_failed' && BROWSE_TOOLS.has(call.name)
        ? `\n[${BROWSING_UNAVAILABLE}]`
        : '';
      if (browsingNote) browsingWithheld = true;
      if (!previous && !result.ok && result.connect) {
        const offerKey = `${result.connect.service}:${result.connect.reason}`;
        let outcome = offered.get(offerKey);
        if (outcome === undefined) {
          let answer: boolean | string | undefined;
          // An offer failure must not break the turn; the model hears that nothing was sent.
          try { answer = await input.onConnect?.(result.connect); } catch { console.error(JSON.stringify({ hop: 'connect_offer', ok: false, code: 'offer_threw' })); }
          outcome = answer === true ? CONNECT_BUTTON_SENT : typeof answer === 'string' ? answer : CONNECT_BUTTON_UNSENT;
          offered.set(offerKey, outcome);
        }
        result = { ...result, error: `${result.error} ${outcome}` };
      }
      // The error shape alone decides recovery: only a typed adapter failure classified transient is retryable.
      // Validation, hook halts and unexpected handler throws are not evidence of retryability.
      const retryableRead = !result.ok && result.retryable === true;
      if (mutation || !retryableRead) {
        // Keep the successful retained anchor through a loop refusal; a later real
        // action may unlock it. Settled provider failures still replace the anchor.
        if (!(anchor && previous?.ok && !result.ok && result.code==='repeat_refusal')) seen.set(key, result);
      }
      if (!previous && result.ok && call.name==='browse_page') {
        const handle=sessionHandle(result.data,'session_handle');
        if(handle) browserReads.set(key,{handle,epoch:browserActions.get(handle) ?? 0});
      }
      if (result.ok && call.name==='browse_act') {
        const handle=sessionHandle(result.data,'browser_action_session_handle');
        if(handle) browserActions.set(handle,(browserActions.get(handle) ?? 0)+1);
      }
      const receipt = receiptUrl(call.name, result);
      if (receipt !== null) receiptUrls.add(receipt);
      if (result.ok && mutationTools.has(call.name as never)) {
        for (const seenKey of seen.keys()) {
          if (!browserReads.has(seenKey) && !mutationTools.has(seenKey.slice(0, seenKey.indexOf('\u0000')) as never)) seen.delete(seenKey);
        }
      }
      // Turn taint accumulation (ADR-0049): a result stamped external taints the rest of the
      // turn, so a later privileged call in this loop - including one shaped by a subagent's
      // delegate_task handback - is refused direct execution by the autonomy gate. The do.ts
      // trusted path seeds the same field from committed checkpoints; this loop owns the
      // per-round derivation for conversational turns.
      if ((result as { source_taint?: 'external' | null }).source_taint === 'external') {
        (input.ctx as { toolArgSourceTaint?: unknown }).toolArgSourceTaint = 'external';
        taintedBy(taintOrigin(call.name, result));
      }
      const roundsLeft = Math.min(input.maxSteps - round - 1, input.budget?.remaining ?? Infinity);
      const toolTimeLeft = deadline - Date.now() - FINAL_ANSWER_RESERVE_MS;
      // Round notes only exist when the cap exceeds the window; tiny test caps that exercise the withdrawal mechanism
      // itself stay note-free. The roundsLeft 0 notice is the graceful close - the model is told the budget is exhausted
      // alongside its last tool result, so the final no-tools step comes back as words. The turn's deadline closes the
      // same way, whatever the round cap.
      const budgetNote = toolTimeLeft < 0
        ? TIME_UP_NOTE
        : input.maxSteps > WARN_WINDOW_ROUNDS && roundsLeft === 0
          ? BUDGET_UP_NOTE
          : input.maxSteps > WARN_WINDOW_ROUNDS && roundsLeft > 0 && roundsLeft < WARN_WINDOW_ROUNDS
            ? `\n[budget: ${roundsLeft} tool round${roundsLeft === 1 ? '' : 's'} left this turn - finish the step you are on, then answer with what is done and what is left]`
            : toolTimeLeft < TOOL_TIME_WARN_MS
              ? '\n[budget: under 15 s of tool time left this turn - finish the step you are on, then answer with what is done and what is left]'
              : '';
      const replayNote = previous && !previous.ok
        ? '\n[repeat: cached failure from this turn; no new tool execution. Change the call or take another route instead of repeating it.]'
        : '';
      const json = JSON.stringify(result);
      let unchangedNote = '';
      if (runs) {
        const before = unchangedRuns.get(key);
        const times = before?.json === json ? before.times + 1 : 1;
        unchangedRuns.set(key, { json, times });
        if (times > 1) unchangedNote = `\n[unchanged: this exact call has returned the same result ${times} times this turn]`;
      }
      const output = capToolOutput(json, offload, call.call_id, input.remote ? TOOL_OUTPUT_LIMIT : TOOL_OUTPUT_HEAD) + replayNote + unchangedNote + browsingNote + budgetNote;
      turns.push({ call: made, output, ...(result.source_taint === 'external' ? { source_taint: 'external' as const } : {}), ...(firstCall && response.output_items?.length ? { prior_items: [...response.output_items] } : {}) });
      results.push({ lead: '', full: json, ok: result.ok, receipt, key, repeatable: !mutation && !BROWSE_TOOLS.has(call.name) });
      firstCall = false;
      // The typed code/reason ride the span as their own fields so a failed hop stays
      // diagnosable from the trace or tail even when the capture switch gates free-form error
      // text off; error keeps the human-facing message for capture-on.
      const typed = result.ok ? undefined : (result as { code?: string; reason?: string; guard?: string; error_code?: string; retryable?: boolean; blocked?: RungBlockedOutcome });
      const failure = result.ok ? undefined : result.error ?? (typed?.code ? `${typed.code}${typed.reason ? `:${typed.reason}` : ''}` : undefined);
      input.onTool?.({
        call, ok: result.ok, ms: settled?.ms ?? Date.now() - started, output, parallel_batches: batchLead ? 1 : 0,
        ...(result.ok ? { data: (result as { data?: unknown }).data } : {}),
        taint: (input.ctx as { toolArgSourceTaint?: unknown }).toolArgSourceTaint === 'external' ? 'external' : null,
        ...(failure ? { error: failure } : {}),
        ...(typed?.code ? { code: typed.code } : {}),
        ...(typed?.error_code ? { error_code: typed.error_code } : {}),
        ...(typed?.retryable !== undefined ? { retryable: typed.retryable } : {}),
        ...(typed?.reason ? { reason: typed.reason } : {}),
        ...(typed?.guard ? { guard: typed.guard } : {}),
        ...(typed?.blocked ? { blocked: typed.blocked } : {}),
      });
      batchLead = false;
      if(call.name==='use_mac' && result.ok && result.data && typeof result.data==='object' && 'request_id' in result.data && typeof result.data.request_id==='string') {
       // The handler's status says whether the Mac took the request (and whether it asks for approval) or it is still queued.
       const status='status' in result.data && typeof result.data.status==='string' ? result.data.status : 'Sent to your Mac.';
       input.onSettle?.('completed');
       input.onRunEnd?.({ reason: 'handed_off' });
       return `${status} Request: ${result.data.request_id}`;
      }
      if (input.remote?.final === call.name && result.ok) {
        input.onSettle?.('completed');
        input.onRunEnd?.({ reason: 'handed_off' });
        return '';
      }
      // The model's own end: the calls before it in this response ran, nothing after it does.
      const chosen = result.ok && !input.remote ? chosenEnd(call.name, call.arguments) : null;
      if (chosen) return close('completed', { reason: chosen.outcome, why: chosen.reason, chosen }, guardArtifactLinks(replyOfEnd(chosen), receiptUrls));
    }
    // A reaction that stands for the reply is the run's reply.
    if (closing !== null) {
      input.onClose?.(closing);
      return close('completed', { reason: 'replied', why: 'reacted' }, closing);
    }
    await input.afterRound?.(turns);
  }
}

// The calls from `start` that may dispatch together: the run of concurrent reads beginning there, up to the cap, each a
// call the loop would dispatch now (no settled result for its exact arguments this turn) and none repeating an earlier
// call's arguments in the run, which then meets that call's settled result exactly as it would in order. A single call,
// a write, or a read that would not dispatch is a batch of one and runs in order.
const concurrentBatch = (calls: readonly LLMToolCall[], start: number, mutationTools: ReadonlySet<string>, seen: ReadonlyMap<string, unknown>): readonly number[] => {
  const batch: number[] = [];
  const keys = new Set<string>();
  for (let index = start; index < calls.length && batch.length < MAX_CONCURRENT_READS; index += 1) {
    const call = calls[index]!;
    const key = `${call.name}\u0000${call.arguments}`;
    if (!CONCURRENT_READ_TOOLS.has(call.name as ToolName) || mutationTools.has(call.name) || BROWSE_TOOLS.has(call.name)) break;
    if (seen.has(key) || keys.has(key)) break;
    keys.add(key);
    batch.push(index);
  }
  return batch.length > 1 ? batch : [start];
};

// Where a tainting result's outside content came from. Only tools whose data Waldo itself shapes may name it
// (data.taint_origin); any other tool's data may carry provider fields, so its origin is unknown.
const ORIGIN_DECLARING_TOOLS: ReadonlySet<string> = new Set(['search_mcp_tools', 'read_mcp_tool']);
const taintOrigin = (tool: string, result: LoopToolResult): string => {
  const origin = ORIGIN_DECLARING_TOOLS.has(tool) && result.ok && typeof result.data === 'object' && result.data !== null ? (result.data as { taint_origin?: unknown }).taint_origin : undefined;
  return typeof origin === 'string' && /^[a-z]+(:[a-z0-9-]+)?$/.test(origin) ? origin : '*';
};

export type LoopToolResult = Readonly<{ ok: boolean; data?: unknown; error?: string; error_code?: string; fix?: string; retryable?: boolean; code?: string; reason?: string; guard?: string; source_taint?: 'external' | null; connect?: ConnectIntent; blocked?: RungBlockedOutcome; tool_definition?: LLMTool }>;

// A refusal the loop makes itself, in the dispatcher's error shape; code and reason keep their telemetry vocabulary.
const refusal = (error: ToolError, code: string, reason?: string): LoopToolResult =>
  ({ ok: false, error: error.cause, error_code: error.code, fix: error.fix, retryable: error.retryable, code, ...(reason ? { reason } : {}) });

export async function dispatchLoopTool(
  call: LLMToolCall,
  input: Readonly<{ handlers: DispatchToolOptions<ToolDispatcherContext>['handlers']; ctx: ToolDispatcherContext; offload?: ToolOutputStore; toolDeadline?: number; showHandlerErrors?: boolean; closeTurn?: (reply: string) => void }>,
): Promise<LoopToolResult> {
  const name = toolNameSchema.safeParse(call.name);
  if (!name.success) return refusal(toolError('unknown_tool', `Unknown tool ${call.name}.`), 'invalid_args', 'unknown_tool');
  let args: unknown;
  try {
    args = JSON.parse(call.arguments || '{}');
  } catch {
    return refusal(toolError('invalid_json_args'), 'invalid_args', 'invalid_args');
  }
  const result = await dispatchTool({ id: call.call_id, name: name.data, args }, input.ctx, { handlers: input.handlers, ...(input.offload === undefined ? {} : { offload: input.offload }), ...(input.toolDeadline === undefined ? {} : { toolDeadline: input.toolDeadline }), ...(input.showHandlerErrors === true ? { showHandlerErrors: true } : {}), ...(input.closeTurn ? { closeTurn: input.closeTurn } : {}) });
  // The untrusted marker crosses the model boundary on BOTH arms: a successful external result
  // keeps source_taint 'external' in the JSON the model reads, so provider text never presents
  // as internal truth (security review 2026-09-26); the failure arm keeps it for the same reason.
  if (result.ok) return { ok: true, data: result.data, ...(result.source_taint ? { source_taint: result.source_taint } : {}) };
  // Keep the dispatcher's typed code/reason so spans carry the machine-readable failure, not
  // just the human-facing message.
  const typed = result as { code?: string; reason?: string };
  return {
    ok: false,
    error: result.error,
    error_code: result.error_code,
    fix: result.fix,
    retryable: result.retryable,
    ...(result.blocked ? { blocked: result.blocked } : {}),
    ...(typed.code ? { code: typed.code } : {}),
    ...(typed.reason ? { reason: typed.reason } : {}),
    // Enum-only check:reason, then the denial stage when the guard named one - the trace-visible diagnostic when capture is off.
    ...(result.guard ? { guard: guardLabel(result.guard) } : {}),
    ...(result.source_taint ? { source_taint: result.source_taint } : {}),
    ...(result.connect ? { connect: result.connect } : {}),
  };
}
