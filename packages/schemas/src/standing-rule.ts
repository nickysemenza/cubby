import { z } from "zod";

import { financialTransactionKind } from "./financial-transaction-fields";
import {
  financialAccountShortcode,
  spendingCategoryShortcode,
  vendorShortcode,
} from "./identifiers";
import { sourceTransactionRecordDispositionReason } from "./source-transaction-record-fields";

/**
 * A StandingRule is a member- or AI-authored triage rule: when a record in its
 * `domain` matches `match`, reconciliation applies `outcome` instead of asking.
 * Finance is live today; email and purchase branches are declared so those
 * domains plug in without a schema rewrite.
 */
export const standingRuleShortcodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^RUL-[A-Z0-9]{4,8}$/, "Expected a standing rule code (RUL-…)");

export const standingRuleDomainSchema = z.enum([
  "finance",
  "email",
  "purchase",
]);
export type StandingRuleDomain = z.infer<typeof standingRuleDomainSchema>;

export const standingRuleStatusSchema = z.enum([
  "proposed",
  "active",
  "disabled",
]);
export type StandingRuleStatus = z.infer<typeof standingRuleStatusSchema>;

export const standingRuleSourceSchema = z.enum(["member", "ai"]);
export type StandingRuleSource = z.infer<typeof standingRuleSourceSchema>;

export const financeRuleDirectionSchema = z.enum([
  "inflow",
  "outflow",
  "either",
]);

const financeRuleFieldSchema = z.enum(["descriptor", "merchant", "category"]);

const financeRulePatternKindSchema = z.enum(["exact", "contains", "regex"]);
export type FinanceRulePatternKind = z.infer<
  typeof financeRulePatternKindSchema
>;

/** Pattern kinds shared by the email and purchase branches. */
const rulePatternKindSchema = financeRulePatternKindSchema;

const financeRuleMatchSchema = z.strictObject({
  domain: z.literal("finance").default("finance"),
  /** FinancialAccount shortcode (`FAC-…`); null matches every account. */
  accountId: financialAccountShortcode.nullable().optional(),
  accountKind: z.string().min(1).nullable().optional(),
  /** Statement source slug (e.g. a bank export source). */
  source: z.string().min(1).nullable().optional(),
  direction: financeRuleDirectionSchema.default("either"),
  field: financeRuleFieldSchema,
  patternKind: financeRulePatternKindSchema,
  pattern: z.string().min(1).max(200),
});
export type FinanceRuleMatch = z.infer<typeof financeRuleMatchSchema>;

const emailRuleMatchSchema = z.strictObject({
  domain: z.literal("email"),
  senderDomain: z.string().min(1).max(253).nullable().optional(),
  subjectPattern: z.string().min(1).max(200).nullable().optional(),
  patternKind: rulePatternKindSchema.default("contains"),
  classification: z.string().min(1).nullable().optional(),
});
export type EmailRuleMatch = z.infer<typeof emailRuleMatchSchema>;

const purchaseRuleMatchSchema = z.strictObject({
  domain: z.literal("purchase"),
  vendorId: vendorShortcode.nullable().optional(),
  merchantPattern: z.string().min(1).max(200).nullable().optional(),
  patternKind: rulePatternKindSchema.default("contains"),
});
export type PurchaseRuleMatch = z.infer<typeof purchaseRuleMatchSchema>;

export const standingRuleMatchSchema = z.discriminatedUnion("domain", [
  financeRuleMatchSchema,
  emailRuleMatchSchema,
  purchaseRuleMatchSchema,
]);
export type StandingRuleMatch = z.infer<typeof standingRuleMatchSchema>;

export const financeRuleOutcomeSchema = z.strictObject({
  domain: z.literal("finance").default("finance"),
  kind: financialTransactionKind.nullable().optional(),
  disposition: z.literal("ignored").nullable().optional(),
  dispositionReason: sourceTransactionRecordDispositionReason
    .nullable()
    .optional(),
  spendingCategoryId: spendingCategoryShortcode.nullable().optional(),
});
export type FinanceRuleOutcome = z.infer<typeof financeRuleOutcomeSchema>;

const emailRuleOutcomeSchema = z.strictObject({
  domain: z.literal("email"),
  action: z.enum(["ignore_noise", "classify", "skip_extraction"]),
  note: z.string().max(500).nullable().optional(),
});

const purchaseRuleOutcomeSchema = z.strictObject({
  domain: z.literal("purchase"),
  spendingCategoryId: spendingCategoryShortcode.nullable().optional(),
  note: z.string().max(500).nullable().optional(),
});

