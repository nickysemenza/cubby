/**
 * The keys and channel vocabulary field provenance is stored under (ADR
 * 0036). `Decision`s and `Answer`s address a record as `<entity>:<uuid>`,
 * and an AI fill-in's audit row names the `fields` subject, its rule version
 * and the Answer it applied, so Why this value reads it back.
 */
export {
  decisionActorKind,
  decisionChannel,
  decisionKind,
  recordScopeKey,
  type AuditProvenance as FieldAuditProvenance,
  type DecisionChannel,
  type DecisionKind,
} from "@cubby/schemas/field-provenance";

/** The subject kind a field fill-in's audit provenance names. */
export const FIELDS_SCOPE = "fields";
