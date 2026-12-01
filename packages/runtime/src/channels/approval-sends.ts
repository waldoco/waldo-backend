import { b64url, buildMime, sendRefused, sentCheck, sha256Hex, type GoogleClient, type SentEvidence } from '../connectors/google';
import { ownerMailText, renderOwnerMail } from './agent-mail/render';
import { AGENT_MAIL_REFUSED, agentMailRefusal, agentMailSendCode, type AgentMailSendCode, type AgentMailSendProposal } from './agent-mail/send';
import type { ApprovalDecision, approvalDesk, DeskAction, EmailSendProposal, MessageSendProposal } from './approvals';
import { ProxyIntentError } from '../connectors/proxy-intent';
import { EffectNotAppliedError, EffectUnknownError, type EffectReadback, type EffectReceipt } from './owner-effect-ledger';

// The three sends an approval runs: an email from the owner's Gmail, a message on a connected channel, and an email from
// Waldo's own address. Each re-checks its stored draft, claims the card right before its effect, and records how it ended.

const SENT_RESEARCHES = 2;
const SENT_RESEARCH_GAP_MS = 1_500;
export const describeAgentMail = (p: AgentMailSendProposal) => `Send email as Waldo from ${p.from.address} to ${p.to.join(', ')}: "${p.subject}"`;
// Gmail is handed exactly the words the card shows: the frozen bytes carry their digest and are the canonical MIME of the
// shown recipients, subject and body, and the subject stays one header line (MIME would fold a line break into a space).
const emailIntact = async (p: EmailSendProposal): Promise<boolean> => {
  if (/[\r\n]/.test(p.subject) || await sha256Hex(p.raw) !== p.digest) return false;
  if (p.signature) {
    const rendered = renderOwnerMail({ subject: p.subject, body_markdown: p.body }, p.signature.first_name, { to: p.to, ...(p.cc ? { cc: p.cc } : {}), ...(p.bcc ? { bcc: p.bcc } : {}) },
      { messageId: p.message_id, ...(p.inReplyTo ? { inReplyTo: p.inReplyTo } : {}), ...(p.references ? { references: p.references } : {}) });
    return rendered.ok && p.raw === b64url(new TextEncoder().encode(rendered.mime));
  }
  try {
    return p.raw === b64url(new TextEncoder().encode(buildMime({ to: p.to, ...(p.cc ? { cc: p.cc } : {}), ...(p.bcc ? { bcc: p.bcc } : {}), subject: p.subject, body: p.body,
      messageId: p.message_id, ...(p.inReplyTo ? { inReplyTo: p.inReplyTo } : {}), ...(p.references ? { references: p.references } : {}) })));
  } catch { return false; }
};

type DeskDeps = Parameters<typeof approvalDesk>[1];
// kind: one of the three sends, which the desk checks before it calls.
type SendRow = Readonly<{ id: string; kind: string; payload_json: string }>;
export type SendStep = Readonly<{
  id: string; entry: SendRow; action: DeskAction; recovering: boolean; operationRef: string; trace: string; started: number;
  deps: Pick<DeskDeps, 'google' | 'log' | 'now' | 'wait' | 'sendMessage' | 'canSendMessage' | 'agentMail' | 'effects'>;
  setStatus(id: string, status: 'done' | 'failed' | 'skipped' | 'uncertain'): void;
  // The compare-and-claim right before the effect; a decision when the card is no longer the claimer's to send.
  claim(id: string): ApprovalDecision | null;
  effect(operationId: string, tool: string, payload: unknown, dispatch: () => Promise<EffectReceipt>, reconcile: () => Promise<EffectReadback>): Promise<EffectReceipt>;
  keyHolder(key: string, selfId: string, kind?: 'message_send' | 'agent_mail_send'): Readonly<{ id: string; status: string; payload_json: string }> | undefined;
  changedSend(entry: SendRow): ApprovalDecision;
  describeEmail(p: EmailSendProposal): string;
  describeMessage(p: MessageSendProposal): string;
}>;

