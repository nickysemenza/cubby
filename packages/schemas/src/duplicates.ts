import { z } from "zod";

import { shortcodeEntities } from "./generated/entity-roster.gen";
import { anyShortcodeSchema } from "./identifiers";
import { shortcodeEntitySchema } from "./needs-you";

/** Shared `NeedsYouQuestion.clusterKey` owned by the Likely duplicates list. */
export const LIKELY_DUPLICATES_CLUSTER_KEY = "likelyDuplicates";

/** Maximum rows accepted in one `duplicates.keepSeparate` or `duplicates.merge` call. */
export const DUPLICATES_BATCH_MAX_ROWS = 100;

/** Stored/wire rank of a candidate in the shared Likely duplicates list. */
export const duplicateListRankSchema = z.enum(["proof", "likely", "possible"]);
export type DuplicateListRank = z.infer<typeof duplicateListRankSchema>;

/** Weight of one structured evidence item. */
export const duplicateEvidenceWeightSchema = z.enum([
  "proof",
  "strong",
  "weak",
  "against",
  "veto",
]);

/** One declared display fact rendered for a member record in `duplicates.list`. */
const duplicateDisplayFactSchema = z.strictObject({
  key: z.string().min(1),
  label: z.string().min(1),
  value: z.string(),
});
export type DuplicateDisplayFact = z.infer<typeof duplicateDisplayFactSchema>;

/** One member record participating in a duplicate pair or multi-donor group. */
const duplicateMemberSchema = z.strictObject({
  entity: shortcodeEntitySchema,
  id: anyShortcodeSchema(shortcodeEntities),
  label: z.string().nullable(),
  role: z.enum(["member", "target", "donor"]),
  facts: z.array(duplicateDisplayFactSchema),
});
export type DuplicateMember = z.infer<typeof duplicateMemberSchema>;

/** One evidence item rendered through the central wording catalog. */
const duplicateRenderedEvidenceSchema = z.strictObject({
  code: z.string().min(1),
  weight: duplicateEvidenceWeightSchema,
  text: z.string().min(1),
});

const duplicateCauseMemberRefSchema = z.strictObject({
  entity: shortcodeEntitySchema,
  id: anyShortcodeSchema(shortcodeEntities),
  label: z.string().nullable(),
});

/** Optional upstream duplicate pair that explains why this pair exists. */
const duplicateCauseRefSchema = z.strictObject({
  entity: shortcodeEntitySchema,
  /** Open row id of the causing pair when listed; null if not currently open. */
  questionId: z.uuid().nullable(),
  /** Canonical shortcode pair key so clients can nest linked rows without raw UUIDs. */
  pairKey: z.string().min(1),
  memberRefs: z.tuple([
    duplicateCauseMemberRefSchema,
    duplicateCauseMemberRefSchema,
  ]),
});
export type DuplicateCauseRef = z.infer<typeof duplicateCauseRefSchema>;

