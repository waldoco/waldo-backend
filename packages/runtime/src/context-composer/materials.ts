import {
  derivedHealthDestinationViewSchema,
  MODEL_CONTEXT_MAX_CHARS,
  narrativeContextSchema,
  OWNER_TEXT_INBOUND_MAX_CHARS,
  partialHealthNarrativeSchema,
  type CanaryTokens,
  type DerivedHealthDestinationView,
  type NarrativeContext,
  type PartialHealthNarrative,
  type RuntimeContextSourceKind,
  type SanitiseFailureReason,
  type TrustedInvocationEnvelope,
} from '@waldo/contracts';
import { prepareWithScribe } from '../scribe/prepare';
import {
  attestSnapshot,
  loadExpectedSource,
  recordWithKeys,
  snapshotAdapterPayload,
  snapshotArray,
  snapshotContextSource,
  snapshotHealthMaterial,
  snapshotResolvedInput,
} from './admission';
import { compareCodeUnits, sha256Prefixed, stableJson } from './canonical';
import { FailClosed } from './faults';
import { isBoundedNarrative } from './prompt';
import { ProvenanceCollector } from './provenance';
import { preparePromptSourceText } from './source-sanitisation';
import type {
  ContextFragment,
  ContextHealthMaterial,
  ContextSource,
  LocalOwnerBinding,
  LocalOwnerBindingResolver,
  RuntimeContextMaterials,
  RuntimeContextMaterialsSource,
  RuntimeOwnedContextInputs,
  StagedInputResolver,
} from './types';

// The owner's text is the same size at ingress, admission and here; the prompt-level bound (MODEL_CONTEXT_MAX_CHARS) is the one
// that limits the sum of every input and fragment.
const MAX_INPUT_CHARS = OWNER_TEXT_INBOUND_MAX_CHARS;
// One source (a document, a mail thread, a tool result) may take a quarter of the model context. A longer one is clipped with a note.
const MAX_CONTEXT_FRAGMENT_CHARS = MODEL_CONTEXT_MAX_CHARS / 4;
const MAX_WORKSPACE_FRAGMENTS = 4;
const MAX_TOOL_OUTPUT_FRAGMENTS = 6;

export async function loadStagedInputs(
  resolver: StagedInputResolver,
  invocation: TrustedInvocationEnvelope,
  inputs: RuntimeOwnedContextInputs,
  provenance: ProvenanceCollector,
): Promise<readonly string[]> {
  const response = await loadExpectedSource(
    () => resolver.resolve({
      input_refs: invocation.input_refs,
      principal_ref: invocation.verified_authority.principal_ref,
      tenant_ref: invocation.verified_authority.tenant_ref,
      snapshot_ref: inputs.snapshot_ref,
      snapshot_at: inputs.snapshot_at,
    }),
    'input_integrity',
  );
  const raw = snapshotAdapterPayload(response, 'input_integrity');
  const resolved = recordWithKeys(raw, ['inputs', 'snapshot', 'source'], 'input_integrity');
  const snapshot = attestSnapshot(resolved.snapshot, inputs, provenance, 'staged_inputs', 'input_integrity');
  const snapshotSource = snapshotContextSource(resolved.source, 'input_integrity');
  provenance.add(
    snapshotSource,
    { source_kind: 'runtime_metadata', scope: 'invocation', source_taint: null },
    stableJson(invocation.input_refs),
    snapshot.revision_ref,
  );
  const resolvedSnapshot = snapshotArray(resolved.inputs);
  if (resolvedSnapshot === null || resolvedSnapshot.length !== invocation.input_refs.length) {
    throw new FailClosed('input_integrity');
  }

  const texts: string[] = [];
  for (let index = 0; index < invocation.input_refs.length; index += 1) {
    const expected = invocation.input_refs[index];
    const actual = snapshotResolvedInput(resolvedSnapshot[index]);
    if (
      expected === undefined ||
      actual === undefined ||
      actual.input_ref !== expected.input_ref ||
      actual.content_digest !== expected.content_digest ||
      actual.principal_ref !== invocation.verified_authority.principal_ref ||
      actual.tenant_ref !== invocation.verified_authority.tenant_ref ||
      typeof actual.text !== 'string' ||
      actual.text.length === 0 ||
      actual.text.length > MAX_INPUT_CHARS
    ) {
      throw new FailClosed('input_integrity');
    }
    if ((await sha256Prefixed(actual.text)) !== expected.content_digest) {
      throw new FailClosed('input_integrity');
    }
    provenance.add(
      actual.source,
      { source_kind: 'invocation_input', scope: 'invocation', source_taint: null },
      stableJson({ input_ref: actual.input_ref, content_digest: actual.content_digest }),
      snapshot.revision_ref,
    );
    texts.push(preparePromptSourceText(actual.text, actual.source.source_taint, inputs.canary_tokens, 'staged_input'));
  }
  return Object.freeze(texts);
}

