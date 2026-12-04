import { z } from "zod";

/**
 * A record's stage, in precedence order: the first that applies wins
 * (ADR 0029 section 10). Stage is never stored on a record; `ScopeState`
 * caches the last computed value for list filters and sorts, and the
 * reconciler's gaps stay the truth.
 */
export const kernelStage = z.enum([
  "ended",
  "stuck",
  "working",
  "needs_you",
  "waiting",
  "done",
]);
export type KernelStage = z.infer<typeof kernelStage>;

/**
 * Who supplies the next input: `you` (a member), `cubby`, `agent`, `time`, or
 * a named source as `source:<name>`. Stored as this text so SQL projections
 * filter and sort on it directly.
 */
const ACTOR_PATTERN = /^(?:you|cubby|agent|time|source:[^\s].{0,79})$/u;
export const kernelActor = z
  .string()
  .regex(ACTOR_PATTERN, "Unknown kernel actor");
export type KernelActor = z.infer<typeof kernelActor>;

export const sourceActor = (name: string): KernelActor =>
  kernelActor.parse(`source:${name}`);

/** What a gap waits for; `unsupported` is a record held by decisions alone. */
export const kernelGapKind = z.enum([
  "evidence",
  "answer",
  "decision",
  "time",
  "unsupported",
]);

export const memberHoldKind = z.enum([
  "duplicate",
  "settlement_conflict",
  "identity_ambiguity",
]);
export type MemberHoldKind = z.infer<typeof memberHoldKind>;

export const gapWorkClass = z.enum([
  "member_hold",
  "evidence_wait",
  "agent_work",
]);
export type GapWorkClass = z.infer<typeof gapWorkClass>;

export const decisionChannel = z.enum([
  "assignment",
  "veto",
  "identity",
  "rejection",
]);
export type DecisionChannel = z.infer<typeof decisionChannel>;

/** Each channel's kinds; `release` names the channel it releases. */
export const DECISION_KINDS = {
  assignment: ["set", "none", "release"],
  veto: ["veto", "release"],
  identity: ["same", "distinct", "release"],
  rejection: ["reject", "release"],
} as const satisfies Record<DecisionChannel, readonly string[]>;
export const decisionKind = z.enum([
  "set",
  "none",
  "release",
  "veto",
  "same",
  "distinct",
  "reject",
]);

/** Who recorded a decision. */
export const decisionActorKind = z.enum(["member", "agent", "system"]);
export type DecisionActorKind = z.infer<typeof decisionActorKind>;
export type DecisionKind = z.infer<typeof decisionKind>;

export const GROUP_ANSWER_FIELD = "groupAnswer";
export const groupAnswer = z.object({
  groupKey: z.string().regex(/^[a-f0-9]{64}$/u),
  answerTarget: z.enum(["financialAccount", "vendor", "vendorAccount"]),
  choice: z.string().min(1),
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
});
export type GroupAnswer = z.infer<typeof groupAnswer>;

/** A member action a gap offers: the decision it records and where. */
const kernelGapAction = z.object({
  channel: decisionChannel,
  kind: decisionKind,
  subject: z.string(),
  field: z.string().nullable(),
  /** The decision's value, for an action that sets one. */
  value: z.json().optional(),
  /** Member-facing label from the reconciler, worded by the server. */
  label: z.string(),
});
export type KernelGapAction = z.infer<typeof kernelGapAction>;

export const researchDuplicateMerge = z.object({
  researchMerge: z.object({
    entity: z.enum(["product", "vendor"]),
    records: z.tuple([z.string(), z.string()]),
  }),
});

/** A gap's stable machine cause: what the producer is waiting on, never member text. */
export const gapCauseCode = z.string().regex(/^[a-z][\w.-]{2,63}$/u);

/**
 * How a held baseline carries a gap across a visit:
 * - `stable`: the stored gap stands while its content is unchanged.
 * - `candidates`: a candidate roster; the fresh gap replaces the stored one
 *   and its input is not compared.
 * - `standing`: replaced on every visit unless an accepted output holds it.
 */
export const gapRoster = z.enum(["stable", "candidates", "standing"]);
export type GapRoster = z.infer<typeof gapRoster>;

/** One missing input a reconciler declared, in its order. */
export const kernelGap = z.object({
  kind: kernelGapKind,
  /** Member-facing name of the missing input, worded by the server. */
  input: z.string(),
  /** Who works the gap, classified by its producer. */
  workClass: gapWorkClass,
  holdKind: memberHoldKind.nullable(),
  cause: gapCauseCode,
  /** The producer's declared revision of `cause` when it emitted the gap. */
  causeRev: z.number().int().positive().optional(),
  roster: gapRoster,
  cohort: z.string().optional(),
  /** Related records whose current authority is required to show this gap. */
  relatedSubjects: z.array(z.string()).optional(),
  actor: kernelActor,
  since: z.iso.datetime().nullable(),
  /** A `time` gap's instant; null otherwise. */
  until: z.iso.datetime().nullable(),
  actions: z.array(kernelGapAction),
  /** The ask an `answer` gap waits on. */
  inputHash: z.string().nullable(),
  /** Live owed-call state; cancellation reads as abandoned. */
  askState: z
    .enum(["queued", "sent", "unknown", "abandoned"])
    .nullable()
    .optional(),
});
export type KernelGap = z.infer<typeof kernelGap>;

/**
 * The stage from a record's state, first match wins. `working` is read from a
 * live claim, never from the cache.
 */
export function resolveStage(state: {
  ended: boolean;
  stuck: boolean;
  working: boolean;
  gaps: readonly Pick<KernelGap, "actor" | "workClass">[];
}): KernelStage {
  if (state.ended) return "ended";
  if (state.stuck) return "stuck";
  if (state.working) return "working";
  const first = state.gaps[0];
  if (!first) return "done";
  return first.workClass === "member_hold" ? "needs_you" : "waiting";
}

export const gapCause = z.object({
  reconciler: z.string(),
  gapKind: kernelGapKind,
  workClass: gapWorkClass,
  holdKind: memberHoldKind.nullable(),
  since: z.iso.datetime(),
});

/** The next actor: the first gap's, or null when nothing is owed. */
export const nextActor = (
  gaps: readonly Pick<KernelGap, "actor">[],
): KernelActor | null => gaps[0]?.actor ?? null;

export const HELD_BASELINE_INPUT = "approval of the change to accepted records";
