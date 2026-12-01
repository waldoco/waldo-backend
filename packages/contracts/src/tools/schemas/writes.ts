import { z } from 'zod';
import { channelNameSchema } from '../../adapters/channel';
import { idempotencyKeySchema } from '../../runtime/outbox';
import { replacesApprovalSchema } from './approvals';

// Mutating tool arg surface (ADR-0021; execute_code per ADR-0023). These schemas are the
// PreToolUse validation seam for the write tools: strictObject makes an unknown arg a parse
// failure, and every external mutation is autonomy-gated (ADR-0018) before any adapter call.

// The owner-confirm route for a privileged action whose arguments came from external content (ADR-0049): the
// intended tool and its exact arguments are frozen on a card, and on approval the dispatcher replays that one call.
// The tool name is checked against the tool union by the handler, which also validates args against that tool's schema.
export const proposeActionArgsSchema = z.strictObject({
  tool: z.string().min(1).max(64),
  args: z.record(z.string(), z.unknown()),
  reasoning: z.string().min(1).max(500),
});
export type ProposeActionArgs = z.infer<typeof proposeActionArgsSchema>;

// Delivery is an exactly-once outbox side effect (ADR-0054): the repo-canonical 64-hex key
// collapses a retry onto the prior send instead of double-delivering.
export const sendMessageArgsSchema = z.strictObject({
  channel: channelNameSchema,
  content: z.string().min(1).max(4_096),
  idempotency_key: idempotencyKeySchema,
});
export type SendMessageArgs = z.infer<typeof sendMessageArgsSchema>;

// Google Tasks is an explicitly selected provider surface. Due dates are calendar dates:
// this API discards time of day.
export const googleTaskChangesSchema = z.strictObject({
  title: z.string().trim().min(1).max(1024).optional(),
  notes: z.string().max(8192).nullable().optional(),
  due_date: z.iso.date().nullable().optional(),
});
export const proposeGoogleTaskChangeArgsSchema = z.strictObject({
  source: z.literal('google_tasks'),
  account: z.email().optional(),
  action: z.enum(['create', 'update', 'complete', 'reopen']),
  task_list_id: z.string().trim().min(1).max(1024),
  task_id: z.string().trim().min(1).max(1024).optional(),
  changes: googleTaskChangesSchema.optional(),
  reason: z.string().trim().min(1).max(500),
}).superRefine((args, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (args.action === 'create') {
    if (args.task_id || !args.changes?.title) fail('Creation requires a title and no existing task id');
  } else if (!args.task_id) fail('Existing Google task changes require the exact task id');
  if (args.action === 'update' && (!args.changes || !Object.keys(args.changes).length)) fail('Update requires at least one explicit change');
  if ((args.action === 'complete' || args.action === 'reopen') && args.changes !== undefined) fail('Completion and reopening only change status');
});
export type ProposeGoogleTaskChangeArgs = z.infer<typeof proposeGoogleTaskChangeArgsSchema>;
export type GoogleTaskChanges = z.infer<typeof googleTaskChangesSchema>;
// Re-projected evidence from an exact provider read. No credentials or implicit account
// selection enter a proposal; the host pins connection+email before displaying approval.
export const googleTaskResourceSchema = z.strictObject({
  id: z.string().min(1).max(1024), task_list_id: z.string().min(1).max(1024),
  title: z.string().max(2000), status: z.enum(['todo', 'done']),
  notes: z.string().max(100_000).nullable(), due_date: z.iso.date().nullable(),
  etag: z.string().min(1).max(1024), parent: z.string().max(1024).nullable(),
  deleted: z.boolean(), assigned: z.boolean(),
});
export type GoogleTaskResource = z.infer<typeof googleTaskResourceSchema>;
export const googleTaskProposalSchema = z.strictObject({
  args: proposeGoogleTaskChangeArgsSchema,
  operation_ref: z.string().min(1).max(256).optional(),
  account: z.strictObject({ connection_id: z.string().min(1).max(1024), email: z.email() }),
  list: z.strictObject({ id: z.string().min(1).max(1024), title: z.string().max(2000), etag: z.string().min(1).max(1024) }),
  before: googleTaskResourceSchema.nullable(),
}).superRefine((p, ctx) => {
  if (p.list.id !== p.args.task_list_id || p.args.account && p.args.account.toLowerCase() !== p.account.email.toLowerCase() || (p.args.action === 'create' ? p.before !== null : !p.before || p.before.id !== p.args.task_id || p.before.task_list_id !== p.args.task_list_id)) ctx.addIssue({ code: 'custom', message: 'Google task proposal target identity differs' });
});
export type GoogleTaskProposal = z.infer<typeof googleTaskProposalSchema>;

