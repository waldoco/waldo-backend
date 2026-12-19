import { iMessageBindingSchema, opaqueIMessageIdSchema, type IMessageStandardReaction } from '@waldo/contracts';
import { createOwnerTurnContext, type OwnerContextSources } from '../../context-composer/owner-turn';
import { surfaceOwnerAdmission } from '../../identity/surface-owner-admission';
import { selectTranscriber } from '../../llm/transcriber';
import type { Transcriber } from '../telegram-media';
import { ClosedRunError, type RunEffectScope } from '../run-effect-scope';
import { bindingDigest, bindingFromAuthority, iMessageComposition, type IMessageBridgeDO, type IMessageEnv, type IMessageReactionHandoff, type IMessageTurnHandoff } from './bridge-do';
import { sha256Hex } from './crypto';
import { iMessageDirectory, type BridgeAuthority } from './directory';
import { IMESSAGE_BUSY_RETRY_MS, IMessageFinalOutbox, type IMessageOutboxRecord } from './final-outbox';
import { IMessageOwnerInbox, type IMessageInboxRecord } from './owner-inbox';
import { IMESSAGE_MEDIA_REPLIES, iMessageMediaNotes, iMessageMediaSchema, openIMessageMedia, photonAttachmentSource, type OpenedIMessageMedia } from './photon-media';
import { ownerWords, type InboundPart } from '../owner-inbound-turn';
import { uploadKeeper } from '../upload-keeper';
import { workspaceOwnerHost } from '../workspace-host';
import type { TapbackPort } from '../../tools/live/react-to-message';
import { STANDARD_REACTION_EMOJI } from '../reactions';

// Small adapters the physical owner DO composes; the brain (responder, memory, tools, effect
// scopes) is the existing owner runtime, never a second agent.

// `wait` is the pause between busy-slot polls; absent, it is a real timer.
export type OwnerHost = Readonly<{ storage: DurableObjectStorage; id: DurableObjectId; env: IMessageEnv; ownerNamespace?: DurableObjectNamespace; wait?: (ms: number) => Promise<void> }>;

/** Fresh canonical authority for an inbox record: same owner DO, same revision, same exact binding. */
// The sender's own authority: on an owner bridge it is the bridge authority for its bound sender; on a
// shared bridge it comes from that sender's own presence. Another owner's Waldo is never reachable.
export const currentIMessageAuthority = async (env: IMessageEnv, record: Pick<IMessageInboxRecord, 'environment' | 'binding' | 'revision' | 'ownerDoName' | 'bindingDigest'>): Promise<BridgeAuthority> => {
  const found = await iMessageDirectory(env).senderAuthority(record.environment, record.binding.bridgeId, record.binding.accountId, record.binding.subject);
  const a = found && found.state !== 'unknown_sender' ? found : null;
  const binding = a ? bindingFromAuthority(a) : null;
  if (!a || !binding || a.revision !== record.revision || a.doName !== record.ownerDoName || await bindingDigest(binding) !== record.bindingDigest) throw new ClosedRunError();
  return a;
};

