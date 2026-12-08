// Private orchestration implementation; the public ContextComposer seam is re-exported by index.ts.
import {
  TOOL_PERMISSIONS,
  runtimeContextCheckpointSchema,
  trustedInvocationEnvelopeSchema,
} from '@waldo/contracts';
import type {
  ContextComposer,
  ContextComposerDependencies,
  ContextComposerUnexpectedErrorObserver,
  ContextCompositionEvidence,
  ContextCompositionPhase,
} from './types';
import { CONTEXT_LAYERS } from './types';
import { assembleReasonsPrompt, renderHealth, renderProviderPrompt } from './prompt';
import { snapshotData, validateRuntimeInputs } from './admission';
import {
  loadLocalOwnerBinding,
  loadRuntimeContextMaterials,
  loadStagedInputs,
  prepareHealth,
} from './materials';
import {
  FrozenSnapshotReplayGuard,
  ProvenanceCollector,
  type FrozenSnapshotReplayLease,
} from './provenance';
import { FailClosed } from './faults';

export {
  ContextSourceRejectedError,
  ContextSourceUnavailableError,
} from './faults';


export function createContextComposer(deps: ContextComposerDependencies): ContextComposer {
  const replayGuard = new FrozenSnapshotReplayGuard();
  return Object.freeze({
    compose: async (trustedInvocation, runtimeOwnedInputs) => {
      let replayLease: FrozenSnapshotReplayLease | undefined;
      let phase: ContextCompositionPhase = 'admission';
      let phaseStarted = Date.now();
      const enter = (next: ContextCompositionPhase) => { const at = Date.now(); try { deps.phase_observer?.(next, at - phaseStarted); } catch { /* observation never changes composition */ } phaseStarted = at; phase = next; };
      try {
        let invocationValue: unknown;
        try {
          invocationValue = snapshotData(trustedInvocation);
        } catch {
          throw new FailClosed('invalid_trusted_invocation');
        }
        const invocation = trustedInvocationEnvelopeSchema.safeParse(invocationValue);
        if (!invocation.success) throw new FailClosed('invalid_trusted_invocation');
        const inputs = validateRuntimeInputs(runtimeOwnedInputs, invocation.data);
        replayLease = replayGuard.begin(invocation.data, inputs);
        const provenance = new ProvenanceCollector(invocation.data, inputs);

        enter('staged_inputs');
        const stagedInputs = await loadStagedInputs(deps.staged_inputs, invocation.data, inputs, provenance);
        enter('materials');
        const materials = await loadRuntimeContextMaterials(deps.materials, invocation.data, inputs, provenance);
        enter('owner_binding');
        await loadLocalOwnerBinding(deps.owner_binding, invocation.data, inputs, provenance);
        enter('health');
        const { health, withheld: healthWithheld } = prepareHealth(
          materials.health,
          inputs.canary_tokens,
          provenance,
          materials.snapshot.revision_ref,
          inputs.snapshot_at,
        );
        const healthAbsent = healthWithheld ? 'withheld' as const : materials.health_unreadable === true ? 'unreadable' as const : undefined;

        enter('rendering');
        const assembled = assembleReasonsPrompt(invocation.data, stagedInputs, materials, health, healthAbsent);
        const rendered = await renderProviderPrompt(assembled.prompt, inputs.canary_tokens);
        if (!rendered.ok) throw new FailClosed(rendered.failure);
        const prompt = rendered.prompt;
        enter('provenance');
        const checkpoint = await provenance.checkpoint(rendered.identity);
        const checkedCheckpoint = runtimeContextCheckpointSchema.safeParse(checkpoint);
        if (!checkedCheckpoint.success) throw new FailClosed('provenance_invalid');
        if (
          inputs.replay_context_ref !== null &&
          inputs.replay_context_ref !== checkedCheckpoint.data.context_ref
        ) {
          throw new FailClosed('provenance_invalid');
        }

        const promptDigest = rendered.identity.prompt_digest;
        const evidence: ContextCompositionEvidence = Object.freeze({
          layers: CONTEXT_LAYERS,
          trigger: invocation.data.runtime_binding.trigger,
          variant: invocation.data.runtime_binding.variant,
          tool_acl: Object.freeze([...TOOL_PERMISSIONS[invocation.data.runtime_binding.trigger]]),
          snapshot_ref: inputs.snapshot_ref,
          prompt_digest: promptDigest,
        });

        replayLease.assertStable(promptDigest, checkedCheckpoint.data);

        return Object.freeze({
          ok: true as const,
          prompt,
          instructions: assembled.instructions,
          operations: assembled.operations,
          healthPrompt: renderHealth(health, healthAbsent),
          ...(healthWithheld ? { health_withheld: healthWithheld } : {}),
          checkpoint: checkedCheckpoint.data,
          evidence,
        });
      } catch (error) {
        if (error instanceof FailClosed) {
          return Object.freeze({ ok: false as const, failure: Object.freeze({ code: error.code }) });
        }
        await observeUnexpectedError(deps.unexpected_error_observer, phase, error);
        return Object.freeze({
          ok: false as const,
          failure: Object.freeze({ code: 'assembly_failed' as const }),
        });
      } finally {
        replayLease?.release();
      }
    },
  });
}

async function observeUnexpectedError(
  observer: ContextComposerUnexpectedErrorObserver | undefined,
  phase: ContextCompositionPhase,
  cause: unknown,
): Promise<void> {
  if (observer === undefined) return;
  const event = Object.freeze({
    outcome: 'assembly_failed' as const,
    phase,
    error_kind: cause instanceof Error ? 'error' as const : 'non_error' as const,
  });
  try {
    // The observer is an incident signal, not an error transport. In particular, adapter
    // messages can contain source content or credentials, so the raw thrown value never
    // crosses this public dependency seam.
    await observer.record(event);
  } catch {
    // The observer is diagnostic-only; its own failure must never expose or replace the
    // content-free assembly boundary.
  }
}
