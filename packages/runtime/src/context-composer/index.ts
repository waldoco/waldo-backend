// The sole public ContextComposer seam. Repository, SQL, rendering, provenance, and replay
// mechanics remain private sibling modules behind createContextComposer(...).compose(...).
export { createContextComposer } from './composer';
export { CONTEXT_LAYERS } from './types';
export {
  ContextSourceRejectedError,
  ContextSourceUnavailableError,
} from './faults';
export type {
  ContextComposer,
  ContextComposerDependencies,
  ContextComposerUnexpectedErrorObserver,
  ContextCompositionEvidence,
  ContextCompositionFailureCode,
  ContextCompositionPhase,
  ContextCompositionResult,
  ContextLayer,
  ContextFragment,
  ContextHealthMaterial,
  HealthRead,
  ContextSnapshotAttestation,
  ContextSource,
  ContextSourceKind,
  ContextSourceScope,
  LocalOwnerBinding,
  LocalOwnerBindingResolver,
  ResolvedInvocationInput,
  RuntimeContextMaterials,
  RuntimeContextMaterialsSource,
  RuntimeOwnedContextInputs,
  StagedInputResolver,
  StagedInputSnapshot,
} from './types';