/** Bridge -> owner handoff. Physical DO, fresh authority and exact binding precede the durable write. */
export const admitIMessageHandoff = async (host: OwnerHost, input: IMessageTurnHandoff)
  : Promise<'admitted' | 'duplicate' | 'conflict' | 'capacity' | 'refused'> => {
  const c = iMessageComposition(host.env);
  if (!c || !host.ownerNamespace || host.ownerNamespace.idFromName(input.ownerDoName).toString() !== host.id.toString()) return 'refused';
  const known = host.storage.kv.get<string>('do_name');
  if (known !== undefined && known !== input.ownerDoName) return 'refused';
  const binding = iMessageBindingSchema.safeParse(input.binding);
  const media = iMessageMediaSchema.optional().safeParse(input.media);
  // Bytes never cross from the bridge; files arrive as media references, and a message may be files alone.
  if (!binding.success || !media.success || binding.data.conversationKind !== 'direct' || input.envelope.surface !== 'imessage'
    || input.envelope.conversationRef !== JSON.stringify(['imessage', binding.data.bridgeId, binding.data.accountId, binding.data.chatGuid])
    || typeof input.envelope.text !== 'string' || (!input.envelope.text.trim() && !media.data && input.unreadable !== true) || input.envelope.attachments?.length || input.envelope.attachmentRefs?.length
    || (input.unreadable !== undefined && (input.unreadable !== true || !!input.envelope.text || !!media.data))
    || (input.replyQuote !== undefined && typeof input.replyQuote !== 'string')) return 'refused';
  const digestOfBinding = await bindingDigest(binding.data);
  const record = { environment: input.environment, binding: binding.data, revision: input.revision, ownerDoName: input.ownerDoName, bindingDigest: digestOfBinding };
  try { await currentIMessageAuthority(host.env, record); } catch { return 'refused'; }
  if (known === undefined) host.storage.kv.put('do_name', input.ownerDoName);
  const commandId = `wrc_${(await sha256Hex(input.dedupKey)).slice(0, 40)}`;
  const ref = input.envelope.messageRef;
  const messageRef = ref && ref.conversationRef === input.envelope.conversationRef && opaqueIMessageIdSchema.safeParse(ref.id).success && Number.isInteger(ref.partIndex) && ref.partIndex! >= 0
    ? { messageGuid: ref.id, partIndex: ref.partIndex! } : undefined;
  const result = await new IMessageOwnerInbox(host.storage).admit({
    ...record, dedupKey: input.dedupKey, digest: input.digest, text: input.envelope.text, conversationRef: input.envelope.conversationRef,
    bridgeDoName: input.bridgeDoName, commandId, occurredAt: Math.min(input.occurredAt, Date.now()), ...(media.data ? { media: media.data } : {}), ...(messageRef ? { messageRef } : {}),
    ...(input.unreadable ? { unreadable: true as const } : {}),
    ...(input.envelope.replyTo || ref?.threadOriginatorId ? { ownerThreaded: true as const } : {}),
    ...(input.replyQuote !== undefined ? { replyNote: `[Replying to your message: ${JSON.stringify(input.replyQuote)}]` } : {}),
  });
  return result.kind;
};

const TAPBACK = STANDARD_REACTION_EMOJI;

/**
 * Bridge -> owner: the owner's tapback on a message Waldo sent them, kept as one line for their next turn on that chat. Fresh
 * authority and the exact binding precede the write, as for a turn; nothing runs, and no approval or card is read or changed.
 */
export const noteIMessageReactionHandoff = async (host: OwnerHost, input: IMessageReactionHandoff): Promise<'noted' | 'refused'> => {
  const c = iMessageComposition(host.env);
  if (!c || !host.ownerNamespace || host.ownerNamespace.idFromName(input.ownerDoName).toString() !== host.id.toString()
    || host.storage.kv.get<string>('do_name') !== input.ownerDoName) return 'refused';
  const binding = iMessageBindingSchema.safeParse(input.binding);
  if (!binding.success || binding.data.conversationKind !== 'direct' || !Object.hasOwn(TAPBACK, input.type) || !opaqueIMessageIdSchema.safeParse(input.target.messageGuid).success
    || !Number.isInteger(input.target.partIndex) || typeof input.quoted !== 'string') return 'refused';
  const record = { environment: input.environment, binding: binding.data, revision: input.revision, ownerDoName: input.ownerDoName, bindingDigest: await bindingDigest(binding.data) };
  try { await currentIMessageAuthority(host.env, record); } catch { return 'refused'; }
  const conversationRef = JSON.stringify(['imessage', binding.data.bridgeId, binding.data.accountId, binding.data.chatGuid]);
  const key = await sha256Hex(JSON.stringify([conversationRef, input.target.messageGuid, input.target.partIndex, input.type]));
  new IMessageOwnerInbox(host.storage).noteReaction({ key, conversationRef, bindingDigest: record.bindingDigest,
    line: `[Owner reacted ${TAPBACK[input.type]} to your message: ${JSON.stringify(input.quoted)}]` }, input.action);
  return 'noted';
};