export async function loadRuntimeContextMaterials(
  source: RuntimeContextMaterialsSource,
  invocation: TrustedInvocationEnvelope,
  inputs: RuntimeOwnedContextInputs,
  provenance: ProvenanceCollector,
): Promise<RuntimeContextMaterials> {
  const response = await loadExpectedSource(
    () => source.load({
      principal_ref: invocation.verified_authority.principal_ref,
      tenant_ref: invocation.verified_authority.tenant_ref,
      snapshot_ref: inputs.snapshot_ref,
      snapshot_at: inputs.snapshot_at,
    }),
    'materials_unavailable',
  );
  const raw = snapshotAdapterPayload(response, 'materials_unavailable');
  const materials = recordWithKeys(raw, [
    'principal_ref',
    'tenant_ref',
    'snapshot',
    'identity',
    'trigger_behaviour',
    'zone_modifier',
    'mode_template',
    'soul_base',
    'safety_rules',
    'health',
    'workspace',
    'tool_outputs',
    // Admitted so loaders satisfy the type; the adapter-supplied value is never trusted -
    // prepareMaterials recomputes the omission count from the actual array below.
    'tool_outputs_omitted',
    // Present only when the health read failed.
    ...(typeof raw === 'object' && raw !== null && 'health_unreadable' in raw ? ['health_unreadable'] : []),
  ], 'materials_unavailable');
  if (
    materials.principal_ref !== invocation.verified_authority.principal_ref ||
    materials.tenant_ref !== invocation.verified_authority.tenant_ref
  ) {
    throw new FailClosed('identity_mismatch');
  }
  const snapshot = attestSnapshot(materials.snapshot, inputs, provenance, 'materials', 'materials_unavailable');

  const identity = prepareMandatoryFragment(materials.identity, inputs, provenance, snapshot.revision_ref, {
    source_kind: 'runtime_metadata',
    scope: 'principal',
    source_taint: null,
  });
  const trigger_behaviour = prepareMandatoryFragment(
    materials.trigger_behaviour,
    inputs,
    provenance,
    snapshot.revision_ref,
    {
      source_kind: 'runtime_metadata',
      scope: 'system',
      source_taint: null,
    },
  );
  const zone_modifier = prepareMandatoryFragment(materials.zone_modifier, inputs, provenance, snapshot.revision_ref, {
    source_kind: 'runtime_metadata',
    scope: 'system',
    source_taint: null,
  });
  const mode_template = prepareMandatoryFragment(materials.mode_template, inputs, provenance, snapshot.revision_ref, {
    source_kind: 'runtime_metadata',
    scope: 'system',
    source_taint: null,
  });
  const soul_base = prepareMandatoryFragment(materials.soul_base, inputs, provenance, snapshot.revision_ref, {
    source_kind: 'runtime_metadata',
    scope: 'system',
    source_taint: null,
  });
  const safety_rules = prepareMandatoryFragment(materials.safety_rules, inputs, provenance, snapshot.revision_ref, {
    source_kind: 'runtime_metadata',
    source_taint: null,
    scope: 'system',
  });

  const workspaceValues = snapshotArray(materials.workspace);
  if (workspaceValues === null || workspaceValues.length > MAX_WORKSPACE_FRAGMENTS) {
    throw new FailClosed('materials_unavailable');
  }
  const workspace = workspaceValues.map((fragment) => {
    const prepared = prepareMandatoryFragment(
      fragment,
      inputs,
      provenance,
      snapshot.revision_ref,
      { source_taint: 'external' },
      true,
      true,
    );
    if (
      prepared.source.source_kind !== 'connector_snapshot' &&
      prepared.source.source_kind !== 'workspace_snapshot'
    ) {
      throw new FailClosed('provenance_invalid');
    }
    if (
      prepared.source.scope !== 'invocation' &&
      prepared.source.scope !== 'principal' &&
      prepared.source.scope !== 'tenant'
    ) {
      throw new FailClosed('provenance_invalid');
    }
    return prepared;
  });
  const toolOutputValues = snapshotArray(materials.tool_outputs);
  if (toolOutputValues === null) {
    throw new FailClosed('materials_unavailable');
  }
  // Degrade per item (S1): an over-budget tool_outputs array used to fail the whole compose.
  // Keep the first MAX_TOOL_OUTPUT_FRAGMENTS and expose the omission count so the prompt can
  // state it truthfully instead of the turn failing all-or-nothing.
  const toolOutputsKept = toolOutputValues.slice(0, MAX_TOOL_OUTPUT_FRAGMENTS);
  const toolOutputsOmitted = toolOutputValues.length - toolOutputsKept.length;
  const toolOutputs = toolOutputsKept.map((fragment) => {
    // Tool outputs may be untainted (internal tools) or external (fetched data); the
    // fragment declares its own taint, so only the kind and scope are constrained.
    const prepared = prepareMandatoryFragment(
      fragment,
      inputs,
      provenance,
      snapshot.revision_ref,
      { source_kind: 'tool_result' },
      true,
      true,
    );
    if (prepared.source.scope !== 'invocation' && prepared.source.scope !== 'principal') {
      throw new FailClosed('provenance_invalid');
    }
    return prepared;
  });
  const health = snapshotHealthMaterial(materials.health, 'health_context_invalid');
  return Object.freeze({
    principal_ref: invocation.verified_authority.principal_ref,
    tenant_ref: invocation.verified_authority.tenant_ref,
    snapshot,
    identity,
    trigger_behaviour,
    zone_modifier,
    mode_template,
    soul_base,
    safety_rules,
    health,
    ...(materials.health_unreadable === true ? { health_unreadable: true as const } : {}),
    workspace: Object.freeze([...workspace].sort(compareFragments)),
    tool_outputs: Object.freeze([...toolOutputs].sort(compareFragments)),
    tool_outputs_omitted: toolOutputsOmitted,
  });
}

