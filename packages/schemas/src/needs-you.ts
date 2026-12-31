import { z } from "zod";

import { shortcodeEntities } from "./generated/entity-roster.gen";
import { anyShortcodeSchema } from "./identifiers";

export const shortcodeEntitySchema = z.enum(shortcodeEntities);

export const needsYouKindSchema = z.enum([
  "unmapped_account",
  "duplicate_or_conflict",
  "ambiguous_purchaser",
  "triage_decision",
  "world_anomaly",
  "vendor_sender",
]);

/**
 * The two Needs you bands. An `alert` is a real-world anomaly the member
 * should see (it drives every badge count); a `missing_fact` names one fact
 * automation could not find, stays quiet, and is answered when convenient.
 */
export const needsYouUrgencySchema = z.enum(["alert", "missing_fact"]);
export type NeedsYouUrgency = z.infer<typeof needsYouUrgencySchema>;

/**
 * The entity-roster domains a Needs you read or bulk answer can be narrowed
 * to. A question belongs to the domain of its primary record.
 */
export const needsYouDomainSchema = z.enum(["finance"]);
export type NeedsYouDomain = z.infer<typeof needsYouDomainSchema>;

export const needsYouActionKindSchema = z.enum([
  "map_account",
  "merge_same",
  "keep_distinct",
  "set_purchaser",
  "classify_kind",
  "acknowledge_alert",
  "upload_evidence",
  "repair_choice",
  "confirm_vendor_sender",
  "dismiss",
]);

/**
 * One entity pill shown on a Needs you question card.
 */
const needsYouEntityRefSchema = z
  .strictObject({
    entity: shortcodeEntitySchema,
    id: anyShortcodeSchema(shortcodeEntities),
    label: z.string().nullable().optional(),
    qualifier: z.string().nullable().optional(),
    fact: z.string().nullable().optional(),
  })
  .meta({ id: "NeedsYouEntityRef" });
export type NeedsYouEntityRef = z.infer<typeof needsYouEntityRefSchema>;

/** One clickable answer button on a Needs you question card. */
const needsYouActionWireSchema = z.strictObject({
  /** Stable unique React and API key per candidate action. */
  id: z.string().min(1),
  kind: needsYouActionKindSchema,
  label: z.string().min(1),
  standing: z.boolean().default(false),
  /** Optional record the choice refers to (for example, an existing Product on a repair choice). */
  ref: needsYouEntityRefSchema.optional(),
});
export type NeedsYouActionWire = z.infer<typeof needsYouActionWireSchema>;

/**
 * An AI recommendation stored in `NeedsYouQuestion.metadata.aiSuggestion`.
 * `actionId` names one of the card's offered actions.
 */
export const needsYouAiSuggestionSchema = z.strictObject({
  actionId: z.string().min(1),
  confidence: z.number().min(0).max(1),
  rationale: z.string().min(1),
});
export type NeedsYouAiSuggestion = z.infer<typeof needsYouAiSuggestionSchema>;

/**
 * The one fact automation could not find, stored in
 * `NeedsYouQuestion.metadata.missingFact`: what it searched, who can supply
 * it, how many records it unblocks, and the money at stake.
 */
export const needsYouMissingFactSchema = z.strictObject({
  fact: z.string().min(1),
  searchesTried: z.array(z.string().min(1)),
  supplier: z.enum(["member", "connector", "document"]),
  unblocksCount: z.number().int().positive(),
  materialityMinor: z.number().int().nonnegative(),
  /** A bulk evidence drop (an export or statement) that clears many rows. */
  suggestedDrop: z.string().min(1).nullable().optional(),
});
export type NeedsYouMissingFact = z.infer<typeof needsYouMissingFactSchema>;

/** A real-world anomaly, stored in `NeedsYouQuestion.metadata.anomaly`. */
export const needsYouAnomalySchema = z.strictObject({
  code: z.enum([
    "unrecognized_new_merchant",
    "cardinality_invariant_violation",
    "merchant_double_bill",
    "recurring_price_jump",
    "large_assumed_charge",
  ]),
  summary: z.string().min(1),
  amountMinor: z.number().int().nullable().optional(),
});
export type NeedsYouAnomaly = z.infer<typeof needsYouAnomalySchema>;

export const NEEDS_YOU_ANOMALY_LABELS: Record<NeedsYouAnomaly["code"], string> =
  {
    unrecognized_new_merchant: "New merchant",
    cardinality_invariant_violation: "Count mismatch",
    merchant_double_bill: "Double bill",
    recurring_price_jump: "Price jump",
    large_assumed_charge: "Large unexplained charge",
  };