/**
 * What an iMessage turn's model reads beside its text when there is more than the text: the owner's words, the message of
 * Waldo's they replied to, the tapbacks they left since their last turn, then the files opened for it. Null for a turn that
 * is its text alone.
 */
export const iMessageTurnParts = (record: Pick<IMessageInboxRecord, 'updateId' | 'text' | 'reactions' | 'replyNote'>, opened: OpenedIMessageTurnMedia | null)
  : Readonly<{ updateId: number; parts: readonly InboundPart[]; attachments: OpenedIMessageTurnMedia['attachments'] }> | null => {
  const notes = [...(record.replyNote ? [record.replyNote] : []), ...(record.reactions ?? [])].map((text): InboundPart => ({ authorship: 'media_note', text }));
  if (!opened && !notes.length) return null;
  return { updateId: record.updateId, parts: [...ownerWords(record.text), ...notes, ...(opened?.parts ?? [])], attachments: opened?.attachments ?? [] };
};

// The files an iMessage turn opened, for the turn being answered: the same run and the same update id. Update ids are
// numbered per channel from the same base, so a turn on another channel can carry the same one; its run is never this one.
export const openedForTurn = <Opened extends { updateId: number; runId: string }>(opened: Opened | null, turn: Readonly<{ updateId: number; runScope?: Readonly<{ runId: string }> }>): Opened | null =>
  opened !== null && opened.updateId === turn.updateId && opened.runId === turn.runScope?.runId ? opened : null;

/** The text an iMessage turn runs on and is admitted as: the owner's words, or for files alone the notes the model reads for them. */
export const iMessageTurnText = (record: Pick<IMessageInboxRecord, 'text' | 'media'>): string =>
  record.text || iMessageMediaNotes(record.media?.files ?? []).map(note => note.text).join('\n');

/**
 * Owner context for one running iMessage record: surfaceOwnerAdmission re-reads authority whenever its last matching read has
 * aged out. onOwnerChain: the turn runs on the owner's own chain, the one their app turns and Waldo's runs read (an owner with
 * the app, on the one timeline); otherwise on the iMessage chat's own chain.
 */
export const iMessageOwnerContext = async (host: OwnerHost, record: IMessageInboxRecord, scope: RunEffectScope, sources: Pick<OwnerContextSources, 'ownerProfile' | 'health'> = {}, onOwnerChain = false) => {
  const lookup = async () => {
    scope.admit();
    const a = await currentIMessageAuthority(host.env, record);
    scope.admit();
    return { ownerId: a.ownerId, bindingRef: a.presenceId ?? a.bridgeId, revision: a.revision, physicalDoId: host.id.toString() };
  };
  const context = createOwnerTurnContext(await surfaceOwnerAdmission({ scope, lookup, expectedPhysicalDoId: host.id.toString(), surface: 'imessage',
    subject: record.binding.subject, occurrenceKey: record.dedupKey, occurredAt: Math.min(record.occurredAt, record.admittedAt), text: iMessageTurnText(record) }), { ...(onOwnerChain ? {} : { conversationRef: record.conversationRef }), ...sources });
  if (!onOwnerChain && context.conversationRef !== record.conversationRef) throw new ClosedRunError();
  return context;
};

/**
 * A running record's files, opened through Photon for its turn. When they cannot all be opened the owner gets one fixed
 * reply instead, frozen as the turn's reply in the transaction that closes it, so the event is answered once and settled.
 */
