import { z } from "zod";

import { shortcodeEntities } from "./generated/entity-roster.gen";
import { anyShortcodeSchema } from "./identifiers";

export const shortcodeEntitySchema = z.enum(shortcodeEntities);
export type ShortcodeEntity = z.infer<typeof shortcodeEntitySchema>;

export const needsYouKindSchema = z.enum([
  "unmapped_account",
  "duplicate_or_conflict",
  "ambiguous_purchaser",
]);
export type NeedsYouKind = z.infer<typeof needsYouKindSchema>;

export const needsYouActionKindSchema = z.enum([
  "map_account",
  "merge_same",
  "keep_distinct",
  "set_purchaser",
  "dismiss",
]);
export type NeedsYouActionKind = z.infer<typeof needsYouActionKindSchema>;

/** One entity pill shown on a Needs you question card. */
export const needsYouEntityRefSchema = z.strictObject({
  entity: shortcodeEntitySchema,
  id: anyShortcodeSchema(shortcodeEntities),
  label: z.string().nullable().optional(),
  qualifier: z.string().nullable().optional(),
  fact: z.string().nullable().optional(),
});
export type NeedsYouEntityRef = z.infer<typeof needsYouEntityRefSchema>;

/** One clickable answer button on a Needs you question card. */
export const needsYouActionWireSchema = z.strictObject({
  /** Stable unique React and API key per candidate action. */
  id: z.string().min(1),
  kind: needsYouActionKindSchema,
  label: z.string().min(1),
  standing: z.boolean().default(false),
});
export type NeedsYouActionWire = z.infer<typeof needsYouActionWireSchema>;

/**
 * Wire representation of one open NeedsYouQuestion (ADR 0036 strict 3-item contract).
 * `duplicate_or_conflict` questions ALWAYS carry both `primaryRef` and `secondaryRef`.
 */
export const needsYouQuestionWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    id: z.uuid(),
    kind: z.literal("unmapped_account"),
    clusterKey: z.string().min(1),
    clusterCount: z.number().int().positive(),
    prompt: z.string().min(1),
    createdAt: z.iso.datetime(),
    primaryRef: needsYouEntityRefSchema,
    secondaryRef: z.null(),
    actions: z.array(needsYouActionWireSchema).min(1),
  }),
  z.strictObject({
    id: z.uuid(),
    kind: z.literal("duplicate_or_conflict"),
    clusterKey: z.string().min(1),
    clusterCount: z.number().int().positive(),
    prompt: z.string().min(1),
    createdAt: z.iso.datetime(),
    primaryRef: needsYouEntityRefSchema,
    secondaryRef: needsYouEntityRefSchema,
    actions: z.array(needsYouActionWireSchema).min(2),
  }),
  z.strictObject({
    id: z.uuid(),
    kind: z.literal("ambiguous_purchaser"),
    clusterKey: z.string().min(1),
    clusterCount: z.number().int().positive(),
    prompt: z.string().min(1),
    createdAt: z.iso.datetime(),
    primaryRef: needsYouEntityRefSchema,
    secondaryRef: z.null(),
    actions: z.array(needsYouActionWireSchema).min(1),
  }),
]);
export type NeedsYouQuestionWire = z.infer<typeof needsYouQuestionWireSchema>;

export const needsYouSummaryGroupSchema = z.strictObject({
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
