import { z } from "zod";

import { fieldPolicyValues } from "./field-policy-fields";

const itemizationExpectationValues = [
  "unknown",
  "required",
  "not_expected",
] as const;
export const itemizationExpectation = z.enum(itemizationExpectationValues);

/** A record's own expectation, where `null` leaves the inherited one in place. */
export const itemizationExpectationOverride = {
  read: itemizationExpectation.nullable().default(null),
  create: itemizationExpectation.nullable().default(null),
  update: itemizationExpectation.nullable().optional(),
};

/** What the household means by "itemized"; each field adds its own overwrite rule. */
export const ITEMIZATION_SUGGEST_RULE = `Suggest whether the household expects these purchases to be itemized: recorded as the order's own item lines, each goods line naming its Product. Online orders with retrievable order history (Amazon, Home Depot) are expected (required). Restaurant meals, groceries, in-store shops whose receipts are usually not kept, one-amount services, subscriptions and friend reimbursements are not_expected. No policy ever requires a receipt document. Use the actual purchase/source description when available; broad or mixed vendor/category evidence without a clear purpose remains unknown.`;

export const itemizationExpectationOptions = [
  {
    value: "unknown",
    label: "Unclassified",
    description:
      "Insufficient or mixed evidence; leave itemization expectation unclassified",
    color: "neutral-status",
    glyph: "unknown",
  },
  {
    value: "required",
    label: "Expected",
    description: "Household expects the order's item lines with their Products",
    color: "info",
  },
  {
    value: "not_expected",
    label: "Not expected",
    description: "Household does not expect item lines; one amount is enough",
    color: "neutral-status",
  },
] as const;

/**
 * A SpendingCategory's Product expectation. `not_allowed` is stronger than
 * `not_expected`: an Expense in the category neither expects nor may link a
 * Product (a restaurant meal). `not_expected` only stops the missing-Product
 * gap (groceries still link Products). Coverage stays three-valued. This is
 * the per-row column instance of the field-policy vocabulary, registered as
 * `spendingCategory.productExpectation` in `classification-field-policy.ts`.
 */
const productExpectationValues = fieldPolicyValues;
export const productExpectation = z.enum(productExpectationValues);

/** Completeness of evidence or Product links, including partial coverage of an owner. */
const coverageStatus = z.enum([
  "missing",
  "partial",
  "present",
  "not_expected",
  "unknown",
]);
/** One Purchase's document and itemization evidence cannot be partially present. */
const evidenceCoverageStatus = coverageStatus.exclude(["partial"]);

export const purchaseEvidenceCoverage = z.object({
  expectation: itemizationExpectation,
  booking: z.enum(["missing", "partial", "recorded"]),
  document: evidenceCoverageStatus,
  itemization: evidenceCoverageStatus,
  products: coverageStatus,
});
export type PurchaseEvidenceCoverage = z.infer<typeof purchaseEvidenceCoverage>;

export const financialTransactionCoverage = z.object({
  expectation: itemizationExpectation,
  booking: z.enum([
    "missing",
    "partial",
    "recorded",
    "not_applicable",
    "unclassified",
  ]),
  document: coverageStatus,
  itemization: coverageStatus,
  products: coverageStatus,
});
export type FinancialTransactionCoverage = z.infer<
  typeof financialTransactionCoverage
>;

export type EvidenceCoverageOptionValue =
  | z.output<typeof financialTransactionCoverage.shape.booking>
  | z.output<typeof coverageStatus>;

export type EvidenceCoverageOption<
  Value extends EvidenceCoverageOptionValue = EvidenceCoverageOptionValue,
> = Readonly<{
  value: Value;
  label: string;
  color: "destructive" | "warning" | "positive" | "neutral-status";
  glyph?: "unknown";
}>;

/**
 * Shared option vocabulary for Purchase and FinancialTransaction coverage
 * fields. Callers pick only the values their own validator allows via
 * `evidenceCoverageOptionsFor` so neither entity widens the other's enum.
 */
export const evidenceCoverageOptionMeta: {
  readonly [
    Value in EvidenceCoverageOptionValue
  ]: EvidenceCoverageOption<Value>;
} = {
  missing: {
    value: "missing",
    label: "Missing",
    color: "destructive",
  },
  partial: {
    value: "partial",
    label: "Partial",
    color: "warning",
  },
  recorded: {
    value: "recorded",
    label: "Recorded",
    color: "positive",
  },
  present: {
    value: "present",
    label: "Present",
    color: "positive",
  },
  not_expected: {
    value: "not_expected",
    label: "Not expected",
    color: "neutral-status",
  },
  not_applicable: {
    value: "not_applicable",
    label: "Not applicable",
    color: "neutral-status",
  },
  unknown: {
    value: "unknown",
    label: "Unclassified",
    color: "neutral-status",
    glyph: "unknown",
  },
  unclassified: {
    value: "unclassified",
    label: "Unclassified",
    color: "neutral-status",
    glyph: "unknown",
  },
};

export function evidenceCoverageOptionsFor<
  const Value extends EvidenceCoverageOptionValue,
>(schema: {
  readonly options: readonly Value[];
}): EvidenceCoverageOption<Value>[] {
  return schema.options.map((value) => ({
    ...evidenceCoverageOptionMeta[value],
  }));
}