// early: the decision ends here, before the desk logs the approval as handled.
export const sendApproved = async (step: SendStep): Promise<ApprovalDecision | Readonly<{ early: ApprovalDecision }>> => {
  const { id, entry, action, recovering, operationRef, trace, started, deps, setStatus, effect, keyHolder, changedSend, describeEmail, describeMessage } = step;
  const claimOpen = step.claim;
  let out: ApprovalDecision;
  if (entry.kind === 'email_send') {
    const ep = JSON.parse(entry.payload_json) as EmailSendProposal;
    if (action === 'u') {
      out = { toast: 'Already sent', message: "That email already went out, and a sent email can't be recalled. Nothing was reversed." };
    } else {
      const client = await deps.google({id:`approval:${id}:apply`},'mail',ep.account);
      if (client === null || (ep.account && client.account?.email?.toLowerCase() !== ep.account.toLowerCase())) {
        out = { toast: 'Google is not connected', message: 'I could not send that because Google is not connected.' };
      } else if (!await emailIntact(ep)) {
        setStatus(id, 'failed');
        out = changedSend(entry);
      } else {
        if (!recovering) {
          const lost = claimOpen(id);
          if (lost) return { early: lost };
        }
        // Sent needs Gmail metadata with SENT, our exact Message-ID and the intended thread. Each step logs a
        // fixed code, never content, so a send that ends unknown says which check failed.
        const hop = (name: string, ok: boolean, code: string, from: number) => deps.log({ trace, hop: name, ms: deps.now() - from, ok, code });
        let sent: Awaited<ReturnType<GoogleClient['sendRaw']>> | undefined;
        let refused = false;
        const pause = deps.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
        // The thread the copy must be in: the proposal's, or else the one the send returned.
        const intendedThread = () => ep.thread_id ?? sent?.thread_id;
        const check = async (name: 'email_verify' | 'email_reconcile'): Promise<Readonly<{ code: string; landed?: SentEvidence }>> => {
          const from = deps.now();
          try {
            const landed = await client.findSentByMessageId(ep.message_id, ep.thread_id, sent?.message_id);
            const code = sentCheck(landed, ep.message_id, intendedThread(), sent?.message_id);
            const proven = code === 'verified' || code === 'rfc822_rewritten';
            hop(name, proven, code, from);
            return proven ? { code, landed: landed as SentEvidence } : { code };
          } catch { hop(name, false, 'unreadable', from); return { code: 'unreadable' }; }
        };
        const readback = async (name: 'email_verify' | 'email_reconcile') => (await check(name)).landed ?? null;
        // Gmail search can trail a send by seconds, so a miss is searched twice more before it stays unknown.
        // A copy that was found but failed a check is not searched again.
        const searched = async () => {
          for (let attempt = 0; ; attempt++) {
            const result = await check('email_verify');
            if (result.code !== 'not_found' || attempt === SENT_RESEARCHES) return result;
            await pause(SENT_RESEARCH_GAP_MS);
          }
        };
        // After a miss, whether the sent copy carries our Message-ID tells a slow search from a rewritten header.
        const diagnose = async (): Promise<string | undefined> => {
          const from = deps.now();
          let code = 'unavailable';
          let header: string | undefined;
          if (sent?.thread_id && client.threadPage) {
            try {
              code = 'not_in_thread';
              let cursor: string | undefined;
              for (let page = 0; page < 5; page++) {
                const read = await client.threadPage(sent.thread_id, 20, cursor);
                const copy = read.messages.find(message => message.id === sent!.message_id);
                if (copy) { code = copy.message_id === ep.message_id ? 'header_matches' : copy.message_id ? 'header_differs' : 'header_absent'; header = code === 'header_differs' ? copy.message_id : undefined; break; }
                if (!read.cursor) break;
                cursor = read.cursor;
              }
            } catch { code = 'unreadable'; }
          }
          hop('email_diagnose', false, code, from);
          return header;
        };
        // Gmail can rewrite the Message-ID of an API send, so a search by ours never finds it. The header Gmail
        // gave the copy the send returned is searched strictly instead: SENT, that exact header, the intended
        // thread and the same Gmail id. A lost response has no id, so it never gets here and stays unknown.
        const rewritten = async (header: string): Promise<SentEvidence | null> => {
          for (let attempt = 0; ; attempt++) {
            const from = deps.now();
            let code: string;
            let landed: unknown;
            try { landed = await client.findSentByMessageId(header, ep.thread_id); code = sentCheck(landed, header, intendedThread(), sent!.message_id); }
            catch { code = 'unreadable'; }
            hop('email_verify', code === 'verified', code === 'verified' ? 'rfc822_rewritten' : code, from);
            if (code === 'verified') return landed as SentEvidence;
            if (code !== 'not_found' || attempt === 1) return null;
            await pause(SENT_RESEARCH_GAP_MS);
          }
        };
        hop('email_thread', true, ep.thread_id ? 'thread_set' : 'no_thread', deps.now());
        try {
          await effect(`${operationRef}:apply`, 'send_email', ep, async () => {
            const from = deps.now();
            try { sent = await client.sendRaw(ep.raw, ep.thread_id); }
            catch (error) { refused = sendRefused(error); hop('email_send', false, refused ? 'refused' : 'unknown', from); throw error; }
            hop('email_send', true, 'sent', from);
            // A search that also filters by the intended thread misses a copy Gmail filed in another thread.
            if (ep.thread_id) hop('email_thread_match', sent.thread_id === ep.thread_id, sent.thread_id === ep.thread_id ? 'same_thread' : 'other_thread', from);
            const { code, landed } = await searched();
            const header = !landed && code === 'not_found' ? await diagnose() : undefined;
            const proof = landed ?? (header ? await rewritten(header) : null);
            if (!proof) throw new EffectUnknownError();
            return { provider_id: proof.message_id, result: proof };
          }, async () => {
            const landed = await readback('email_reconcile');
            return landed ? { status: 'done', receipt: { provider_id: landed.message_id, result: landed } } : refused ? { status: 'not_applied' } : { status: 'unknown' };
          });
          setStatus(id, 'done');
          out = { toast: 'Sent', message: `Sent: ${describeEmail(ep)}. This one can't be undone.` };
        } catch (error) {
          if (!deps.effects && !(error instanceof ProxyIntentError) && await readback('email_reconcile')) {
            setStatus(id, 'done');
            return { early: { toast: 'Sent', message: `Sent: ${describeEmail(ep)}. Gmail confirmed it after a hiccup; it went out exactly once.` } };
          }
          if (error instanceof EffectNotAppliedError || (!deps.effects && refused)) {
            setStatus(id, 'failed');
            out = { toast: 'Not sent', message: `Gmail refused that send, so nothing went out: ${describeEmail(ep)}. Ask me again; if it keeps failing, reconnect Google.` };
          } else {
            setStatus(id, 'uncertain');
            out = { toast: 'Outcome unknown', message: 'The send outcome is unknown. Check Gmail before retrying; nothing was sent again.' };
          }
        }
      }
    }
  } else if (entry.kind === 'message_send') {
    const mp = JSON.parse(entry.payload_json) as MessageSendProposal;
    if (action === 'u') {
      out = { toast: 'Already sent', message: "That message already went out, and a sent message can't be recalled. Nothing was reversed." };
    } else if (!deps.sendMessage) {
      out = { toast: 'Messaging is not set up', message: 'I could not send that because messaging is not set up on this Waldo yet.' };
    } else if (deps.canSendMessage?.(mp.channel) === false) {
      out = { toast: 'Channel not connected', message: `I could not send that because ${mp.channel} is not connected to this Waldo. Nothing was sent.` };
    } else if (!recovering && (() => { const holder = keyHolder(mp.idempotency_key, id); if (!holder) return false; const held = JSON.parse(holder.payload_json) as MessageSendProposal; return held.channel !== mp.channel || held.content !== mp.content ? 'conflict' : holder.status; })()) {
      const holder = keyHolder(mp.idempotency_key, id)!;
      const held = JSON.parse(holder.payload_json) as MessageSendProposal;
      if (held.channel !== mp.channel || held.content !== mp.content) {
        setStatus(id, 'failed');
        out = { toast: 'Key already used', message: 'A different message already used this send key, so nothing was sent. Ask me again and I will prepare a fresh one.' };
      } else {
        setStatus(id, holder.status === 'done' ? 'done' : 'skipped');
        out = holder.status === 'done'
          ? { toast: 'Already sent', message: `That exact message already went out once, so nothing was sent twice: ${describeMessage(mp)}` }
          : { toast: 'Already handled.', message: 'That message is already being sent or its outcome is unknown. Nothing was sent again.' };
      }
    } else {
      if (!recovering) {
        const lost = claimOpen(id);
        if (lost) return { early: lost };
      }
      try {
        await effect(`${operationRef}:apply`, 'send_message', mp, async () => { const sent = await deps.sendMessage!(mp); if (deps.effects && !sent?.provider_id) throw new EffectUnknownError(); return { provider_id: sent?.provider_id ?? mp.idempotency_key, result: null }; }, async () => ({ status: 'unknown' }));
        setStatus(id, 'done');
        out = { toast: 'Sent', message: `Sent: ${describeMessage(mp)} This one can't be undone.` };
      } catch (error) {
        deps.log({ trace, hop: 'message_effect_unknown', ms: 0, ok: false, error: String(error) });
        setStatus(id, 'uncertain');
        out = { toast: 'Outcome unknown', message: 'The message outcome is unknown. Check the channel before retrying; nothing was sent again.' };
      }
    }
  } else {
    const ap = JSON.parse(entry.payload_json) as AgentMailSendProposal;
    // A fixed code only: the provider's message, the addresses, the words and the provider id never reach a log.
    const hop = (code: string, ok = false) => deps.log({ trace, hop: 'agent_mail_send', ms: deps.now() - started, ok, code });
    const holder = action === 'a' && !recovering ? keyHolder(ap.idempotency_key, id, 'agent_mail_send') : undefined;
    // An earlier approval of this card may have sent it, so nothing found now turns it into "not sent".
    const unknownStill: ApprovalDecision = { toast: 'Outcome unknown', message: "The send outcome is unknown, and the mail service can't be asked afterwards. Check with the recipients before sending it again; nothing was sent again." };
    if (action === 'u') {
      out = { toast: 'Already sent', message: "That email already went out, and a sent email can't be recalled. Nothing was reversed." };
    } else if (!deps.agentMail) {
      out = recovering ? unknownStill : { toast: 'Not set up', message: 'Sending as Waldo is not set up on this Waldo yet, so nothing was sent.' };
    } else if (holder) {
      if ((JSON.parse(holder.payload_json) as AgentMailSendProposal).parts_digest !== ap.parts_digest) {
        setStatus(id, 'failed');
        out = { toast: 'Key already used', message: 'A different email already used this send key, so nothing was sent. Ask me again and I will prepare a fresh one.' };
      } else {
        setStatus(id, holder.status === 'done' ? 'done' : 'skipped');
        out = holder.status === 'done'
          ? { toast: 'Already sent', message: `That exact email already went out once, so nothing was sent twice: ${describeAgentMail(ap)}` }
          : { toast: 'Already handled.', message: 'That email is already being sent or its outcome is unknown. Nothing was sent again.' };
      }
    } else {
      const parts = await deps.agentMail.intact(ap).catch(() => null);
      if (!parts) {
        hop('changed');
        if (recovering) out = unknownStill;
        else { setStatus(id, 'failed'); out = changedSend(entry); }
      } else {
        if (!recovering) {
          const lost = claimOpen(id);
          if (lost) return { early: lost };
        }
        const agentMail = deps.agentMail;
        let code: AgentMailSendCode | 'other' = 'other', refused = false;
        try {
          const receipt = await effect(`${operationRef}:apply`, 'send_agent_mail', ap, async () => {
            let sent: { messageId: string };
            try { sent = await agentMail.send(parts); }
            catch (error) {
              code = agentMailSendCode(error);
              refused = agentMailRefusal(code) !== null;
              throw refused ? new EffectNotAppliedError() : new EffectUnknownError();
            }
            if (typeof sent?.messageId !== 'string' || !sent.messageId) throw new EffectUnknownError();
            return { provider_id: sent.messageId, result: null };
          }, async () => ({ status: refused ? 'not_applied' : 'unknown' }));
          setStatus(id, 'done');
          hop('sent', true);
          try { agentMail.sent(receipt.provider_id, ap); } catch { hop('thread_unrecorded'); }
          out = { toast: 'Sent', message: `Sent: ${describeAgentMail(ap)}. This one can't be undone.` };
        } catch (error) {
          hop(code);
          if (error instanceof EffectNotAppliedError) {
            const why = agentMailRefusal(code);
            setStatus(id, 'failed');
            out = { toast: 'Not sent', message: `Not sent: ${why ? AGENT_MAIL_REFUSED[why] : 'the mail service refused it'}, so nothing went out: ${describeAgentMail(ap)}.` };
          } else {
            setStatus(id, 'uncertain');
            out = unknownStill;
          }
        }
      }
    }
  }
  return out;
};
