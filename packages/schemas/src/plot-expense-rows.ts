import { z } from "zod";

import {
  projectShortcode,
  spendingCategoryShortcode,
  vendorShortcode,
} from "./identifiers";
import { contributionRole } from "./ledger-party-fields";
import { MAX_PAGE_SIZE, sortDirection } from "./pagination";
import { plotGranularitySchema } from "./plot-primitives";

const expensePlotMetricIdSchema = z.enum([
  "expense.spending_net",
  "expense.spending_gross",
  "expense.spending_credits",
  "expense.spending_cumulative",
  "expense.spending_count",
]);
export type ExpensePlotMetricId = z.infer<typeof expensePlotMetricIdSchema>;

const expensePlotDimensionSchema = z.enum([
  "spendingCategory",
  "vendor",
  "project",
  "costType",
  "trade",
  "beneficiary",
  "funder",
]);
export type ExpensePlotDimension = z.infer<typeof expensePlotDimensionSchema>;

function isValidCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

const plainDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date")
  .refine(isValidCalendarDate, "Expected a valid calendar date");

export const plotExpenseRowsFiltersSchema = z
  .object({
    spendingCategoryParent: spendingCategoryShortcode.optional(),
    spendingCategory: spendingCategoryShortcode.optional(),
    vendor: vendorShortcode.optional(),
    project: projectShortcode.optional(),
    costType: z.string().min(1).optional(),
    lineKind: z.string().min(1).optional(),
    includeFuture: z.boolean().optional(),
    beneficiaries: z.array(z.string().min(1)).min(1).max(32).optional(),
    funders: z.array(z.string().min(1)).min(1).max(32).optional(),
    attributionRole: z.union([contributionRole, z.literal("both")]).optional(),
    effectiveHouseholdSplit: z.boolean().optional(),
  })
  .optional();
export type PlotExpenseRowsFilters = z.infer<
  typeof plotExpenseRowsFiltersSchema
>;

const plotExpenseRowsPathSegmentSchema = z.object({
  dimension: expensePlotDimensionSchema,
  key: z.string().min(1),
  /**
   * Required when `key === "__other__"`. Lists the kept/reserved sibling keys
   * whose complement defines this `Other` slice reproducibly across periods.
   */
  excludedKeys: z.array(z.string().min(1)).max(100).optional(),
});
export type PlotExpenseRowsPathSegment = z.infer<
  typeof plotExpenseRowsPathSegmentSchema
>;

const plotExpenseRowsModeSchema = z.enum(["contributions", "expenses"]);
export type PlotExpenseRowsMode = z.infer<typeof plotExpenseRowsModeSchema>;

const plotExpenseRowsSortBySchema = z.enum([
  "date",
  "allocatedCents",
  "receiptCents",
  "name",
]);
export type PlotExpenseRowsSortBy = z.infer<typeof plotExpenseRowsSortBySchema>;

export const plotExpenseRowsInputSchema = z
  .object({
    metric: expensePlotMetricIdSchema,
    dateFrom: plainDateSchema,
    dateTo: plainDateSchema,
    /** Optional bucket key (`YYYY-MM` for month, `YYYY-MM-DD` for day/week) to narrow the drill to one clicked bucket. */
    bucketKey: z.string().min(1).optional(),
    granularity: plotGranularitySchema.optional(),
    filters: plotExpenseRowsFiltersSchema,
    /** Ordered dimension path (0..3 unique dimensions) identifying the drilled pivot cell or prefix rollup. */
    path: z.array(plotExpenseRowsPathSegmentSchema).max(3).optional(),
    mode: plotExpenseRowsModeSchema.default("contributions"),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(50),
    sortBy: plotExpenseRowsSortBySchema.default("date"),
    sortDirection: sortDirection.default("desc"),
  })
  .superRefine((input, ctx) => {
    if (input.dateFrom > input.dateTo) {
      ctx.addIssue({
        code: "custom",
        path: ["dateTo"],
        message: "dateTo must be on or after dateFrom",
      });
    }
    if (input.bucketKey && !input.granularity) {
      ctx.addIssue({
        code: "custom",
        path: ["granularity"],
        message: "granularity is required when bucketKey is provided.",
      });
    }
    const seenDims = new Set<ExpensePlotDimension>();
    input.path?.forEach((segment, index) => {
      if (seenDims.has(segment.dimension)) {
        ctx.addIssue({
          code: "custom",
          path: ["path", index, "dimension"],
          message: "Each dimension may appear at most once in path.",
        });
      }
      seenDims.add(segment.dimension);
      if (
        segment.key === "__other__" &&
        (!segment.excludedKeys || segment.excludedKeys.length === 0)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["path", index, "excludedKeys"],
          message:
            "excludedKeys is required to prove Other complement membership.",
        });
      }
    });
  });
export type PlotExpenseRowsInput = z.infer<typeof plotExpenseRowsInputSchema>;

const plotExpenseContributionRowSchema = z.object({
  expenseId: z.string(),
  expenseShortcode: z.string(),
  expenseName: z.string(),
  date: plainDateSchema.nullable(),
  future: z.boolean(),
  lineKind: z.string(),
  basis: z.string().nullable(),
  incomplete: z.boolean(),
  /** The spending category is only a saved AI suggestion. */
  suggested: z.boolean(),
  /** Signed allocated integer cents contributed to the drilled slice. */
  allocatedCents: z.number().int(),
  /** Full parent Expense.cost in integer cents (null when unpriced). */
  receiptCents: z.number().int().nullable(),
  /** Number of underlying allocation shares collapsed into this row. */
  contributionCount: z.number().int().nonnegative(),
  purchaseId: z.string().nullable(),
  purchaseShortcode: z.string().nullable(),
  purchaseName: z.string().nullable(),
  vendorShortcode: z.string().nullable(),
  vendorName: z.string().nullable(),
  spendingCategoryShortcode: z.string().nullable(),
  spendingCategoryName: z.string().nullable(),
  projectShortcode: z.string().nullable(),
  projectName: z.string().nullable(),
  costType: z.string().nullable(),
  trade: z.string().nullable(),
});
export type PlotExpenseContributionRow = z.infer<
  typeof plotExpenseContributionRowSchema
>;

const plotExpenseRowsSummarySchema = z.object({
  allocatedNetCents: z.number().int(),
  allocatedGrossCents: z.number().int(),
  allocatedCreditsCents: z.number().int(),
  /** Metric value matching the drilled chart cell in integer cents (null for expense.spending_count). */
  metricTotalCents: z.number().int().nullable(),
  /** Sum of distinct parent Expense.cost across matching expenses (integer cents). */
  receiptTotalCents: z.number().int(),
  unpricedExpenseCount: z.number().int().nonnegative(),
});

export const plotExpenseRowsOutputSchema = z.object({
  mode: plotExpenseRowsModeSchema,
  metric: expensePlotMetricIdSchema,
  dateFrom: plainDateSchema,
  dateTo: plainDateSchema,
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  totalRows: z.number().int().nonnegative(),
  distinctExpenseCount: z.number().int().nonnegative(),
  contributingRowCount: z.number().int().nonnegative(),
  summary: plotExpenseRowsSummarySchema,
  /** Explains why this slice requires contribution rows when a plain Expense list cannot express it. */
  explanation: z.string().nullable(),
  rows: z.array(plotExpenseContributionRowSchema),
});
export type PlotExpenseRowsOutput = z.infer<typeof plotExpenseRowsOutputSchema>;
