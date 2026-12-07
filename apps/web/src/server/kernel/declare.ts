/**
 * The kernel's declarations entry (ADR 0029 section 3). A domain module
 * declares its evidence, reconcilers, asks, passes and indexes here and names
 * keys with the builders below. Nothing in this module's import graph runs
 * the kernel or reaches a domain, so any file may import it statically. The
 * runtime entry is `api.ts`.
 */
export {
  defineAsk,
  defineEvidence,
  defineModule,
  definePass,
  defineReadIndex,
  defineReconciler,
  evidenceRow,
  source,
  writes,
  type AskKind,
  type Binding,
  type Claim,
  type ColumnRef,
  type DecisionInput,
  type Desired,
  type DriftPolicy,
  type MergePort,
  type Outcome,
  type Pass,
  type PassResult,
  type Produced,
  type Pure,
  type ReadIndex,
  type Reconciler,
  type ScopeRef,
} from "./define";
export {
  ASK_OUTCOME_FIELD,
  askSubject,
  decisionKey,
  hashCanonical,
  indexKey,
  ownerKey,
  recordIdentity,
  recordSubject,
  rowKey,
  scopeOwnerKey,
} from "./keys";
export {
  allScopes,
  everyScopeRule,
  isKnownScope,
  knownScopeKeys,
  noScopes,
  recordOwners,
  rowRule,
  unsettledScopes,
  uuidValues,
  valuesAsScopeKeys,
  type DependentRule,
  type Dependents,
} from "./dependents";
export { isDriftGap } from "./held-gap";
export { policyRemoval } from "./ports";
export { effectiveBindings, type Reads, type ScopeReads } from "./reads";
export { bindingWrites, bindingWritesFor } from "./registry";
