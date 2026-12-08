import type {
  CanaryTokens,
  FormHealthView,
  InvocationInputReference,
  NarrativeContext,
  PartialHealthNarrative,
  PartialHealthView,
  RecoveryHealthView,
  RuntimeContextCheckpoint,
  RuntimeContextFailureReason,
  RuntimeContextSource,
  SourceTaint,
  ToolName,
  TrustedInvocationEnvelope,
  TriggerType,
} from '@waldo/contracts';

export type ContextSourceKind = RuntimeContextSource['source_kind'];
export type ContextSourceScope = RuntimeContextSource['scope'];

export type ContextSource = Readonly<{
  source_key: string;
  source_kind: ContextSourceKind;
  scope: ContextSourceScope;
  source_taint: SourceTaint;
  produced_at: number;
}>;

export type ContextFragment = Readonly<{
  text: string;
  source: ContextSource;
}>;

export type RuntimeOwnedContextInputs = Readonly<{
  snapshot_ref: string;
  snapshot_at: number;
  canary_tokens: CanaryTokens;
  // A previously persisted V2 context ref is a runtime-owned replay witness, never a prompt
  // source. It lets a fresh adapter prove it reconstructed the same context or fail closed.
  replay_context_ref: string | null;
}>;

// Every adapter that can contribute mutable runtime state attests the frozen request snapshot
// it served. The ref is opaque: it is folded into source/context hashes, never persisted raw.
export type ContextSnapshotAttestation = Readonly<{
  snapshot_ref: string;
  snapshot_at: number;
  revision_ref: string;
}>;

export type ResolvedInvocationInput = Readonly<{
  input_ref: InvocationInputReference['input_ref'];
  content_digest: InvocationInputReference['content_digest'];
  principal_ref: string;
  tenant_ref: string;
  text: string;
  source: ContextSource;
}>;

export type StagedInputSnapshot = Readonly<{
  inputs: readonly ResolvedInvocationInput[];
  snapshot: ContextSnapshotAttestation;
  source: ContextSource;
}>;

export type LocalOwnerBinding = Readonly<{
  principal_ref: string;
  tenant_ref: string;
  local_user_ref: string;
  snapshot: ContextSnapshotAttestation;
  source: ContextSource;
}>;

// A Form or Recovery view rides with the zone narrative; a partial view, which carries neither zone, with its own.
// patterns: lines about the owner's body carried with the health they rest on.
export type ZoneHealthMaterial = Readonly<{ view: FormHealthView | RecoveryHealthView; narrative: NarrativeContext; source: ContextSource; patterns?: readonly string[] }>;
export type PartialHealthMaterial = Readonly<{ view: PartialHealthView; narrative: PartialHealthNarrative; source: ContextSource; patterns?: readonly string[] }>;
export type ContextHealthMaterial = ZoneHealthMaterial | PartialHealthMaterial;
// What a health source answers: the material, none (no row, or health not shared), or a read that failed. A failed read is
// never none, so the model is not led to tell an owner who shares health that they share nothing.
export type HealthRead = ContextHealthMaterial | null | 'unreadable';

export type RuntimeContextMaterials = Readonly<{
  principal_ref: string;
  tenant_ref: string;
  snapshot: ContextSnapshotAttestation;
  identity: ContextFragment;
  trigger_behaviour: ContextFragment;
  zone_modifier: ContextFragment;
  mode_template: ContextFragment;
  soul_base: ContextFragment;
  safety_rules: ContextFragment;
  health: ContextHealthMaterial | null;
  // The health read failed: health is null and the prompt says the read failed, not that nothing is shared.
  health_unreadable?: true;
  workspace: readonly ContextFragment[];
  // Recent tool outputs, staged as tool_result sources. Each fragment carries its own taint.
  tool_outputs: readonly ContextFragment[];
  // Count of tool_outputs fragments omitted by the fragment budget (0 = nothing omitted).
  // Loaders always set 0; prepareMaterials computes the actual count during preparation.
  tool_outputs_omitted: number;
}>;

export type StagedInputResolver = Readonly<{
  resolve(request: Readonly<{
    input_refs: readonly InvocationInputReference[];
    principal_ref: string;
    tenant_ref: string;
    snapshot_ref: string;
    snapshot_at: number;
  }>): Promise<StagedInputSnapshot>;
}>;

export type RuntimeContextMaterialsSource = Readonly<{
  load(request: Readonly<{
    principal_ref: string;
    tenant_ref: string;
    snapshot_ref: string;
    snapshot_at: number;
  }>): Promise<RuntimeContextMaterials>;
}>;

export type LocalOwnerBindingResolver = Readonly<{
  bind(request: Readonly<{
    principal_ref: string;
    tenant_ref: string;
    snapshot_ref: string;
    snapshot_at: number;
  }>): Promise<LocalOwnerBinding>;
}>;

export type ContextCompositionPhase =
  | 'admission'
  | 'staged_inputs'
  | 'materials'
  | 'owner_binding'
  | 'health'
  | 'rendering'
  | 'provenance';

export type ContextComposerUnexpectedErrorObserver = Readonly<{
  record(
    event: Readonly<{
      outcome: 'assembly_failed';
      phase: ContextCompositionPhase;
      error_kind: 'error' | 'non_error';
    }>,
  ): void | Promise<void>;
}>;

export type ContextComposerDependencies = Readonly<{
  staged_inputs: StagedInputResolver;
  materials: RuntimeContextMaterialsSource;
  owner_binding: LocalOwnerBindingResolver;
  unexpected_error_observer?: ContextComposerUnexpectedErrorObserver;
  // Receives each phase name with the milliseconds the previous phase took. Content-free.
  phase_observer?: (phase: string, previousMs: number) => void;
}>;

export type ContextCompositionEvidence = Readonly<{
  layers: readonly ContextLayer[];
  trigger: TriggerType;
  variant: TrustedInvocationEnvelope['runtime_binding']['variant'];
  tool_acl: readonly ToolName[];
  snapshot_ref: string;
  prompt_digest: string;
}>;

export const CONTEXT_LAYERS = Object.freeze([
  'requirements',
  'identity',
  'approach',
  'tools',
  'operations',
  'voice',
  'safety',
] as const);
export type ContextLayer = (typeof CONTEXT_LAYERS)[number];

// The content-free failure vocabulary is contract-owned so ContextComposer and RunLoopDO cannot
// drift into two representations of the same replay-safe fact.
export type ContextCompositionFailureCode = RuntimeContextFailureReason;

export type ContextCompositionResult =
  | Readonly<{
      ok: true;
      prompt: string;
      // The same verified layers as prompt, split for a caller that keeps a byte-stable system prompt and sends the
      // invocation's inputs as the message itself: the layers that hold for every turn of an owner and trigger, and the
      // operations material (health, workspace, tool results).
      instructions: string;
      operations: string;
      // The admitted health rendering inside prompt, for callers that build their own system prompt.
      healthPrompt?: string;
      // The owner's health view was left out of this run for its size; the prompt says so in words. The caller logs it.
      health_withheld?: 'oversize';
      checkpoint: RuntimeContextCheckpoint;
      evidence: ContextCompositionEvidence;
    }>
  | Readonly<{
      ok: false;
      failure: Readonly<{ code: ContextCompositionFailureCode }>;
    }>;

export type ContextComposer = Readonly<{
  compose(
    trustedInvocation: TrustedInvocationEnvelope,
    runtimeOwnedInputs: RuntimeOwnedContextInputs,
  ): Promise<ContextCompositionResult>;
}>;
