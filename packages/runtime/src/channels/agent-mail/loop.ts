import PostalMime from 'postal-mime';
import type { InboxFactInput, ReadThreadArgs, ToolEligibility, ToolHandler } from '@waldo/contracts';
import { inboundEmailFact } from '../../ingress/email';
import type { ToolDispatcherContext } from '../../tools/dispatcher';
import type { AgentMailInbox } from './inbox';
import { AGENT_MAIL_DIRECTORY_RETRY_MS, mailForModel } from './turn';

export const INBOUND_THREAD_PREFIX = 'inbound:';

// Mail to the Waldo address runs no turn of its own: each admitted row, one admitted before this release included, becomes
// one pointer fact and is handed over (its bytes kept for the read below). A handle released since closes its mail unread,
// as the turn did. routesHere throws when the directory cannot say; the rest waits. With nothing pending, rows left mid
// hand-off by an evicted object (not in attempts) are recovered instead. Returns whether there was mail to hand over.
export const handToLoop = async (deps: Readonly<{ inbox: AgentMailInbox; attempts: ReadonlySet<string>; routesHere(handle: string): Promise<boolean>; append(fact: InboxFactInput): void }>): Promise<boolean> => {
  if (!deps.inbox.pending().length) { deps.inbox.recover(deps.attempts); return false; }
  for (const row of deps.inbox.pending()) {
    let routed: boolean;
    try { routed = await deps.routesHere(row.handle); } catch { deps.inbox.retryLater(AGENT_MAIL_DIRECTORY_RETRY_MS); return true; }
    if (!routed) { deps.inbox.end(row, 'closed'); continue; }
    const head = await PostalMime.parse(deps.inbox.raw(row.id)).catch(() => null);
    deps.append(inboundEmailFact({ handle: row.handle, rowId: row.id, from: head?.from?.address ?? '', admittedAt: row.admitted_at }));
    deps.inbox.handOff(row);
  }
  return true;
};

type Deps = Readonly<{ inbox: () => AgentMailInbox; address(handle: string): string; canaries(): readonly string[] }>;
type Handler = ToolHandler<any, unknown, ToolDispatcherContext>;

// read_thread also opens mail to the owner's Waldo address that the loop was handed (thread_id "inbound:<row>"), so the run
// reads the whole message where the fact only points at it. It is offered while such a mail is kept, Gmail or not. The
// message is prepared as the mail turn prepared it (scribed, codes and long runs out, the body cut where read_thread stops)
// and is outside content whoever the From line names. The notice keeps it only until it has been read, so the first read
// deletes the bytes.
export const withAgentMailReads = (handlers: readonly Handler[], deps: Deps): Handler[] => handlers.map(handler => handler.name !== 'read_thread' ? handler : {
  ...handler,
  eligible: async (): Promise<ToolEligibility> => {
    if (deps.inbox().hasKept()) return { ok: true };
    return handler.eligible ? handler.eligible() : { ok: true };
  },
  async handle(args: ReadThreadArgs, ctx: ToolDispatcherContext) {
    if (!args.thread_id.startsWith(INBOUND_THREAD_PREFIX)) return handler.handle(args, ctx);
    const inbox = deps.inbox(), kept = inbox.kept(args.thread_id.slice(INBOUND_THREAD_PREFIX.length));
    if (kept === null) return { ok: true, data: { thread_id: args.thread_id, kept: false, note: 'This mail is no longer kept: Waldo keeps mail to its address only until it has read it, at most 24 hours, and not after the address is released or a forget names it.' }, source_taint: 'external' };
    const mail = await mailForModel(kept.raw, kept.row, deps.address(kept.row.handle), ctx.session?.canary_tokens ?? deps.canaries());
    inbox.dropKept(kept.row.id);
    return { ok: true, data: { thread_id: args.thread_id, kept: true, mail: mail.text }, source_taint: 'external' };
  },
});
