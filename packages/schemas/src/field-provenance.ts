import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";

export const decisionChannel = z.enum([
  "assignment",
  "veto",
  "identity",
  "rejection",
]);
export type DecisionChannel = z.infer<typeof decisionChannel>;

export const decisionKind = z.enum([
  "set",
  "none",
  "release",
  "veto",
  "same",
  "distinct",
  "reject",
]);
export type DecisionKind = z.infer<typeof decisionKind>;

export const decisionActorKind = z.enum(["member", "agent", "system"]);
export type DecisionActorKind = z.infer<typeof decisionActorKind>;

export const answerProducer = z.enum(["model", "embedding", "image", "source"]);
export type AnswerProducer = z.infer<typeof answerProducer>;

const provenanceJson = z.json();
export type ProvenanceJson = z.infer<typeof provenanceJson>;

export const auditProvenance = z.object({
  scope: z.object({ kind: z.string(), key: z.string() }),
  version: z.number().int().nonnegative(),
  inputs: z.array(z.json()),
  rule: z.string().optional(),
});
export type AuditProvenance = z.infer<typeof auditProvenance>;

export const waitCause = z.enum([
  "funding",
  "provider_capacity",
  "configuration",
  "rendition",
  "sweep_turn",
  "rate_limit",
  "device",
  "quiet_hours",
]);

export const recordStage = z.enum([
  "ended",
  "stuck",
  "working",
  "needs_you",
  "waiting",
  "done",
]);
export type RecordStage = z.infer<typeof recordStage>;

const ACTOR_PATTERN = /^(?:you|cubby|agent|time|source:[^\s].{0,79})$/u;
const recordActor = z.string().regex(ACTOR_PATTERN, "Unknown record actor");
export type RecordActor = z.infer<typeof recordActor>;

export const machineryListFields = withNativeMeta(
  z.object({
    attempts: z.number().int().nonnegative(),
    costMicros: z.number().nonnegative(),
    stage: recordStage,
    nextActor: recordActor.nullable(),
    firstGap: z.string().nullable(),
    eta: z.iso.datetime().nullable(),
  }),
  { nativeRecord: true },
);

export const gapCause = z.object({
  reconciler: z.string(),
  gapKind: z.enum(["evidence", "answer", "decision", "time", "unsupported"]),
  workClass: z.enum(["member_hold", "evidence_wait", "agent_work"]),
  holdKind: z
    .enum(["duplicate", "settlement_conflict", "identity_ambiguity"])
    .nullable(),
  since: z.iso.datetime(),
});

/** Canonical `<entity>:<id>` key used by `Answer.recordKey`. */
export const recordScopeKey = (entity: string, id: string) => `${entity}:${id}`;

export const moneySummaryKind = z.enum(["sum", "avg", "none"]);
export type MoneySummaryKind = z.infer<typeof moneySummaryKind>;

/**
 * Whether a table scoped to one host record may total a field with this
 * provenance. A value derived from the row's own relations (e.g. a Product's
 * lifetime expense total or a Vendor's spend) counts records outside that host,
 * so summing it there overstates the host. Shared by web tables and the Swift
 * manifest generator.
 */
export function isAdditiveForRecord(
  provenance:
    | {
        readonly kind: string;
        readonly sources: readonly { readonly relation: string | null }[];
      }
    | null
    | undefined,
): boolean {
  return !(
    provenance?.kind === "derived" &&
    provenance.sources.some((source) => source.relation !== null)
  );
}

/**
 * How tables and relation headings summarize a money field across rows:
 * explicit `display.summary` wins; otherwise relation-derived fields are `"none"`
 * and own/scalar fields default to `"sum"`. Shared by web tables and the Swift
 * manifest generator.
 */
export function moneySummaryForField(
  provenance:
    | {
        readonly kind: string;
        readonly sources: readonly { readonly relation: string | null }[];
      }
    | null
    | undefined,
  declared?: MoneySummaryKind | null,
): MoneySummaryKind {
  if (declared != null) return declared;
  return isAdditiveForRecord(provenance) ? "sum" : "none";
}
