import { z } from 'zod';
import { iso8601Schema } from '../../core/error';

// Message tool args (ADR-0039 new-tools table) plus the ADR-0077 thread-graph shapes: subthread
// refs, context-pin specs, and the reconnect/replay ref. Neither message tool is autonomy-gated
// — the user is explicitly curating their own data (ADR-0039) — and both live in the
// user_message ACL only.

// A subthread is a child thread anchored to a message (ADR-0077): parent and anchor travel
// together, so a half-anchored deep-dive is unrepresentable. Depth accounting (both trees
// cap at 4) is the conversation graph's job, not the args'.
export const subthreadRefSchema = z.strictObject({
  parent_thread_id: z.string().min(1),
  anchor_message_id: z.string().min(1),
});
export type SubthreadRef = z.infer<typeof subthreadRefSchema>;

export const pinSourceTypeSchema = z.enum([
  'health_metric',
  'health_card',
  'gmail',
  'calendar',
  'document',
  'task',
  'waldo_card',
  'file',
]);
export type PinSourceType = z.infer<typeof pinSourceTypeSchema>;

export const pinIncludePolicySchema = z.enum(['next_turn', 'until_unpinned', 'ttl', 'local_only']);
export type PinIncludePolicy = z.infer<typeof pinIncludePolicySchema>;

export const pinInheritanceSchema = z.enum(['none', 'descendants']);
export type PinInheritance = z.infer<typeof pinInheritanceSchema>;

// Pins are references and policy, never copied source data (ADR-0077): source_ref is an
// opaque id into the owning store. Scope is the thread being created, and created_by is
// stamped by the code path — neither is model-suppliable here.
export const contextPinSpecSchema = z
  .strictObject({
    source_type: pinSourceTypeSchema,
    source_ref: z.string().min(1),
    include_policy: pinIncludePolicySchema,
    inheritance: pinInheritanceSchema,
    expires_at: iso8601Schema.nullable(),
  })
  .refine((pin) => (pin.include_policy === 'ttl') === (pin.expires_at !== null), {
    error: "expires_at travels exactly with the 'ttl' include policy",
    path: ['expires_at'],
  });
export type ContextPinSpec = z.infer<typeof contextPinSpecSchema>;

// The ADR-0039 rule-3 soft-delete + recovery pair: both address one message within its
// thread. Children of a deleted message stay visible — curation, not cascade.
const messageRefShape = {
  message_id: z.string().min(1),
  thread_id: z.string().min(1),
};

export const deleteMessageArgsSchema = z.strictObject(messageRefShape);
export type DeleteMessageArgs = z.infer<typeof deleteMessageArgsSchema>;

export const restoreMessageArgsSchema = z.strictObject(messageRefShape);
export type RestoreMessageArgs = z.infer<typeof restoreMessageArgsSchema>;

// Reconnect/replay entry (ADR-0077): the app names the thread, optionally the run, and the
// last stream event sequence it saw; reconstruction resumes from the committed record — the
// run journal, never the socket, controls execution.
export const threadReplayRefSchema = z.strictObject({
  thread_id: z.string().min(1),
  run_id: z.string().min(1).nullable(),
  last_event_seq: z.int().nonnegative(),
});
export type ThreadReplayRef = z.infer<typeof threadReplayRefSchema>;