// Drafts carry no approval rail; sends do. Tool args carry bare addresses: display-name
// forms are the adapter's inbound draft shape, never the model's outbound one.
export const draftEmailArgsSchema = z.strictObject({
  account: z.email().optional(),
  to: z.array(z.email()).min(1).max(50).describe('A list of addresses, even for one person: ["sam@example.com"], never a bare string.'),
  cc: z.array(z.email()).max(50).optional().describe('A list of addresses, like to.'),
  bcc: z.array(z.email()).max(50).optional().describe('A list of addresses, like to.'),
  subject: z.string().min(1).max(200),
  body_markdown: z.string().min(1).max(10_000),
  reply_to_thread_id: z.string().min(1).optional(),
  in_reply_to_msg_id: z.string().min(1).optional(),
});
export type DraftEmailArgs = z.infer<typeof draftEmailArgsSchema>;

// send_email shares the draft's arg shape but not its path: the tool only PROPOSES. The
// approval rail binds the canonicalized raw MIME bytes + sha256 digest the owner saw, and the
// executor replays exactly those bytes via users.messages.send - never drafts.send, never a
// re-serialization of model args (IMPLEMENTATION_CONTRACTS: gmail send TOCTOU boundary).
export const sendEmailArgsSchema = draftEmailArgsSchema.extend({ replaces: replacesApprovalSchema });
export type SendEmailArgs = z.infer<typeof sendEmailArgsSchema>;

// A send as Waldo from the owner's Waldo address. It only proposes, like send_email; the desk re-renders the stored draft and
// sends that. Cloudflare Email Service takes at most 50 recipients in all, and has no Bcc in a structured send.
export const AGENT_MAIL_SEND_RECIPIENTS_MAX = 50;
export const sendAgentMailArgsSchema = z.strictObject({
  to: z.array(z.email()).min(1).max(AGENT_MAIL_SEND_RECIPIENTS_MAX),
  cc: z.array(z.email()).max(AGENT_MAIL_SEND_RECIPIENTS_MAX - 1).optional(),
  subject: z.string().min(1).max(200).regex(/^[^\r\n]*$/),
  body_markdown: z.string().min(1).max(10_000),
  // The Message-ID of the mail in Waldo's thread this replies to, angle brackets included.
  in_reply_to: z.string().min(3).max(998).regex(/^<[^<>\s@]+@[^<>\s@]+>$/).optional(),
  replaces: replacesApprovalSchema,
}).refine(args => args.to.length + (args.cc?.length ?? 0) <= AGENT_MAIL_SEND_RECIPIENTS_MAX, { error: 'at most 50 recipients in all', path: ['cc'] });
export type SendAgentMailArgs = z.infer<typeof sendAgentMailArgsSchema>;

// Typed even though 'execute_code' sits in zero current ACLs (ADR-0050):
// re-enabling is an ACL change, not a breaking type change. The 30_000 ms hard cap and the
// empty-by-default egress allowlist are ADR-0023 law.
export const executeCodeArgsSchema = z.strictObject({
  language: z.enum(['python', 'js']),
  code: z.string().min(1).max(50_000),
  stdin: z.string().max(10_000).optional(),
  allow_hosts: z.array(z.string().min(1)).max(20).default([]),
  timeout_ms: z.int().min(1_000).max(30_000).default(30_000),
  memory_mb: z.int().min(64).max(512).default(256),
});
export type ExecuteCodeArgs = z.infer<typeof executeCodeArgsSchema>;