/** One row in the shared Likely duplicates list (pair or multi-donor group). */
const duplicateRowSchema = z.strictObject({
  id: z.uuid(),
  entity: shortcodeEntitySchema,
  kind: z.enum(["pair", "group"]),
  rank: duplicateListRankSchema,
  digest: z.string().min(1),
  members: z.array(duplicateMemberSchema).min(2),
  /** Default record shortcode suggested to keep when merging this row. */
  defaultKeepId: anyShortcodeSchema(shortcodeEntities).optional(),
  evidence: z.array(duplicateRenderedEvidenceSchema),
  aiNote: z.string().nullable(),
  cause: duplicateCauseRefSchema.nullable(),
  isMergeAvailable: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type DuplicateRow = z.infer<typeof duplicateRowSchema>;

/** Rows grouped by registered entity type in `duplicates.list`. */
const duplicateTypeGroupSchema = z.strictObject({
  entity: shortcodeEntitySchema,
  label: z.string().min(1),
  /** Count of listed (`proof` + `likely`) rows in this type group. */
  count: z.number().int().nonnegative(),
  isMergeAvailable: z.boolean(),
  rows: z.array(duplicateRowSchema),
  /** Low-confidence `possible` rows (excluded from `count` and all Work counts). */
  possibleRows: z.array(duplicateRowSchema),
});
export type DuplicateTypeGroup = z.infer<typeof duplicateTypeGroupSchema>;

export const duplicatesListInputSchema = z.strictObject({
  entity: shortcodeEntitySchema.optional(),
});
export type DuplicatesListInput = z.infer<typeof duplicatesListInputSchema>;

export const duplicatesListOutputSchema = z.strictObject({
  /** Total listed (`proof` + `likely`) rows across returned groups. */
  totalCount: z.number().int().nonnegative(),
  /** Total stored `possible` rows across returned groups (excluded from `totalCount`). */
  possibleCount: z.number().int().nonnegative(),
  groups: z.array(duplicateTypeGroupSchema),
});
export type DuplicatesListOutput = z.infer<typeof duplicatesListOutputSchema>;

export const keepSeparateDuplicatesInputSchema = z.strictObject({
  questionIds: z.array(z.uuid()).min(1).max(DUPLICATES_BATCH_MAX_ROWS),
});
export type KeepSeparateDuplicatesInput = z.infer<
  typeof keepSeparateDuplicatesInputSchema
>;

const keepSeparateSkipReasonSchema = z.enum([
  "not_found",
  "stale_evidence",
  "unsupported",
]);

const keepSeparateSkippedRowSchema = z.strictObject({
  questionId: z.uuid(),
  reason: keepSeparateSkipReasonSchema,
  detail: z.string().min(1),
});
export type KeepSeparateSkippedRow = z.infer<
  typeof keepSeparateSkippedRowSchema
>;

export const keepSeparateDuplicatesOutputSchema = z.strictObject({
  appliedIds: z.array(z.uuid()),
  skipped: z.array(keepSeparateSkippedRowSchema),
});
export type KeepSeparateDuplicatesOutput = z.infer<
  typeof keepSeparateDuplicatesOutputSchema
>;

const mergeDuplicateRowInputSchema = z.strictObject({
  questionId: z
    .uuid()
    .describe("Open Likely duplicates question row UUID from duplicates.list."),
  keepId: anyShortcodeSchema(shortcodeEntities).describe(
    "Public shortcode of the record in this duplicate row to keep as survivor.",
  ),
});
export type MergeDuplicateRowInput = z.infer<
  typeof mergeDuplicateRowInputSchema
>;

export const mergeDuplicatesInputSchema = z.strictObject({
  rows: z
    .array(mergeDuplicateRowInputSchema)
    .min(1)
    .max(DUPLICATES_BATCH_MAX_ROWS),
});
export type MergeDuplicatesInput = z.infer<typeof mergeDuplicatesInputSchema>;

const mergeDuplicateSurvivorSchema = z.strictObject({
  entity: shortcodeEntitySchema,
  id: anyShortcodeSchema(shortcodeEntities),
  label: z.string().nullable(),
});
export type MergeDuplicateSurvivor = z.infer<
  typeof mergeDuplicateSurvivorSchema
>;

const mergeDuplicateMergedRowSchema = z.strictObject({
  questionId: z.uuid(),
  receiptId: z.uuid(),
  survivor: mergeDuplicateSurvivorSchema,
});
export type MergeDuplicateMergedRow = z.infer<
  typeof mergeDuplicateMergedRowSchema
>;

const mergeDuplicateSkipReasonSchema = z.enum([
  "not_found",
  "stale_evidence",
  "marked_distinct",
  "unsupported",
  "bulk_possible_refused",
  "invalid_keep_id",
  "merge_failed",
]);

const mergeDuplicateSkippedRowSchema = z.strictObject({
  questionId: z.uuid(),
  reason: mergeDuplicateSkipReasonSchema,
  detail: z.string().min(1),
});
export type MergeDuplicateSkippedRow = z.infer<
  typeof mergeDuplicateSkippedRowSchema
>;

export const mergeDuplicatesOutputSchema = z.strictObject({
  merged: z.array(mergeDuplicateMergedRowSchema),
  skipped: z.array(mergeDuplicateSkippedRowSchema),
});
export type MergeDuplicatesOutput = z.infer<typeof mergeDuplicatesOutputSchema>;