export const standingRuleOutcomeSchema = z.discriminatedUnion("domain", [
  financeRuleOutcomeSchema,
  emailRuleOutcomeSchema,
  purchaseRuleOutcomeSchema,
]);
export type StandingRuleOutcome = z.infer<typeof standingRuleOutcomeSchema>;

export const standingRuleRecordSchema = z.strictObject({
  id: standingRuleShortcodeSchema,
  shortcode: standingRuleShortcodeSchema,
  domain: standingRuleDomainSchema,
  status: standingRuleStatusSchema,
  source: standingRuleSourceSchema,
  /** Lower runs first. */
  priority: z.number().int(),
  label: z.string().min(1),
  match: standingRuleMatchSchema,
  outcome: standingRuleOutcomeSchema,
  /** AI confidence in [0, 1]; null for member rules. */
  confidence: z.number().min(0).max(1).nullable(),
  hitCount: z.number().int().nonnegative(),
  lastMatchedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type StandingRuleRecord = z.infer<typeof standingRuleRecordSchema>;

/** A rule body without identity or bookkeeping, e.g. an AI proposal. */
export const standingRuleDraftSchema = z.strictObject({
  label: z.string().min(1).max(200),
  match: standingRuleMatchSchema,
  outcome: standingRuleOutcomeSchema,
  priority: z.number().int().min(0).max(10_000).optional(),
});
export type StandingRuleDraft = z.infer<typeof standingRuleDraftSchema>;

export const standingRuleListInputSchema = z.strictObject({
  domain: standingRuleDomainSchema.optional(),
  status: standingRuleStatusSchema.optional(),
});
export type StandingRuleListInput = z.infer<typeof standingRuleListInputSchema>;

export const standingRuleListOutputSchema = z.strictObject({
  items: z.array(standingRuleRecordSchema),
});

export const standingRuleCreateInputSchema = z.strictObject({
  label: z.string().min(1).max(200),
  match: standingRuleMatchSchema,
  outcome: standingRuleOutcomeSchema,
  priority: z.number().int().min(0).max(10_000).default(100),
  status: standingRuleStatusSchema.default("active"),
});
export type StandingRuleCreateInput = z.input<
  typeof standingRuleCreateInputSchema
>;

export const standingRuleUpdateInputSchema = z.strictObject({
  id: standingRuleShortcodeSchema,
  label: z.string().min(1).max(200).optional(),
  match: standingRuleMatchSchema.optional(),
  outcome: standingRuleOutcomeSchema.optional(),
  priority: z.number().int().min(0).max(10_000).optional(),
  status: standingRuleStatusSchema.optional(),
});
export type StandingRuleUpdateInput = z.infer<
  typeof standingRuleUpdateInputSchema
>;

export const standingRuleDeleteInputSchema = z.strictObject({
  id: standingRuleShortcodeSchema,
});
export type StandingRuleDeleteInput = z.infer<
  typeof standingRuleDeleteInputSchema
>;

export const standingRuleDeleteOutputSchema = z.strictObject({
  id: standingRuleShortcodeSchema,
  deleted: z.boolean(),
});
export type StandingRuleDeleteOutput = z.infer<
  typeof standingRuleDeleteOutputSchema
>;

export const standingRuleApproveInputSchema = z.strictObject({
  id: standingRuleShortcodeSchema,
});
export type StandingRuleApproveInput = z.infer<
  typeof standingRuleApproveInputSchema
>;

export const standingRulePreviewClustersInputSchema = z.strictObject({
  accountId: financialAccountShortcode.optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type StandingRulePreviewClustersInput = z.input<
  typeof standingRulePreviewClustersInputSchema
>;

const standingRuleClusterSchema = z.strictObject({
  /** `finance:<account>:<normalizedMerchant>:<direction>`. */
  clusterKey: z.string().min(1),
  accountShortcode: financialAccountShortcode.nullable(),
  normalizedDescriptor: z.string(),
  sampleDescriptor: z.string(),
  direction: z.enum(["inflow", "outflow"]),
  openCount: z.number().int().positive(),
  /** Sum of absolute amounts in minor units. */
  totalAmountMinor: z.number().int().nonnegative(),
  sampleShortcode: z.string().min(1),
  matchingRuleShortcode: standingRuleShortcodeSchema.nullable(),
  matchingRuleStatus: standingRuleStatusSchema.nullable(),
});
export type StandingRuleCluster = z.infer<typeof standingRuleClusterSchema>;

export const standingRulePreviewClustersOutputSchema = z.strictObject({
  clusters: z.array(standingRuleClusterSchema),
});
