import { deriveContextBudgetChars, SANITISE_DESTINATION_POLICIES, type LLMAttachment, type ModelName, type ToolName } from '@waldo/contracts';
import { OUTSIDE_TEXT_JOB_TOOLS } from '../channels/check-back';
import type { LateOwnerMessage, OwnerJobModel } from '../channels/owner-turn-envelope';
import { fitPromptToBudget } from '../prompt/fit-prompt';

// The run a caller asks the owner's responder for, stated once and frozen: what starts it, what it reads, which tools it
// starts with, whose authority it carries and which model role runs it. It decides nothing itself; every per-call check
// (dispatcher, hooks, currentness) still runs on each call, and reads the spec to know what this run is.
export type RunKind =
  | 'loop' | 'ledger_job' | 'reminder_outside' | 'standing_order' | 'health_card_decision' | 'mail_turn' | 'task_turn' | 'late_owner' | 'mac_result';
// 'external': the run's text may hold someone else's words, so it is marked from its start. 'as_read': the caller vouches the
// text is the owner's own, so the mark follows what the run reads, while what it may do and send stays that of a run over
// outside content. 'clean': neither.
export type RunTaint = 'clean' | 'external' | 'as_read';
// auxiliary: the small model. chat: the model the owner's own turn uses. decides: the chat model with WALDO_STRONG_ROLES, else
// the small one. plans: the chat model at the planning effort.
export type RunRole = 'auxiliary' | 'chat' | 'decides' | 'plans';
export const runRoleOf = (model: OwnerJobModel | undefined): RunRole => (model === true ? 'chat' : model === false || model === undefined ? 'auxiliary' : model);

export type RunSpec = Readonly<{
  kind: RunKind;
  id: string;
  owner: Readonly<{ conversationRef: string; surface?: string }>;
  // context reaches the model with said on this run only and is never stored; attachments likewise.
  input: Readonly<{ said: string; context?: string; attachments?: readonly LLMAttachment[] }>;
  // 'every': the tools an owner turn holds. holdChanges: a confirm-first standing order, so every tool that changes something
  // is refused at dispatch except the owner's own card.
  tools: Readonly<{ names: readonly ToolName[] | 'every'; direct: readonly ToolName[]; holdChanges: boolean }>;
  // current: the caller's currentness check, run before every model call and effect. lateOwner: the owner's own message this
  // run answers late, whose owner-only tools and memory grounding the run holds.
  authority: Readonly<{ taint: RunTaint; current?: () => Promise<void>; lateOwner?: LateOwnerMessage }>;
  model: Readonly<{ role: RunRole }>;
  // A transient decision: one structured answer, no tools, no stored conversation.
  decision?: Readonly<{ name: string; schema: Record<string, unknown> }>;
  // A run Waldo starts on a schedule, never one that answers the owner.
  waldoFirst: boolean;
}>;

type Loose<T> = { -readonly [K in keyof T]?: T[K] };
export type RunSpecFields = Omit<RunSpec, 'tools' | 'model' | 'waldoFirst'> & Readonly<{
  tools: Readonly<Loose<RunSpec['tools']>>;
  model: Readonly<Loose<RunSpec['model']>>;
  waldoFirst?: boolean;
}>;

// Arrays and plain objects are copied and frozen; functions are kept as given.
const frozenCopy = <T>(value: T): T => {
  if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy)) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, frozenCopy(inner)]))) as T;
};

export const runSpec = (fields: RunSpecFields): RunSpec => {
  const { tools, model, ...rest } = fields;
  // Default-deny for a run over outside text: with no tools named it gets the read-and-card ceiling, never every tool.
  const names = tools.names ?? (fields.authority.taint === 'clean' ? 'every' : OUTSIDE_TEXT_JOB_TOOLS);
  if (fields.decision && (!fields.authority.current || names === 'every' || names.length)) throw new Error('transient decision requires currentness and no tools');
  return frozenCopy({ ...rest, tools: { names, direct: tools.direct ?? [], holdChanges: tools.holdChanges === true }, model: { role: model.role ?? 'auxiliary' }, waldoFirst: fields.waldoFirst === true });
};

// What decides whether two runs can share a cached prefix: the kind, surface, tools, authority and role. The id, the owner's
// chat and the input are left out, so two runs of one kind for two owners compare equal. It holds no text.
export const runSpecDigest = async (spec: RunSpec): Promise<string> => {
  const shape = JSON.stringify([spec.kind, spec.owner.surface ?? null, spec.tools.names, spec.tools.direct, spec.tools.holdChanges, spec.authority.taint,
    spec.authority.lateOwner !== undefined, spec.model.role, spec.decision?.name ?? null, spec.waldoFirst]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(shape));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
};

// A job's text fitted to half the model's message budget; the guard keeps the opening and closing and cuts the data between.
// messageChars is the whole budget, which a decision's memory shares.
export const fitRunInput = (spec: RunSpec, model: ModelName): Readonly<{ said: string; messageChars: number }> => {
  const messageChars = deriveContextBudgetChars(model, SANITISE_DESTINATION_POLICIES.internal_context.max_chars);
  return { said: fitPromptToBudget(spec.input.said, Math.floor(messageChars / 2)), messageChars };
};