export async function loadLocalOwnerBinding(
  resolver: LocalOwnerBindingResolver,
  invocation: TrustedInvocationEnvelope,
  inputs: RuntimeOwnedContextInputs,
  provenance: ProvenanceCollector,
): Promise<LocalOwnerBinding> {
  const response = await loadExpectedSource(
    () => resolver.bind({
      principal_ref: invocation.verified_authority.principal_ref,
      tenant_ref: invocation.verified_authority.tenant_ref,
      snapshot_ref: inputs.snapshot_ref,
      snapshot_at: inputs.snapshot_at,
    }),
    'owner_binding_mismatch',
  );
  const raw = snapshotAdapterPayload(response, 'owner_binding_mismatch');
  const binding = recordWithKeys(raw, ['principal_ref', 'tenant_ref', 'local_user_ref', 'snapshot', 'source'], 'owner_binding_mismatch');
  if (
    binding.principal_ref !== invocation.verified_authority.principal_ref ||
    binding.tenant_ref !== invocation.verified_authority.tenant_ref ||
    typeof binding.local_user_ref !== 'string' ||
    binding.local_user_ref.length === 0 ||
    binding.local_user_ref.length > 256
  ) {
    throw new FailClosed('owner_binding_mismatch');
  }
  const snapshot = attestSnapshot(binding.snapshot, inputs, provenance, 'owner_binding', 'owner_binding_mismatch');
  const source = snapshotContextSource(binding.source, 'owner_binding_mismatch');
  provenance.add(source, {
    source_kind: 'runtime_metadata',
    scope: 'principal',
    source_taint: null,
  }, stableJson({ owner_binding: binding.local_user_ref }), snapshot.revision_ref);
  return Object.freeze({
    principal_ref: binding.principal_ref,
    tenant_ref: binding.tenant_ref,
    local_user_ref: binding.local_user_ref,
    snapshot,
    source,
  });
}

