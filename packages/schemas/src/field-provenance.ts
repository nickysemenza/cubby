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

export const provenanceJson = z.json();
export type ProvenanceJson = z.infer<typeof provenanceJson>;

export const auditProvenance = z.object({
  scope: z.object({ kind: z.string(), key: z.string() }),
  version: z.number().int().nonnegative(),
  inputs: z.array(z.json()),
  rule: z.string().optional(),
});
export type AuditProvenance = z.infer<typeof auditProvenance>;

export const bindingBasis = z.enum(["decision", "baseline", "proven"]);
export type BindingBasis = z.infer<typeof bindingBasis>;

export const waitCause = z.enum([
  "funding",
  "provider_capacity",
  "in_flight",
  "configuration",
  "rendition",
  "sweep_turn",
  "rate_limit",
  "rate_limited",
  "device",
  "quiet_hours",
  "gate_contention",
  "coordinator_slots_full",
]);
export type WaitCause = z.infer<typeof waitCause>;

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
export const recordActor = z
  .string()
  .regex(ACTOR_PATTERN, "Unknown record actor");
export type RecordActor = z.infer<typeof recordActor>;

export const machineryListFields = z.object({
  attempts: z.number().int().nonnegative(),
  costMicros: z.number().nonnegative(),
  stage: recordStage,
  nextActor: recordActor.nullable(),
  firstGap: z.string().nullable(),
  eta: z.iso.datetime().nullable(),
});

export const groupAnswer = z.object({
  groupKey: z.string().regex(/^[a-f0-9]{64}$/u),
  answerTarget: z.enum(["financialAccount", "vendor", "vendorAccount"]),
  choice: z.string().min(1),
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type GroupAnswer = z.infer<typeof groupAnswer>;

export const gapCause = z.object({
  reconciler: z.string(),
  gapKind: z.enum(["evidence", "answer", "decision", "time", "unsupported"]),
  workClass: z.enum(["member_hold", "evidence_wait", "agent_work"]),
  holdKind: z
    .enum(["duplicate", "settlement_conflict", "identity_ambiguity"])
    .nullable(),
  since: z.iso.datetime(),
});

export const FIELDS_SCOPE = "fields";
export const QUALITY_SCOPE = "quality";

/** Canonical `<entity>:<id>` key used by `Answer.recordKey`. */
export const recordScopeKey = (entity: string, id: string) => `${entity}:${id}`;