export type OpenedIMessageTurnMedia = Extract<OpenedIMessageMedia, { kind: 'opened' }>;
/** IMESSAGE_VOICE: the transcriber an iMessage voice note is heard with, the one owner chat uses; absent, voice gets the fixed reply. */
export const iMessageTranscriber = (env: IMessageEnv): Transcriber | undefined => env.IMESSAGE_VOICE === '1' ? selectTranscriber(env)?.transcribe : undefined;
export const openIMessageTurnMedia = async (host: OwnerHost, record: IMessageInboxRecord, scope: RunEffectScope)
  : Promise<Readonly<{ kind: 'text' | 'answered' }> | OpenedIMessageTurnMedia> => {
  if (record.unreadable) {
    scope.commit(() => { new IMessageFinalOutbox(host.storage).freeze(record, IMESSAGE_MEDIA_REPLIES.unreadable); new IMessageOwnerInbox(host.storage).closeFinal(record); });
    return { kind: 'answered' };
  }
  if (!record.media) return { kind: 'text' };
  const keep = host.env.WALDO_FILE_TOOLS === '1'
    ? uploadKeeper(() => workspaceOwnerHost(host.env, host.storage, host.id.toString(), record.ownerDoName, fetch, scope), record.ownerDoName) : undefined;
  const transcribe = iMessageTranscriber(host.env);
  const opened = await openIMessageMedia(record.media, { enabled: host.env.IMESSAGE_MEDIA === '1', source: photonAttachmentSource(host.env),
    sender: record.binding.subject, signal: scope.signal, admit: scope.admit, ...(keep ? { keep } : {}), ...(transcribe ? { transcribe } : {}) });
  if (opened.kind === 'opened') return opened;
  scope.commit(() => { new IMessageFinalOutbox(host.storage).freeze(record, opened.text); new IMessageOwnerInbox(host.storage).closeFinal(record); });
  return { kind: 'answered' };
};

const bridges = (host: OwnerHost) => host.env.IMESSAGE_BRIDGE_DO as unknown as DurableObjectNamespace<IMessageBridgeDO> | undefined;
const handOff = (host: OwnerHost, row: IMessageOutboxRecord) => {
  const ns = bridges(host);
  if (!ns) return Promise.resolve({ kind: 'retry' } as const);
  return ns.get(ns.idFromName(row.bridgeDoName)).enqueueReply({ replyRef: row.replyRef, commandId: row.commandId, text: row.text,
    ownerDoName: row.ownerDoName, revision: row.revision, bindingDigest: row.bindingDigest, ...(row.subject !== undefined ? { subject: row.subject } : {}),
    ...(row.reaction ? { reaction: row.reaction } : {}), ...(row.replyTo ? { replyTo: row.replyTo } : {}) });
};

/**
 * Tapbacks for the running iMessage turn, on the owner's message it answers. Ready asks that turn's bridge each time; a
 * frozen tapback goes to the bridge with the turn's other messages at the next drain, the one retry owner.
 */
export const iMessageTapbacks = (host: OwnerHost, running: () => IMessageInboxRecord | null): TapbackPort => ({
  ready: async () => {
    const record = running(), ns = bridges(host);
    return !!record?.messageRef && !!ns && await ns.get(ns.idFromName(record.bridgeDoName)).tapbacksReady();
  },
  freeze: (reaction: IMessageStandardReaction, scope: RunEffectScope) => {
    const record = running();
    if (!record || record.id !== scope.runId || record.attempt !== scope.attempt) throw new ClosedRunError();
    try { scope.commit(() => new IMessageFinalOutbox(host.storage).freezeReaction(record, reaction)); return 'queued'; }
    catch (error) { if (error instanceof Error && error.message === 'imessage_reply_conflict') return 'conflict'; throw error; }
  },
});

// The bridge's one slot frees within a host pull and a send, so a drain polls it for about 4 s before leaving the reply to
// its retry. A retry runs in the owner's serial queue, where it would wait behind the next turn. The polls are counted
// rather than timed, so the wait ends even when the clock does not move.
const BUSY_POLL_MS = 500, BUSY_POLLS = 8;