// A partial view carries no zone, and its narrative is parsed with the schema that has none, so a zone cannot ride beside it.
function viewMatchesNarrative(
  view: DerivedHealthDestinationView,
  narrative: NarrativeContext | PartialHealthNarrative,
): boolean {
  if ('availability' in view) return !('recovery_descriptor' in narrative);
  if (!('recovery_descriptor' in narrative)) return false;
  return 'form_zone' in view
    ? narrative.zone === view.form_zone
    : narrative.recovery_descriptor === view.recovery_zone;
}

// The health block a run is given, or why it was left out. Only a view refused for its size is left out alone: the run goes on
// without it and the model is told so. Any other refusal (a canary, a payload of another shape) still fails the whole run.
export type PreparedHealth = Readonly<{ health: ContextHealthMaterial | null; withheld?: 'oversize' }>;

// A pattern the sanitiser refuses is left out alone: the owner's health and their other patterns still reach the run.
const preparedPattern = (pattern: string, canaries: CanaryTokens): readonly string[] => {
  try { return [preparePromptSourceText(pattern, null, canaries, 'narrative')]; } catch (failure) {
    if (failure instanceof FailClosed) return [];
    throw failure;
  }
};
export function prepareHealth(
  health: ContextHealthMaterial | null,
  canaries: CanaryTokens,
  provenance: ProvenanceCollector,
  revisionRef: string,
  snapshotAt: number,
): PreparedHealth {
  if (health === null) return { health: null };
  const view = derivedHealthDestinationViewSchema.safeParse(health.view);
  const narrative = (view.success && 'availability' in view.data ? partialHealthNarrativeSchema : narrativeContextSchema).safeParse(health.narrative);
  if (
    !view.success ||
    !narrative.success ||
    !view.data.destination_eligibility.includes('trigger_prompt') ||
    !viewMatchesNarrative(view.data, narrative.data) ||
    !Number.isSafeInteger(Date.parse(narrative.data.compiled_at)) ||
    Date.parse(narrative.data.compiled_at) > snapshotAt ||
    !isBoundedNarrative(narrative.data)
  ) {
    throw new FailClosed('health_context_invalid');
  }
  if (
    health.source.source_kind !== 'derived_health_view' ||
    health.source.source_taint !== null ||
    (health.source.scope !== 'invocation' && health.source.scope !== 'principal')
  ) {
    throw new FailClosed('health_context_invalid');
  }
  const preparedView = prepareWithScribe(
    view.data,
    derivedHealthDestinationViewSchema,
    'system_prompt',
    null,
    canaries,
  );
  if (!preparedView.ok && preparedView.reason === 'oversize') return { health: null, withheld: 'oversize' };
  if (!preparedView.ok) throw new FailClosed(`sanitisation_failed:${preparedView.reason}:health_view`);
  provenance.add(
    health.source,
    { source_kind: 'derived_health_view' },
    stableJson({ view: view.data, narrative: narrative.data, ...(health.patterns?.length ? { patterns: health.patterns } : {}) }),
    revisionRef,
  );
  const preparedNarrative = {
    ...narrative.data,
    // A partial view's summary is empty on a day with no drivers or tags; empty text carries nothing to sanitise.
    day_summary: 'availability' in view.data && narrative.data.day_summary.length === 0 ? '' : preparePromptSourceText(narrative.data.day_summary, null, canaries, 'narrative'),
    active_goals: narrative.data.active_goals.map((item) => preparePromptSourceText(item, null, canaries, 'narrative')),
    upcoming_high_stakes: narrative.data.upcoming_high_stakes.map((item) =>
      preparePromptSourceText(item, null, canaries, 'narrative'),
    ),
  };
  return { health: Object.freeze({
    view: preparedView.value,
    narrative: Object.freeze({
      ...preparedNarrative,
      active_goals: Object.freeze([...preparedNarrative.active_goals]),
      upcoming_high_stakes: Object.freeze([...preparedNarrative.upcoming_high_stakes]),
    }),
    source: health.source,
    ...(health.patterns?.length ? { patterns: Object.freeze(health.patterns.flatMap((pattern) => preparedPattern(pattern, canaries))) } : {}),
  }) as ContextHealthMaterial };
}

