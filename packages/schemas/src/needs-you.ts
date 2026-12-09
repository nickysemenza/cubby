import { z } from "zod";

import { shortcodeEntities } from "./generated/entity-roster.gen";
import { anyShortcodeSchema } from "./identifiers";
import { standingRuleDraftSchema } from "./standing-rule";

export const shortcodeEntitySchema = z.enum(shortcodeEntities);

const needsYouKindSchema = z.enum([
  "unmapped_account",
  "duplicate_or_conflict",
  "ambiguous_purchaser",
  "triage_decision",
]);

const needsYouActionKindSchema = z.enum([
  "map_account",
  "merge_same",
  "keep_distinct",
  "set_purchaser",
  "classify_kind",
  "approve_rule",
  "dismiss",
]);

/**
 * One entity pill shown on a Needs you question card.
 * @public Names a generated native model (`NeedsYouEntityRef`).
 */
export const needsYouEntityRefSchema = z.strictObject({
  entity: shortcodeEntitySchema,
  id: anyShortcodeSchema(shortcodeEntities),
  label: z.string().nullable().optional(),
  qualifier: z.string().nullable().optional(),
  fact: z.string().nullable().optional(),
});
export type NeedsYouEntityRef = z.infer<typeof needsYouEntityRefSchema>;

/** One clickable answer button on a Needs you question card. */
const needsYouActionWireSchema = z.strictObject({
  /** Stable unique React and API key per candidate action. */
  id: z.string().min(1),
  kind: needsYouActionKindSchema,
  label: z.string().min(1),
  standing: z.boolean().default(false),
});
export type NeedsYouActionWire = z.infer<typeof needsYouActionWireSchema>;

/**
 * An AI recommendation stored in `NeedsYouQuestion.metadata.aiSuggestion`.
 * `actionId` names one of the card's offered actions; `proposedRule` is the
 * StandingRule a "Save as rule" answer would create.
 */
export const needsYouAiSuggestionSchema = z.strictObject({
  actionId: z.string().min(1),
  confidence: z.number().min(0).max(1),
  rationale: z.string().min(1),
  proposedRule: standingRuleDraftSchema.nullable().optional(),
});
export type NeedsYouAiSuggestion = z.infer<typeof needsYouAiSuggestionSchema>;

const questionBase = {
  id: z.uuid(),
  clusterKey: z.string().min(1),
  clusterCount: z.number().int().positive(),
  prompt: z.string().min(1),
  createdAt: z.iso.datetime(),
  primaryRef: needsYouEntityRefSchema,
  aiSuggestion: needsYouAiSuggestionSchema.optional(),
};

/**
 * Wire representation of one open NeedsYouQuestion (ADR 0036).
 * A `duplicate_or_conflict` card is one per primary record: a single compared
 * record arrives as `secondaryRef`; several arrive as `candidateRefs` with a
 * null `secondaryRef`. A `triage_decision` card asks how to classify one
 * record and usually carries an `aiSuggestion`.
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
    actions: z.array(needsYouActionWireSchema).min(2),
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
]);
export type NeedsYouQuestionWire = z.infer<typeof needsYouQuestionWireSchema>;

const needsYouSummaryGroupSchema = z.strictObject({
  clusterKey: z.string().min(1),
  kind: needsYouKindSchema,
  count: z.number().int().positive(),
  sample: needsYouQuestionWireSchema,
});
export type NeedsYouSummaryGroup = z.infer<typeof needsYouSummaryGroupSchema>;

export const needsYouListResponseSchema = z.strictObject({
  totalCount: z.number().int().nonnegative(),
  clusterCount: z.number().int().nonnegative(),
  items: z.array(needsYouQuestionWireSchema),
  groups: z.array(needsYouSummaryGroupSchema),
});
export type NeedsYouListResponse = z.infer<typeof needsYouListResponseSchema>;
