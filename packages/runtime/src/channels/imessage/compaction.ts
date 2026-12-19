import { compactionJob, type CompactionRuntime } from '../compaction-job';
import type { IMessageInboxRecord } from './owner-inbox';
import { iMessageOwnerContext, type OwnerHost } from './owner-runtime';

// The fields of the last settled turn a chain's compaction is admitted through: its binding and chain, never its text.
export type IMessageCompaction = Pick<IMessageInboxRecord, 'id' | 'dedupKey' | 'conversationRef' | 'binding' | 'bindingDigest' | 'revision' | 'environment' | 'bridgeDoName' | 'ownerDoName' | 'occurredAt' | 'admittedAt'>;
export const iMessageCompaction = (record: IMessageInboxRecord): IMessageCompaction =>
  ({ id: record.id, dedupKey: record.dedupKey, conversationRef: record.conversationRef, binding: record.binding, bindingDigest: record.bindingDigest, revision: record.revision, environment: record.environment, bridgeDoName: record.bridgeDoName, ownerDoName: record.ownerDoName, occurredAt: record.occurredAt, admittedAt: record.admittedAt });

// An iMessage chain compacts as the app's does, the owner admitted again through the binding the last turn ran under, so a
// binding revoked since writes nothing. onOwnerChain: the turns ran on the owner's own chain, which this compacts.
export const compactIMessageChain = (host: OwnerHost, runtime: CompactionRuntime, chain: IMessageCompaction, abort: AbortController, alarmEnd?: number, onOwnerChain = false) =>
  compactionJob({ runtime, trace: `compaction:${chain.id}`, abort, ...(alarmEnd === undefined ? {} : { alarmEnd }), commit: work => host.storage.transactionSync(work),
    contextOf: scope => iMessageOwnerContext(host, { ...chain, text: 'Compact this conversation.' } as IMessageInboxRecord, scope, {}, onOwnerChain) });