function prepareMandatoryFragment(
  fragment: unknown,
  inputs: RuntimeOwnedContextInputs,
  provenance: ProvenanceCollector,
  revisionRef: string,
  expected: Partial<Pick<ContextSource, 'source_kind' | 'scope' | 'source_taint'>> = {},
  allowScribeRewrite = false,
  clipOversize = false,
): ContextFragment {
  const record = recordWithKeys(fragment, ['text', 'source'], 'mandatory_context_missing');
  if (typeof record.text !== 'string' || record.text.trim().length === 0 || (!clipOversize && record.text.length > MAX_CONTEXT_FRAGMENT_CHARS)) {
    throw new FailClosed('mandatory_context_missing');
  }
  const source = snapshotContextSource(record.source, 'provenance_invalid');
  let prepared: string;
  try {
    prepared = preparePromptSourceText(clipOversize ? clipFragmentText(record.text) : record.text, source.source_taint, inputs.canary_tokens, 'material');
  } catch (error) {
    if (error instanceof FailClosed && /^sanitisation_failed:[a-z_]+:material$/.test(error.message)) {
      throw new FailClosed(
        `${error.message}:${source.source_kind}` as `sanitisation_failed:${SanitiseFailureReason}:material:${RuntimeContextSourceKind}`,
      );
    }
    throw error;
  }
  if (!allowScribeRewrite && prepared !== record.text) {
    throw new FailClosed('sanitisation_failed');
  }
  provenance.add(source, expected, stableJson({ text: prepared }), revisionRef);
  return Object.freeze({ text: prepared, source });
}

// A source longer than one fragment may take is cut at the bound with a note, so the model knows it read only part of it.
// The run's own fixed instructions are never clipped: an oversize one is a defect and fails closed.
function clipFragmentText(text: string): string {
  if (text.length <= MAX_CONTEXT_FRAGMENT_CHARS) return text;
  const last = text.charCodeAt(MAX_CONTEXT_FRAGMENT_CHARS - 1);
  const kept = last >= 0xd800 && last <= 0xdbff ? MAX_CONTEXT_FRAGMENT_CHARS - 1 : MAX_CONTEXT_FRAGMENT_CHARS;
  return `${text.slice(0, kept)}\n[Waldo clipped this source: the first ${kept} of ${text.length} characters are shown.]`;
}

function compareFragments(left: ContextFragment, right: ContextFragment): number {
  return compareCodeUnits(fragmentOrderingKey(left), fragmentOrderingKey(right));
}

function fragmentOrderingKey(fragment: ContextFragment): string {
  return stableJson({
    source_key: fragment.source.source_key,
    source_kind: fragment.source.source_kind,
    scope: fragment.source.scope,
    produced_at: fragment.source.produced_at,
    text: fragment.text,
  });
}