/** Hands frozen replies to their bridge mailbox; the bridge rechecks authority before publication. */
export const drainIMessageOutbox = async (host: OwnerHost, maxAgeMs: number): Promise<void> => {
  const outbox = new IMessageFinalOutbox(host.storage);
  // A drain runs only between turns, so a progress note still frozen here lost its turn and is never handed over again.
  outbox.dropProgress('progress_stale');
  // A bridge has one slot, so once a reply is still waiting after its polls the replies behind it on that bridge keep their
  // order and wait for the same retry, and a drain holds the owner's queue for one wait at most.
  const waiting = new Set<string>(), wait = host.wait ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (const row of outbox.due()) {
    if (waiting.has(row.bridgeDoName)) { outbox.retryLater(row.replyRef, maxAgeMs, IMESSAGE_BUSY_RETRY_MS); continue; }
    let outcome;
    try {
      outcome = await handOff(host, row);
      for (let polls = 0; outcome.kind === 'busy' && polls < BUSY_POLLS; polls++) {
        await wait(BUSY_POLL_MS);
        // An earlier reply that became due on this bridge while this one waited (a refused thread's plain resend) goes first.
        if (outbox.due().find((due) => due.bridgeDoName === row.bridgeDoName)?.replyRef !== row.replyRef) break;
        outcome = await handOff(host, row);
      }
    } catch { outbox.retryLater(row.replyRef, maxAgeMs); continue; }
    if (outcome.kind === 'queued') outbox.markQueued(row.replyRef);
    else if (outcome.kind === 'terminal') outbox.settle(row.replyRef, row.commandId, outcome.result);
    else {
      if (outcome.kind === 'busy') waiting.add(row.bridgeDoName);
      outbox.retryLater(row.replyRef, maxAgeMs, outcome.kind === 'busy' ? IMESSAGE_BUSY_RETRY_MS : undefined);
    }
  }
};

/**
 * A /stop's answer handed to its bridge now, outside the owner's queue, where the turn it stopped may still be unwinding. It
 * keeps its place: an earlier message still waiting for that bridge, a busy bridge or a failed handoff leaves it frozen for
 * the drain, which sends it in order.
 */
export const handOffIMessageStopAnswer = async (host: OwnerHost, replyRef: string): Promise<void> => {
  const outbox = new IMessageFinalOutbox(host.storage), row = outbox.get(replyRef);
  if (!row || row.state !== 'frozen' || outbox.waitingAhead(replyRef)) return;
  let outcome;
  try { outcome = await handOff(host, row); } catch { return; }
  if (outcome.kind === 'queued') outbox.markQueued(replyRef);
  else if (outcome.kind === 'terminal') outbox.settle(replyRef, row.commandId, outcome.result);
};

/**
 * One attempt to hand a running turn's progress note to the bridge, from inside that turn. Anything but queued settles it on
 * the spot: a note is never retried, so it wakes nothing and cannot land after the reply. A call that threw may still have
 * reached the bridge, so that note settles may_have_completed; a bridge that answered without taking it proves not_started.
 * A note never goes ahead of an earlier message still waiting for the same bridge, such as the last turn's reply on its
 * retry; the bridge cannot see that one yet.
 */
export const handOffIMessageProgress = async (host: OwnerHost, replyRef: string): Promise<boolean> => {
  const outbox = new IMessageFinalOutbox(host.storage), row = outbox.get(replyRef), turn = replyRef.split(':')[1];
  if (!row || row.state !== 'frozen') return false;
  if (outbox.messageWaiting(row.bridgeDoName)) { outbox.dropProgress('progress_yields', turn, true); return false; }
  let outcome;
  try { outcome = await handOff(host, row); } catch { outbox.dropProgress('progress_handoff_uncertain', turn); return false; }
  if (outcome.kind === 'queued') { outbox.markQueued(replyRef); return true; }
  if (outcome.kind === 'terminal') outbox.settle(replyRef, row.commandId, outcome.result);
  else outbox.dropProgress('progress_unsent', turn, true);
  return false;
};