export const NEEDS_YOU_SUPPLIER_LABELS: Record<
  NeedsYouMissingFact["supplier"],
  string
> = {
  member: "you",
  connector: "a connected account",
  document: "a document",
};

const questionBase = {
  id: z.uuid(),
  clusterKey: z.string().min(1),
  clusterCount: z.number().int().positive(),
  prompt: z.string().min(1),
  /** Plain-words explanation of why Cubby is asking (when not already in `missingFact` or `anomaly`). */
  reason: z.string().min(1).optional(),
  createdAt: z.iso.datetime(),
  primaryRef: needsYouEntityRefSchema,
  aiSuggestion: needsYouAiSuggestionSchema.optional(),
  urgency: needsYouUrgencySchema.default("missing_fact"),
  missingFact: needsYouMissingFactSchema.optional(),
  anomaly: needsYouAnomalySchema.optional(),
  /** True when offered actions are unranked choices (no default emphasis or [A] hotkey). */
  unrankedActions: z.boolean().optional(),
};

/**
 * Wire representation of one open NeedsYouQuestion (ADR 0036).
 * A `duplicate_or_conflict` card is one per primary record: a single compared
 * record arrives as `secondaryRef`; several arrive as `candidateRefs` with a
 * null `secondaryRef`. A `triage_decision` card asks how to classify one
 * record and usually carries an `aiSuggestion`. A `world_anomaly` card is an
 * `alert` describing something odd in the world (`anomaly`). Every card
 * carries its `urgency` band; a `missing_fact` card names the fact it needs.
 */
export const needsYouQuestionWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...questionBase,
    kind: z.literal("unmapped_account"),
    secondaryRef: z.null(),
    actions: z.array(needsYouActionWireSchema).min(1),
  }),
  z.strictObject({
    ...questionBase,
    kind: z.literal("duplicate_or_conflict"),
    secondaryRef: needsYouEntityRefSchema.nullable(),
    candidateRefs: z.array(needsYouEntityRefSchema).optional(),
    // A comparison can offer only Keep distinct when a merge is blocked.
    actions: z.array(needsYouActionWireSchema).min(1),
  }),
  z.strictObject({
    ...questionBase,
    kind: z.literal("ambiguous_purchaser"),
    secondaryRef: z.null(),
    actions: z.array(needsYouActionWireSchema).min(1),
  }),
  z.strictObject({
    ...questionBase,
    kind: z.literal("triage_decision"),
    secondaryRef: z.null(),
    actions: z.array(needsYouActionWireSchema).min(1),
  }),
  z.strictObject({
    ...questionBase,
    kind: z.literal("world_anomaly"),
    secondaryRef: z.null(),
    actions: z.array(needsYouActionWireSchema).min(1),
  }),
  z.strictObject({
    ...questionBase,
    kind: z.literal("vendor_sender"),
    secondaryRef: needsYouEntityRefSchema,
    senderAddress: z.string().min(1),
    actions: z.array(needsYouActionWireSchema).min(1),
  }),
]);
export type NeedsYouQuestionWire = z.infer<typeof needsYouQuestionWireSchema>;

/**
 * Whether one answer may apply across selected questions. A merge, a repair
 * choice, and a sender-to-vendor confirmation name their own records, so they
 * always stay per card, and a duplicate or conflict takes only an answer that
 * means the same on every card.
 */
export function isNeedsYouBulkAnswer(
  question: NeedsYouQuestionWire["kind"],
  action: NeedsYouActionWire["kind"],
): boolean {
  if (question === "vendor_sender") return false;
  if (question === "duplicate_or_conflict")
    return action === "keep_distinct" || action === "dismiss";
  return (
    action !== "merge_same" &&
    action !== "repair_choice" &&
    action !== "confirm_vendor_sender"
  );
}

const needsYouSummaryGroupSchema = z.strictObject({
  clusterKey: z.string().min(1),
  kind: needsYouKindSchema,
  urgency: needsYouUrgencySchema.default("missing_fact"),
  count: z.number().int().positive(),
  sample: needsYouQuestionWireSchema,
});
export type NeedsYouSummaryGroup = z.infer<typeof needsYouSummaryGroupSchema>;

export const needsYouListResponseSchema = z.strictObject({
  totalCount: z.number().int().nonnegative(),
  alertCount: z.number().int().nonnegative(),
  missingFactCount: z.number().int().nonnegative(),
  clusterCount: z.number().int().nonnegative(),
  items: z.array(needsYouQuestionWireSchema),
  groups: z.array(needsYouSummaryGroupSchema),
});
export type NeedsYouListResponse = z.infer<typeof needsYouListResponseSchema>;
