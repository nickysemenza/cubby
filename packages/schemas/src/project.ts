import { taskFilterFields as taskBaseFilterFields } from "./generated/entity-contracts.task.gen";
import { taskFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.task.gen";
import {
  projectFilterFields as projectBaseFilterFields,
  projectCreateInput,
} from "./generated/entity-contracts.project.gen";
import { projectFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.project.gen";
import { expenseFilterFields as expenseBaseFilterFields } from "./generated/entity-contracts.expense.gen";
import { expenseFieldEnvelopeSchemas } from "./generated/entity-field-envelopes.expense.gen";

import {
  purchaseFieldEnvelopeFields,
  purchasePublicReadFields,
} from "./generated/entity-field-envelope-fields.purchase.gen";
import { rawToolProductIdentity } from "./project-tool-raw-read";
import {
  productFieldEnvelopeFields,
  productPublicReadFields,
} from "./generated/entity-field-envelope-fields.product.gen";
import {
  projectFieldEnvelopeFields,
  projectPublicReadFields,
} from "./generated/entity-field-envelope-fields.project.gen";
import { withFieldEnvelopes } from "./field-envelope";
import { storedDateRangeSchema } from "./date-range";
import { contributionRole } from "./ledger-party-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { valueListFilterFields } from "./filter-sentinel-fields";
import { z } from "zod";
import { dateTime } from "./codec";

const taskOut = taskFieldEnvelopeSchemas.output;
const projectOut = projectFieldEnvelopeSchemas.output;
const expenseOut = expenseFieldEnvelopeSchemas.output;
export {
  type ProjectDateWindow,
  type ProjectRollup,
} from "./project-output-fields";
import { spendingCategoryShortcode } from "./identifiers";
import {
  hasValidExpenseDate,
  EXPENSE_DATE_REQUIRED_MESSAGE,
} from "./expense-fields";
import { reportCommand } from "./entity-report";
import { financialReconciliationSummary } from "./financial-reconciliation";
import {
  money,
  moneyNullable,
  positiveMoney,
  positiveMoneyNullable,
} from "./money";
import { mutationSideEffectsSchema } from "./mutation-side-effects";
import { dateBound, dateRangeFields, plainDate } from "./base-entity";
import { generatedExpenseFieldSchemas } from "./generated/entity-field-schemas.expense.gen";
import { projectKindSchema, projectStatusSchema } from "./project-fields";
import { taskStatusSchema, tradeSchema } from "./task-fields";

export { TRADE_LABELS } from "./task-fields";
import type { ShortcodeEntity } from "./entity-manifest";
import {
  anyShortcodeSchema,
  expenseShortcode,
  ledgerPartyShortcode,
  productShortcode,
  projectShortcode,
  purchaseShortcode,
  taskShortcode,
  vendorShortcode,
} from "./identifiers";
import {
  entityFilterList,
  partyFilterList,
  oneOrMany,
  presenceFilter,
  sortPaginationFields,
} from "./pagination";

export {
  projectDependencyGraphInput,
  projectDependencyGraphSchema,
} from "./project-dependency-graph";

export { plainDate } from "./base-entity";

export {
  projectStatusSchema,
  LIVE_PROJECT_STATUSES,
  isLiveProjectStatus,
} from "./project-fields";
export type { ProjectStatus } from "./project-fields";

export { projectKindSchema } from "./project-fields";
export type { ProjectKind } from "./project-fields";

export { taskStatusSchema, taskStatusValues } from "./task-fields";
export type { TaskStatus } from "./task-fields";

const taskCompletionValues = ["all", "open", "done"] as const;
export const taskCompletionSchema = z.enum(taskCompletionValues);

import { costTypeSchema } from "./expense-fields";
export { costTypeValues, costTypeSchema } from "./expense-fields";
export type { CostType } from "./expense-fields";

export { tradeSchema } from "./task-fields";
export type { Trade } from "./task-fields";

export { MAX_PROJECT_TREE_DEPTH } from "./project-fields";

const projectOptionsOut = z.object({
  id: projectShortcode,
  name: z.string(),
  emoji: z.string().nullable(),
  effectiveStart: plainDate.nullable(),
  effectiveEnd: plainDate.nullable(),
});
export type ProjectOptionsOut = z.infer<typeof projectOptionsOut>;

const completionYearValue = z.string().regex(/^\d{4}$/);

export const projectFilterFields = {
  ...projectBaseFilterFields,
  assigneeId: partyFilterList(ledgerPartyShortcode).optional(),
  ...dateRangeFields("date"),
  completionYear: oneOrMany(completionYearValue).optional(),
};
const projectFiltersSchema = z.object(projectFilterFields);
/**
 * A project page's embedded scope on its task and expense lists
 * (`presentation.list.scopes`): the project list filters a project page
 * sets, whose projects those lists match.
 */
const projectScope = projectFiltersSchema
  .pick({
    status: true,
    kind: true,
    location: true,
    search: true,
    dateFrom: true,
    dateTo: true,
    completionYear: true,
  })
  .optional();
export type ProjectFilters = z.infer<typeof projectFiltersSchema>;

export const projectTreeInput = z.object({
  filters: projectFiltersSchema,
  ...sortPaginationFields,
});

const taskBoardMovePatch = z
  .object({
    status: taskStatusSchema.optional(),
    projectId: projectShortcode.nullable().optional(),
    trade: tradeSchema.optional(),
  })
  .meta({ id: "TaskBoardMovePatch" });

/** Placement anchors refer to the complete group; clients never renumber a partial page. */
export const taskBulkReorderInput = z
  .object({
    ranks: z
      .array(z.object({ id: taskShortcode, sortOrder: z.number() }))
      .max(200)
      .default([]),
    position: z
      .object({
        id: taskShortcode,
        before: taskShortcode.nullish(),
        after: taskShortcode.nullish(),
        group: z
          .strictObject({
            status: taskStatusSchema.optional(),
            projectId: projectShortcode.nullable().optional(),
            trade: tradeSchema.optional(),
          })
          .refine(
            (group) => Object.keys(group).length === 1,
            "One destination group is required",
          ),
      })
      .optional(),
    move: z.object({ id: taskShortcode, patch: taskBoardMovePatch }).optional(),
  })
  .refine(
    (input) => input.ranks.length > 0 || input.position !== undefined,
    "Ranks or a position are required",
  )
  .refine(
    (input) =>
      !input.position || !input.move || input.position.id === input.move.id,
    "The placed and moved task must match",
  );
export type TaskBulkReorderInput = z.infer<typeof taskBulkReorderInput>;

export const taskFilterFields = {
  ...taskBaseFilterFields,
  assigneeId: partyFilterList(ledgerPartyShortcode).optional(),
  projectId: entityFilterList(projectShortcode).optional(),
  subjectProductId: entityFilterList(productShortcode).optional(),
  topLevelOnly: z.boolean().optional(),
  /** Only these parents' live subtasks. */
  parentTaskId: entityFilterList(taskShortcode).optional(),
  parentTaskPresenceFilter: presenceFilter,
  dueFrom: dateBound.optional().describe("Inclusive lower bound on due date"),
  dueTo: dateBound.optional().describe("Inclusive upper bound on due date"),
  duePresenceFilter: presenceFilter,
  completion: oneOrMany(taskCompletionSchema)
    .optional()
    .describe('Undefined = "all" (today\'s default, unchanged)'),
  projectScope,
};
export const taskFiltersSchema = z.object(taskFilterFields);
export type TaskFilters = z.infer<typeof taskFiltersSchema>;

export const taskBulkMutationOut = z.object({
  items: z.array(taskOut),
  sideEffects: mutationSideEffectsSchema,
});

export const createProjectFromTasksInput = z.object({
  taskIds: z.array(taskShortcode).min(1),
  project: projectCreateInput,
});
export type CreateProjectFromTasksInput = z.infer<
  typeof createProjectFromTasksInput
>;

const blockedReasonSchema = z.object({
  kind: z.enum(["manual", "task", "project"]),
  chain: z.array(
    z.object({
      // Public id (shortcode) for the link. Deliberately a plain string (not
      // the task/project-branded shortcode schema) — a single node type spans
      // both entity kinds, discriminated by `type`.
      id: z.string(),
      name: z.string(),
      status: z.string(),
      type: z.enum(["task", "project"]),
    }),
  ),
});
export type BlockedReason = z.infer<typeof blockedReasonSchema>;

export const blockedTaskOut = z.object({
  task: taskOut,
  reasons: z.array(blockedReasonSchema),
});

export const actionableTasksOut = z.object({
  next: z.array(taskOut),
  later: z.array(taskOut),
  blocked: z.array(blockedTaskOut),
});

/** The compact ready-work projection used by Today's daily briefing. */
const taskTodayBriefingItemOut = z.object({
  id: taskShortcode,
  name: z.string(),
  status: z.enum(["not_started", "in_progress"]),
  due: storedDateRangeSchema.nullable(),
  projectId: projectShortcode.nullable(),
  projectName: z.string().nullable(),
  projectEmoji: z.string().nullable(),
  /** The row's one-tap commands (Done), carried onto the briefing report's row. */
  commands: z.array(reportCommand),
});

const taskTodayBriefingOut = z.object({
  // At most four rows: enough to answer Today's immediate question without
  // making the dashboard fetch the full actionable graph.
  next: z.array(taskTodayBriefingItemOut).max(4),
  nextCount: z.number().int(),
  laterCount: z.number().int(),
  blockedCount: z.number().int(),
  overdueCount: z.number().int(),
  dueThisWeekCount: z.number().int(),
});
export type TaskTodayBriefingOut = z.infer<typeof taskTodayBriefingOut>;

export const taskSummaryOut = z.object({
  totalOpen: z.number().int(),
  next: z.number().int(),
  later: z.number().int(),
  inbox: z.number().int(),
  overdue: z.number().int(),
  dueThisWeek: z.number().int(),
  blocked: z.number().int(),
});
export type TaskSummaryOut = z.infer<typeof taskSummaryOut>;

export { PRODUCT_QUANTITY_DESCRIPTION } from "./expense-fields";

export const expenseCreateInput = z
  .object(generatedExpenseFieldSchemas.create)
  .refine(hasValidExpenseDate, {
    path: ["date"],
    message: EXPENSE_DATE_REQUIRED_MESSAGE,
  });
export type ExpenseCreateInput = z.infer<typeof expenseCreateInput>;

/** An expense's cost direction; zero and unknown costs have none. */
export const expenseCostSign = z.enum(["negative", "positive"]);

export const expenseFilterFields = {
  spendingCategoryId: entityFilterList(spendingCategoryShortcode).optional(),
  ...expenseBaseFilterFields,
  /** Expenses attributed to the given ledger part(ies) (`ExpenseAttribution`). */
  ledgerPartyId: partyFilterList(ledgerPartyShortcode).optional(),
  projectId: entityFilterList(projectShortcode).optional(),
  /**
   * `"none"` matches expenses with a null `cost`; `"has"` matches expenses
   * with a non-null `cost`. Combined with `trade: "other"`, `"none"` is the
   * Unclassified-expense predicate (`trade='other' AND cost IS NULL`) —
   * deliberately NOT a `costType` value, since `costType` stays a clean
   * 3-value enum.
   */
  costPresenceFilter: presenceFilter,
  costSign: oneOrMany(expenseCostSign).optional(),
  /**
   * Whether an Expense belongs to a disposal Purchase. This is a relationship
   * fact, not a restatement of a negative line: refunds are often negative but
   * are not exits.
   */
  disposalPurchasePresenceFilter: presenceFilter,
  /**
   * Whole-unit receipt quantity is deliberately nullable: null means the
   * source paperwork did not establish a count. Bounds are inclusive and only
   * match rows with a recorded quantity, as ordinary SQL comparisons do.
   *
   * Signed, like `costMin`/`costMax` above and for the same reason — a negative
   * quantity is a real $0 discard, and `productQuantityMax: -1` is exactly the
   * "everything written off" worklist.
   */
  productQuantityPresenceFilter: presenceFilter,
  /**
   * `"none"` matches expenses with a null `orderId`; `"has"` matches
   * expenses that carry one. Same shape as `costPresenceFilter` — there's no
   * bounded order-id picklist (free text, one per retailer's format), so this
   * only distinguishes reconciled-to-an-order vs. not.
   */
  orderIdPresenceFilter: presenceFilter,
  /**
   * Exact match on the vendor's own order id — the "show me the rest of this
   * order" scope behind `/finance/expenses?order=…`.
   *
   * Exact (`eqAny`) for the same reason `vendor` is: an order id is an
   * identifier, not a search term, and a substring match would let
   * "111-1234567-1234567" also drag in a longer id that contains it.
   *
   * Every link that sets this ALSO sets `vendor` (or
   * `purchaseIdPresenceFilter: "none"`), because an order id is only unique within
   * a vendor — short ones like Tool Nirvana's "#11325" would otherwise collide.
   * The two together are the group key.
   */
  orderId: oneOrMany(z.string()).optional(),
  projectScope,
};
export const expenseFiltersSchema = z.object(expenseFilterFields);
export type ExpenseFilters = z.infer<typeof expenseFiltersSchema>;

export const expenseChargeContextPurchaseOut = withFieldEnvelopes(
  z.object({
    id: purchaseShortcode,
    orderId: z.string().nullable(),
    displayLabel: z.string().nullable(),
    date: plainDate.nullable(),
    vendorId: vendorShortcode,
    vendorName: z.string().nullable(),
    purchaserId: ledgerPartyShortcode.nullable(),
    purchaserName: z.string().nullable(),
  }),
  { vendorId: purchaseFieldEnvelopeFields.vendorId },
  purchasePublicReadFields,
);
export const expenseChargeContextOut = z
  .object({
    purchase: expenseChargeContextPurchaseOut,
    siblings: z.array(expenseOut),
  })
  .nullable();

const deleteExpensesWithPurchaseEffectsOut = z.object({
  deleted: z.number().int().nonnegative(),
  deletedIds: z.array(expenseShortcode),
  affectedPurchaseIds: z.array(purchaseShortcode),
  newlyEmptyPurchaseIds: z.array(purchaseShortcode),
});
export type DeleteExpensesWithPurchaseEffectsOut = z.infer<
  typeof deleteExpensesWithPurchaseEffectsOut
>;

const expenseAggregateFields = {
  actual: money,
  committed: money,
  credits: money,
  net: money,
  count: z.number().int(),
};

export const expenseAnalyticsSummary = z.object({
  ...expenseAggregateFields,
  actualCount: z.number().int(),
  plannedCount: z.number().int(),
  /** Rows with an unknown cost: counted, never summed as $0. */
  unpricedCount: z.number().int(),
});

const expenseCostTypeAggregate = z.object({
  costType: costTypeSchema,
  ...expenseAggregateFields,
});

const expenseTradeAggregate = z.object({
  trade: tradeSchema.nullable(),
  ...expenseAggregateFields,
});

const expenseTradeCostAggregate = z.object({
  trade: tradeSchema.nullable(),
  costType: costTypeSchema,
  ...expenseAggregateFields,
});
export type ExpenseTradeCostAggregate = z.infer<
  typeof expenseTradeCostAggregate
>;

const expenseMonthlyAggregate = z.object({
  month: z.string().describe('"yyyy-MM"'),
  ...expenseAggregateFields,
});
export type ExpenseMonthlyAggregate = z.infer<typeof expenseMonthlyAggregate>;

export const expenseMonthlySummaryOut = z.array(
  expenseMonthlyAggregate.extend({
    daily: z
      .array(z.object({ date: plainDate, ...expenseAggregateFields }))
      .optional(),
  }),
);
export type ExpenseMonthlySummaryOut = z.infer<typeof expenseMonthlySummaryOut>;

const expenseCumulativePoint = z.object({
  month: z.string().describe('"yyyy-MM"'),
  cumulativeNet: money,
});
export type ExpenseCumulativePoint = z.infer<typeof expenseCumulativePoint>;

const expenseProjectAggregate = z.object({
  projectId: projectShortcode,
  projectName: z.string(),
  ...expenseAggregateFields,
});
export type ExpenseProjectAggregate = z.infer<typeof expenseProjectAggregate>;

/**
 * Spend grouped by the vendor the money went to, resolved through
 * `expense.purchaseId → Purchase.vendorId → Vendor`.
 *
 * Like `byProject`, this is an INNER join, so it deliberately does **not** sum
 * to `summary.net`: every Expense with no Purchase attached (no vendor recorded)
 * is excluded, and there are ~193 of those. That asymmetry is the same one
 * `byProject` already has, and it is the honest shape — a left join would
 * invent an "unknown vendor" bucket that is really "we never wrote it down".
 * Read the gap between `sum(byVendor.net)` and `summary.net` as the size of the
 * unattributed tail, not as a bug.
 */
const expenseVendorAggregate = z.object({
  vendorId: vendorShortcode,
  vendorName: z.string(),
  ...expenseAggregateFields,
});

export const expenseAnalyticsOut = z.object({
  summary: expenseAnalyticsSummary,
  byCostType: z.array(expenseCostTypeAggregate),
  byTrade: z.array(expenseTradeAggregate),
  tradeCostMatrix: z.array(expenseTradeCostAggregate),
  monthly: z.array(expenseMonthlyAggregate),
  cumulative: z.array(expenseCumulativePoint),
  byProject: z.array(expenseProjectAggregate),
  byVendor: z.array(expenseVendorAggregate),
});
export type ExpenseAnalyticsOut = z.infer<typeof expenseAnalyticsOut>;

export const expenseAnalyzeRowDimensionSchema = z.enum([
  "spendingCategory",
  "productCategory",
  "trade",
  "costType",
  "month",
  "project",
  "vendor",
]);
export type ExpenseAnalyzeRowDimension = z.infer<
  typeof expenseAnalyzeRowDimensionSchema
>;

export const expenseAnalyzeColumnDimensionSchema = z.enum([
  "spendingCategory",
  "productCategory",
  "trade",
  "costType",
  "month",
  "vendor",
]);
export type ExpenseAnalyzeColumnDimension = z.infer<
  typeof expenseAnalyzeColumnDimensionSchema
>;

export const expenseAnalyzeComparisonSchema = z.enum([
  "none",
  "previousPeriod",
]);
export type ExpenseAnalyzeComparison = z.infer<
  typeof expenseAnalyzeComparisonSchema
>;

/**
 * `root` buckets the Spending Category axis by root category, plus the
 * distinct `uncategorized` (no category resolved) and `unclassified` (receipt
 * role unresolved) buckets, so the axis reconciles to the filtered net.
 */
const expenseAnalyzeSpendingCategoryRollupSchema = z.enum(["none", "root"]);
export type ExpenseAnalyzeSpendingCategoryRollup = z.infer<
  typeof expenseAnalyzeSpendingCategoryRollupSchema
>;

export const expenseAnalyzeInput = z
  .object({
    filters: expenseFiltersSchema,
    rowDimension: expenseAnalyzeRowDimensionSchema,
    columnDimension: expenseAnalyzeColumnDimensionSchema.nullish(),
    comparison: expenseAnalyzeComparisonSchema.default("none"),
    spendingCategoryRollup:
      expenseAnalyzeSpendingCategoryRollupSchema.default("none"),
  })
  .superRefine((input, ctx) => {
    if (input.columnDimension === input.rowDimension) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["columnDimension"],
        message: "Rows and columns must use different dimensions",
      });
    }
    if (
      input.spendingCategoryRollup === "root" &&
      input.rowDimension !== "spendingCategory" &&
      input.columnDimension !== "spendingCategory"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["spendingCategoryRollup"],
        message: "A root roll-up needs a Spending Category row or column",
      });
    }
    if (
      input.comparison === "previousPeriod" &&
      (!input.filters.dateFrom || !input.filters.dateTo)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["comparison"],
        message: "Previous-period comparison requires a bounded date range",
      });
    }
    if (
      input.comparison === "previousPeriod" &&
      (input.rowDimension === "month" || input.columnDimension === "month")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["comparison"],
        message: "Previous-period comparison is unavailable with a Month axis",
      });
    }
  });
export type ExpenseAnalyzeInput = z.infer<typeof expenseAnalyzeInput>;

const expenseAnalyzeAggregate = z.object({
  ...expenseAggregateFields,
  unpricedCount: z.number().int().nonnegative().default(0),
  /** The part of `net` whose spending category is only a saved AI suggestion.
   * Present only when some is, and only on a spending-category axis. */
  suggestedNet: money.optional(),
});
export type ExpenseAnalyzeAggregate = z.infer<typeof expenseAnalyzeAggregate>;

const expenseAnalyzeBucket = z.object({
  key: z.string(),
  label: z.string(),
  /** The bucket record's emoji (a category or project); null otherwise. */
  emoji: z.string().nullable(),
  filter: z.record(z.string(), z.string()),
});
export type ExpenseAnalyzeBucket = z.infer<typeof expenseAnalyzeBucket>;

const expenseAnalyzeCell = z.object({
  rowKey: z.string(),
  columnKey: z.string().nullable(),
  current: expenseAnalyzeAggregate,
  previous: expenseAnalyzeAggregate.nullable(),
});

const expenseAnalyzeComparisonOutput = z.object({
  mode: expenseAnalyzeComparisonSchema,
  previousRange: z
    .object({ dateFrom: plainDate, dateTo: plainDate })
    .nullable(),
});

const expenseAnalyzeValuePair = z.object({
  current: expenseAnalyzeAggregate,
  previous: expenseAnalyzeAggregate.nullable(),
});

const expenseAnalyzeReadyOut = z.object({
  status: z.literal("ready"),
  rowDimension: expenseAnalyzeRowDimensionSchema,
  columnDimension: expenseAnalyzeColumnDimensionSchema.nullable(),
  comparison: expenseAnalyzeComparisonOutput,
  rows: z.array(expenseAnalyzeBucket),
  columns: z.array(expenseAnalyzeBucket),
  cells: z.array(expenseAnalyzeCell),
  totals: z.object({
    scope: expenseAnalyzeValuePair,
    grid: expenseAnalyzeValuePair,
  }),
  reconciliation: z.object({
    tail: expenseAnalyzeValuePair,
    causes: z.object({
      unallocated: expenseAnalyzeValuePair,
      unattributedProject: expenseAnalyzeValuePair,
      unattributedVendor: expenseAnalyzeValuePair,
    }),
  }),
});
export type ExpenseAnalyzeReadyOut = z.infer<typeof expenseAnalyzeReadyOut>;

export const EXPENSE_ANALYZE_ROW_LIMIT = 200;
export const EXPENSE_ANALYZE_MONTH_COLUMN_LIMIT = 24;
export const EXPENSE_ANALYZE_CELL_LIMIT = 1_000;

const expenseAnalyzeTooLargeOut = z.object({
  status: z.literal("too_large"),
  reason: z.enum(["row_limit", "month_column_limit", "cell_limit"]),
  limit: z.number().int().positive(),
  observedAtLeast: z.number().int().nonnegative(),
});

export const expenseAnalyzeOut = z.discriminatedUnion("status", [
  expenseAnalyzeReadyOut,
  expenseAnalyzeTooLargeOut,
]);
export type ExpenseAnalyzeOut = z.infer<typeof expenseAnalyzeOut>;

/** Ledger URL search params selecting a node's or path's rows. */
const expenseFlowLedgerFilter = z.record(z.string(), z.string());

const expenseFlowSankeyNode = z.object({
  id: z.string(),
  column: z.enum(["funder", "project", "spendingCategory"]),
  label: z.string(),
  /** The project's or root Spending Category's emoji; null otherwise. */
  emoji: z.string().nullable(),
  /** Null for a grouped bucket (Other projects / Other categories, a funder). */
  filter: expenseFlowLedgerFilter.nullable(),
  /** The part of a category node's drawn flow that is only a saved AI suggestion. */
  suggestedNet: money.optional(),
});
export type ExpenseFlowSankeyNode = z.infer<typeof expenseFlowSankeyNode>;

const expenseFlowSankeyLink = z.object({
  source: z.string(),
  target: z.string(),
  value: money,
  filter: expenseFlowLedgerFilter.nullable(),
});
export type ExpenseFlowSankeyLink = z.infer<typeof expenseFlowSankeyLink>;

const expenseFlowSankeyPath = z.object({
  funder: z.string(),
  project: z.string(),
  category: z.string(),
  net: money,
});

/**
 * Funder → project bucket → root Spending Category over the analytics
 * filters. Money is net per full path; links carry only positive paths, so
 * every node's inflow equals its outflow, and `totals.linked +
 * totals.nonPositive = totals.net`, the filtered net.
 */
export const expenseFlowSankeyInput = expenseFiltersSchema.extend({
  attributionRole: contributionRole.optional(),
  attributionParties: z.array(z.string().min(1)).min(1).max(32).optional(),
  effectiveHouseholdSplit: z.boolean().optional(),
});
export type ExpenseFlowSankeyInput = z.infer<typeof expenseFlowSankeyInput>;

export const expenseFlowSankeyOut = z.object({
  nodes: z.array(expenseFlowSankeyNode),
  links: z.array(expenseFlowSankeyLink),
  /** Paths netting to zero or below; node ids name their buckets. */
  nonPositivePaths: z.array(expenseFlowSankeyPath),
  totals: z.object({ net: money, linked: money, nonPositive: money }),
});
export type ExpenseFlowSankeyOut = z.infer<typeof expenseFlowSankeyOut>;

const expenseFacetIdSchema = z.enum([
  "costType",
  "lineKind",
  "lineBasis",
  "trade",
  "future",
  "project",
  "productPresence",
  "vendor",
  "orderIdPresence",
]);

export const expenseFacetCountsInput = z.object({
  filters: expenseFiltersSchema,
  facetIds: z.array(expenseFacetIdSchema).min(1).max(9),
});
export type ExpenseFacetCountsInput = z.infer<typeof expenseFacetCountsInput>;

export const expenseFacetCountsOut = z.object({
  facets: z.array(
    z.object({
      id: expenseFacetIdSchema,
      options: z.array(
        z.object({
          value: z.string(),
          label: z.string().nullable(),
          count: z.number().int().nonnegative(),
        }),
      ),
    }),
  ),
});
export type ExpenseFacetCountsOut = z.infer<typeof expenseFacetCountsOut>;

/**
 * The household's sales-tax rate, 8.625%.
 *
 * Used **only to LABEL** a candidate, never to match one — see `taxRate` on
 * `expenseMatchInput`. Lives here rather than beside `RECONCILIATION_TOLERANCE`
 * in ./purchase because that module imports from this one.
 */
const HOUSE_TAX_RATE = 0.08625;

/**
 * The standing bucket for spend that is life rather than project work —
 * groceries, shampoo, dog treats. It exists so `projectId IS NULL` carries
 * exactly one meaning ("not yet triaged") instead of two, which is what let
 * the Unassigned view finally converge.
 *
 * A literal shortcode rather than a settings row: `appSettings` has no reader,
 * and resolving by `name` would let a rename silently disable the import-time
 * default. Note the shortcode alphabet excludes O/I/L/0/1, so `PRJ-HOME` and
 * `PRJ-HOUS` are both unparseable.
 */
export { HOUSEHOLD_PROJECT_SHORTCODE } from "./project-fields";

const MATCH_TOLERANCE_LOW = 0.1;
const MATCH_TOLERANCE_HIGH = 0.15;
const MATCH_AMOUNT_FLOOR = 1.0;
export const EXPENSE_MATCH_MAX_ROWS = 200;
export const EXPENSE_MATCH_DEFAULT_DAY_WINDOW = 30;

const expenseMatchRow = z.object({
  key: z.string().min(1),
  date: plainDate,
  /**
   * Signed dollars. A refund or sale is NEGATIVE, and the amount window is
   * computed on the signed value — see `expenseMatchInput`.
   */
  amount: z.number(),
  label: z.string().optional(),
  orderId: z.string().optional(),
  vendor: z.string().optional(),
});

export const expenseMatchInput = z.object({
  rows: z.array(expenseMatchRow).min(1).max(EXPENSE_MATCH_MAX_ROWS),
  dayWindow: z
    .number()
    .int()
    .min(0)
    .max(365)
    .default(EXPENSE_MATCH_DEFAULT_DAY_WINDOW),
  amountToleranceLow: z.number().min(0).max(1).default(MATCH_TOLERANCE_LOW),
  amountToleranceHigh: z.number().min(0).max(1).default(MATCH_TOLERANCE_HIGH),
  /**
   * Absolute dollar floor on the window: the half-width is
   * `max(relative, floor)`.
   *
   * Load-bearing, not cosmetic. Tolerances must be relative (+/-$0.25 is sensible
   * at $200 and meaningless at $1), but a purely relative band collapses to
   * nothing at small amounts — which is how a $0.93 order false-matched a $1.00
   * ledger row and had to be reverted.
   */
  amountFloor: z.number().min(0).default(MATCH_AMOUNT_FLOOR),
  /**
   * **Labeling only. Never a matching mechanism.**
   *
   * Classifies each candidate's `cost / amount` ratio as
   * `exact` | `plus_tax` | `pre_tax` | `other`. Matching uses one wide window
   * instead, because tax is MULTIPLICATIVE while fees are ADDITIVE and no single
   * band catches both — so a residual of exactly `9.99` surfaces as a plain
   * number a human recognizes as shipping, where a discrete
   * `cost x 1.08625`-style hypothesis would have silently rejected it.
   */
  taxRate: z.number().min(0).max(1).default(HOUSE_TAX_RATE),
  maxCandidatesPerRow: z.number().int().min(1).max(50).default(10),
});
export type ExpenseMatchOptions = z.output<typeof expenseMatchInput>;

export const expenseMatchedOn = z.enum(["order_id", "amount_date"]);

const expenseMatchRatioLabel = z.enum([
  "exact",
  "plus_tax",
  "pre_tax",
  "other",
]);
export type ExpenseMatchRatioLabel = z.infer<typeof expenseMatchRatioLabel>;

const rawExpenseMatchPurchaseContext = z.object({
  id: purchaseShortcode,
  vendorName: z.string().nullable(),
  orderId: z.string().nullable(),
  expenseCount: z.number().int(),
  expenseTotal: money,
  statedTotal: moneyNullable,
  financialReconciliation: financialReconciliationSummary,
});
export const expenseMatchPurchaseContext = withFieldEnvelopes(
  rawExpenseMatchPurchaseContext.extend({
    observation: rawExpenseMatchPurchaseContext.pick({
      expenseCount: true,
      expenseTotal: true,
      financialReconciliation: true,
    }),
  }),
  {
    expenseCount: purchaseFieldEnvelopeFields.expenseCount,
    expenseTotal: purchaseFieldEnvelopeFields.expenseTotal,
    financialReconciliation:
      purchaseFieldEnvelopeFields.financialReconciliation,
  },
  purchasePublicReadFields,
);

const expenseMatchCandidate = z.object({
  expenseId: expenseShortcode,
  name: z.string(),
  cost: moneyNullable,
  date: plainDate,
  future: z.boolean(),
  notes: z.string().nullable(),
  vendorName: z.string().nullable(),
  orderId: z.string().nullable(),
  projectName: z.string().nullable(),
  productName: z.string().nullable(),
  productId: productShortcode.nullable(),
  purchase: expenseMatchPurchaseContext.nullable(),
  matchedOn: expenseMatchedOn,
  /**
   * Does this row's vendor agree with the one on the export line?
   *
   * `null` = nothing to compare (the export line carried no vendor, or the
   * Expense has no Purchase) — unknown, NOT clean. `false` is a real conflict.
   *
   * Load-bearing on an `order_id` hit: an order id is only unique WITHIN a
   * vendor (`Purchase_vendorId_orderId_key`), so a short id can collide across
   * retailers. A conflicting order-id hit is demoted below every amount+date
   * candidate rather than keeping the top slot it would otherwise take.
   */
  vendorMatch: z.boolean().nullable(),
  dayDelta: z.number().int().nullable(),
  amountDelta: z.number().nullable(),
  ratio: z.number().nullable(),
  ratioLabel: expenseMatchRatioLabel,
  /**
   * Shared non-stopword tokens between the export label and the ledger name.
   * A GRADING signal only — never a filter. Zero overlap is common on true
   * matches, because this ledger names the thing rather than the product.
   */
  tokenOverlap: z.number().int(),
});

export const expenseMatchOut = z.object({
  matches: z.array(
    z.object({
      key: z.string(),
      candidates: z.array(expenseMatchCandidate),
    }),
  ),
  unmatched: z.array(z.string()),
  summary: z.object({
    rowsIn: z.number().int(),
    rowsWithCandidates: z.number().int(),
    exactOrderIdHits: z.number().int(),
  }),
});
const rawExpenseMatchCandidate = expenseMatchCandidate.extend({
  purchase: rawExpenseMatchPurchaseContext.nullable(),
});
export type RawExpenseMatchCandidate = z.infer<typeof rawExpenseMatchCandidate>;
const rawExpenseMatchOut = expenseMatchOut.extend({
  matches: z.array(
    z.object({
      key: z.string(),
      candidates: z.array(rawExpenseMatchCandidate),
    }),
  ),
});
export type RawExpenseMatchOut = z.infer<typeof rawExpenseMatchOut>;

export const projectResourceProjectInput = z.object({
  projectId: projectShortcode,
});

export const productProjectUsesInput = z.object({
  productId: productShortcode,
});

// Move a product's project-use history onto another product. Distinct from
// attach+detach because those two are separable, and a detach without its
// matching attach silently discards the history — which is the failure mode
// this exists to make unreachable.
export const repointProjectUsesInput = z.object({
  fromProductId: productShortcode,
  toProductId: productShortcode,
  projectIds: z.array(projectShortcode).min(1).max(100).optional(),
});

export const repointProjectUsesOut = z.object({
  repointed: z.number().int().nonnegative(),
  // Uses the destination already recorded on the same project, so the source's
  // row was dropped rather than moved. Not an error — the history is intact.
  alreadyPresent: z.number().int().nonnegative(),
});

export const reusableResourceCategory = z.enum(["tools", "software"]);
export type ReusableResourceCategory = z.infer<typeof reusableResourceCategory>;

const projectSharedWindowOut = z
  .object({
    startDate: plainDate,
    endDate: plainDate,
    netCost: money,
  })
  .meta({ id: "ProjectSharedWindowOut" });
export type ProjectSharedWindowOut = z.infer<typeof projectSharedWindowOut>;

const projectResourceEconomicsFields = {
  projectUseCount: z.number().int().nonnegative(),
  netLifetimeCost: money,
  costPerProjectUse: moneyNullable,
  grossLifetimeAcquisitionCost: positiveMoneyNullable,
};

// Suggested tools require known acquisition cost; an attached resource may have unknown cost.
const projectToolEconomicsFields = {
  ...projectResourceEconomicsFields,
  grossLifetimeAcquisitionCost: positiveMoney,
};

/** Bounded live Product fields shared by tool reports; economics remain report metrics. */
const projectResourceIdentity = withFieldEnvelopes(
  rawToolProductIdentity,
  { brandName: productFieldEnvelopeFields.brandName },
  productPublicReadFields,
);
const toolProjectFields = withFieldEnvelopes(
  z.object({
    emoji: z.string().nullable(),
    kind: projectKindSchema.nullable(),
  }),
  {
    emoji: projectFieldEnvelopeFields.emoji,
    kind: projectFieldEnvelopeFields.kind,
  },
  projectPublicReadFields,
).shape.fields;

export const projectResourceOut = projectResourceIdentity.extend({
  category: reusableResourceCategory,
  coverImageUrl: z.url().nullable(),
  attachedAt: dateTime,
  projectPurchaseCost: positiveMoneyNullable,
  sharedWindow: projectSharedWindowOut.nullable(),
  ...projectResourceEconomicsFields,
});
export type ProjectResourceOut = z.infer<typeof projectResourceOut>;

const projectToolSuggestionLane = z.enum(["purchased_here", "trade_match"]);

export const projectToolSuggestionOut = projectResourceIdentity.extend({
  coverImageUrl: z.url().nullable(),
  lane: projectToolSuggestionLane,
  matchedTrade: tradeSchema.nullable(),
  reasons: z.array(z.string()).min(1),
  isInventoried: z.boolean(),
  // This lane only emits rows with purchase evidence, so the cost is required.
  projectPurchaseCost: positiveMoney,
  matchingExpenseCount: z.number().int().nonnegative(),
  ...projectToolEconomicsFields,
});
export type ProjectToolSuggestionOut = z.infer<typeof projectToolSuggestionOut>;

export const projectToolSuggestionsOut = z.object({
  items: z.array(projectToolSuggestionOut),
  purchasedHereCount: z.number().int().nonnegative(),
  tradeMatchCount: z.number().int().nonnegative(),
  /**
   * Tools the `trade_match` lane dropped ONLY because we did not own them while
   * this project ran — acquired after it ended, or disposed of before it
   * started. Disclosed rather than silently omitted: a lane that quietly
   * shrinks reads as "there is nothing else to suggest", which is the opposite
   * of the truth for an old project (on production, 80-99% of the inventoried
   * tool shelf postdates a pre-2023 project).
   */
  timelineConflicts: z.object({
    count: z.number().int().nonnegative(),
  }),
  unlinkedExpensivePurchases: z.object({
    count: z.number().int().nonnegative(),
    grossCost: positiveMoney,
  }),
});
export type ProjectToolSuggestionsOut = z.infer<
  typeof projectToolSuggestionsOut
>;

export const productProjectUsesOut = projectResourceIdentity.extend({
  // This is the Product's *current* category. A historical `projectTool`
  // remains readable after recategorization, but is no longer editable unless
  // it is currently tools or software.
  category: z.string().nullable(),
  canEdit: z.boolean(),
  ...projectResourceEconomicsFields,
  projects: z.array(
    z.object({
      projectId: projectShortcode,
      projectName: z.string(),
      status: projectStatusSchema,
      fields: toolProjectFields.pick({ kind: true }),
      projectPurchaseCost: positiveMoneyNullable,
      sharedWindow: projectSharedWindowOut.nullable(),
      attachedAt: dateTime,
    }),
  ),
});
export type ProductProjectUsesOut = z.infer<typeof productProjectUsesOut>;

/**
 * Shared scope filters for both dashboard endpoints. Empty/omitted
 * `statusScope` means **no status condition** — all four statuses, not just
 * the live ones. Each value list has an `*Exclude` ("is not") side; a project
 * with no value (no kind, no locations, no completion year) stays under an
 * exclusion, as it does under a generated Exclude key.
 *
 * A date window (`dateFrom`/`dateTo`) matches a project whose explicit
 * `startDate`/`endDate` override overlaps it **or** which owns a dated task or
 * expense inside it — so a project with both override columns null is no
 * longer dropped on that basis alone. Only a project with neither an override
 * nor any dated content of its own falls out, and exactly those are counted as
 * `hiddenByDate.projects`. Non-recursive: a parent matches on its own content,
 * not its children's (see repo/project/dashboard-shared.ts).
 */
const projectDashboardFilterFields = {
  ...valueListFilterFields(
    "statusScope",
    z.array(projectStatusSchema).optional(),
  ),
  ...valueListFilterFields("kinds", z.array(projectKindSchema).optional()),
  ...valueListFilterFields("locations", z.array(z.string()).optional()),
  search: z.string().optional(),
  ...dateRangeFields("date"),
  ...valueListFilterFields(
    "completionYear",
    z.array(completionYearValue).optional(),
  ),
};
export const projectDashboardFiltersSchema = z.object(
  projectDashboardFilterFields,
);
export type ProjectDashboardFilters = z.infer<
  typeof projectDashboardFiltersSchema
>;

export type ProjectDashboardSummaryInput = ProjectDashboardFilters;

export type ProjectPortfolioAnalyticsInput = ProjectDashboardFilters;

const projectAttentionTypeValues = [
  "overdue_task",
  "stalled_project",
  "missing_budget",
  // A finished project whose recorded subtree spend is far below its own
  // estimate: spend landed elsewhere or the estimate was wrong. Diagnostic
  // only; it never scales a forecast.
  "spend_below_estimate",
  "past_due_planned_expense",
  "unclassified_expense",
  "blocked_work",
  // A manual startDate/endDate override that now hides real work — the derived
  // window (tasks, expenses, sub-projects) falls OUTSIDE it. Only fires when
  // the override is too narrow; a deliberately wider one is intent, not drift.
  "date_window_drift",
] as const;
const projectAttentionTypeSchema = z.enum(projectAttentionTypeValues);
export type ProjectAttentionType = z.infer<typeof projectAttentionTypeSchema>;

/**
 * Per-rule measurements. Each rule reports the numbers it actually tested, so
 * the UI can lay out "name, then labeled evidence" and format dates and money
 * with the household's own helpers. Before this existed, the only place a
 * measurement survived was inside `description`, which meant the client could
 * neither re-format it nor separate it from the entity's name.
 *
 * Day counts are computed SERVER-side on purpose. "Today" here is
 * `householdLocalDate()` in the household's timezone; a browser in another zone
 * recomputing the difference would disagree with the rule that selected the row.
 */
const attentionFacts = {
  overdue_task: z.object({
    due: plainDate,
    daysOverdue: z.number().int().positive(),
  }),
  stalled_project: z.object({
    lastActivity: plainDate,
    daysSinceActivity: z.number().int().nonnegative(),
    thresholdDays: z.number().int().positive(),
  }),
  missing_budget: z.object({
    spend: money,
    actualSpend: money,
    committedSpend: money,
  }),
  spend_below_estimate: z.object({
    costEstimate: money,
    actualSpend: money,
    thresholdPercent: z.number().positive(),
  }),
  past_due_planned_expense: z.object({
    plannedFor: plainDate,
    daysPastDue: z.number().int().positive(),
    cost: moneyNullable,
  }),
  unclassified_expense: z.object({
    date: plainDate.nullable(),
  }),
  blocked_work: z.object({
    blockedTasks: z.number().int().positive(),
  }),
  date_window_drift: z.object({
    side: z.enum(["start", "end"]),
    override: plainDate,
    derived: plainDate,
    daysHidden: z.number().int().positive(),
  }),
} as const satisfies Record<ProjectAttentionType, z.ZodType>;

/**
 * Fields every attention row carries, whatever rule produced it. A private field
 * map rather than a base schema: it is spread into each union member below, so
 * consumers that only read identity/severity/link stay untouched by the union.
 */
const projectAttentionItemFields = {
  /**
   * Stable unique identity for this row — the React key both renderers use.
   *
   * `(type, entityId)` is NOT unique and can't be: `date_window_drift` checks
   * the start and end overrides independently, so a project narrowed on both
   * sides legitimately produces two rows for the same project under the same
   * rule. Keying on type+entityId collided there, and React's duplicate-key
   * behavior is explicitly unsupported — rows could be dropped, so the section
   * badge stopped matching what rendered. Rules that can emit more than one row
   * per entity append a discriminator (see `attentionKey`).
   */
  key: z.string(),
  severity: z.enum(["info", "warning", "critical"]),
  name: z.string(),
  /**
   * One-sentence rendering of `name` + `facts`, for prose consumers (MCP
   * `entity_read.house_status`, `activity_read.report`). Produced ONLY by
   * {@link describeAttentionItem} — never hand-written at a rule site, which is
   * how the two builders drifted apart in the first place.
   */
  description: z.string(),
  entityKind: z.enum(["project", "task", "expense"]),
  entityId: anyShortcodeSchema(["project", "task", "expense"] satisfies [
    ShortcodeEntity,
    ...ShortcodeEntity[],
  ]),
  date: plainDate.nullable(),
  amount: z.number().nullable(),
  href: z.string().describe("Direct link to the corrective view"),
  /** The project a task or expense row belongs to; absent on project rows. */
  parentProject: z
    .object({ id: projectShortcode, name: z.string() })
    .optional(),
} as const;

/**
 * One member of the union: the shared fields, tagged with its rule and carrying
 * that rule's measurements. Written as a generic helper so `type` and `facts`
 * cannot disagree — passing a `type` selects its own `facts` schema by
 * construction.
 */
const attentionMember = <T extends ProjectAttentionType>(type: T) =>
  z.object({
    ...projectAttentionItemFields,
    type: z.literal(type),
    facts: attentionFacts[type],
  });

/**
 * One Needs Attention row, discriminated on `type` so `facts` narrows with it.
 * `facts` deliberately carries no discriminator of its own: a second tag would
 * have to be kept in sync with `type`, which is the exact class of drift this
 * union exists to make impossible.
 *
 * The members are listed rather than mapped from `projectAttentionTypeValues`
 * because `z.discriminatedUnion` infers from a literal tuple — a `.map()` erases
 * the per-member types. `attentionUnionIsExhaustive` below restores the
 * guarantee that every rule appears.
 */
export const projectAttentionItemSchema = z.discriminatedUnion("type", [
  attentionMember("overdue_task"),
  attentionMember("stalled_project"),
  attentionMember("missing_budget"),
  attentionMember("spend_below_estimate"),
  attentionMember("past_due_planned_expense"),
  attentionMember("unclassified_expense"),
  attentionMember("blocked_work"),
  attentionMember("date_window_drift"),
]);

export type ProjectAttentionItem = z.infer<typeof projectAttentionItemSchema>;

export const projectAttentionReport = z.object({
  items: z.array(projectAttentionItemSchema),
  incompleteProjectIds: z.array(projectShortcode),
});
export type ProjectAttentionReport = z.infer<typeof projectAttentionReport>;

const assertExhaustiveAttention = (ok: true) => ok;
assertExhaustiveAttention(
  true satisfies ProjectAttentionType extends ProjectAttentionItem["type"]
    ? true
    : [
        "missing attentionMember for",
        Exclude<ProjectAttentionType, ProjectAttentionItem["type"]>,
      ],
);

type DistributivePick<T, K extends keyof T> = T extends unknown
  ? Pick<T, K>
  : never;

export type ProjectAttentionDescribable = DistributivePick<
  ProjectAttentionItem,
  "name" | "type" | "facts"
>;

/**
 * The ONE wording source for an attention row's sentence. Every prose consumer
 * (MCP `entity_read.house_status`, `activity_read.report`) reads `description`, which is only
 * ever produced here.
 *
 * Deliberately UNFORMATTED — ISO dates and whole dollars. Its readers are
 * agents, for whom `2022-06-05` is unambiguous and parseable while `Jun 5` is
 * neither; and this package carries no date-fns or display-locale dependency by
 * design. The UI formats from `facts` instead, which is why a card can show
 * "Jun 5, 2022" while the same row's sentence stays machine-readable.
 */
export const describeAttentionItem = (
  item: ProjectAttentionDescribable,
): string => {
  const name = `"${item.name}"`;
  switch (item.type) {
    case "overdue_task":
      return `${name} was due ${item.facts.due} and is still open`;
    case "stalled_project":
      return `${name} has had no project, task, or expense activity in ${item.facts.thresholdDays}+ days`;
    case "missing_budget":
      return `${name} has $${item.facts.spend.toFixed(0)} in spend but no budget estimate`;
    case "spend_below_estimate":
      return `${name} is done with $${item.facts.actualSpend.toFixed(0)} recorded against a $${item.facts.costEstimate.toFixed(0)} estimate (under ${item.facts.thresholdPercent}%): spend was recorded elsewhere or the estimate is wrong`;
    case "past_due_planned_expense":
      return `${name} was planned for ${item.facts.plannedFor} but hasn't been logged as spent`;
    case "unclassified_expense":
      return `${name} has no trade or cost recorded`;
    case "blocked_work": {
      const n = item.facts.blockedTasks;
      return `${name} has ${countLabel(n, "blocked task")} and no unblocked next action`;
    }
    case "date_window_drift":
      return item.facts.side === "start"
        ? `${name} start date ${item.facts.override} is after the earliest dated work (${item.facts.derived})`
        : `${name} end date ${item.facts.override} is before the latest dated work (${item.facts.derived})`;
    default: {
      const exhaustive: never = item;
      throw new Error(`Unhandled attention type: ${String(exhaustive)}`);
    }
  }
};

const projectTaskStatusBreakdown = z.object({
  projectId: projectShortcode,
  notStarted: z.number().int(),
  later: z.number().int(),
  inProgress: z.number().int(),
  blocked: z.number().int(),
  done: z.number().int(),
});
export type ProjectTaskStatusBreakdown = z.infer<
  typeof projectTaskStatusBreakdown
>;

const projectFilterOptionsOut = z.object({
  kinds: z.array(projectKindSchema),
  locations: z.array(z.string()),
  completionYears: z.array(z.string()),
  years: z.array(z.string()),
});

export const projectDashboardSummaryOut = z.object({
  summary: z.object({
    activeProjectCount: z.number().int(),
    openTaskCount: z.number().int(),
    actualSpend: money,
    committedSpend: money,
    /**
     * Sum of inclusive budgets over disjoint project scopes. An estimate
     * covers the projects beneath it. Uncovered branches are described by
     * estimateCoverage, and a scope with no estimates has a null total.
     */
    estimateTotal: moneyNullable,
    /** Total if every upper estimate is reached; null when none is recorded. */
    estimateUpperTotal: moneyNullable,
    /** Expenses in scope with no recorded cost, counted in no money figure. */
    unpricedExpenseCount: z.number().int().nonnegative(),
    estimateCoverage: z.object({
      /** Includes descendants covered by an inclusive parent estimate. */
      projectsWithEstimate: z.number().int(),
      projectsInScope: z.number().int(),
    }),
    forwardCommittedSpend: z.object({
      in30Days: z.number(),
      in60Days: z.number(),
      in90Days: z.number(),
    }),
  }),
  projects: z.array(projectOut),
  taskStatusByProject: z.array(projectTaskStatusBreakdown),
  nextTasks: z.array(taskOut),
  attention: z.array(projectAttentionItemSchema),
  attentionIncompleteProjectIds: z.array(projectShortcode),
  filterOptions: projectFilterOptionsOut,
  hiddenByDate: z.object({
    projects: z.number().int(),
    tasks: z.number().int(),
    expenses: z.number().int(),
  }),
  completedCount: z.number().int(),
});

export const projectPortfolioAnalyticsOut = z.object({
  costVsEstimate: z.array(
    z.object({
      projectId: projectShortcode,
      projectName: z.string(),
      actual: money,
      committed: money,
      estimate: moneyNullable,
      estimateUpper: moneyNullable,
      /** Refunds and price adjustments already received, positive magnitude. */
      credits: money,
      /**
       * Estimate less net spend, as the project's own budget shows it. Null
       * when part of the subtree has no budget or an expense is unpriced.
       */
      budgetBalance: moneyNullable,
      unpricedExpenseCount: z.number().int().nonnegative(),
      /** Net spend priced from an estimated exchange rate, already inside the totals. */
      rateEstimatedSpend: money,
      /**
       * Whether this row's parent is absent from the same scope. Every row is a
       * SUBTREE rollup, so a portfolio total must sum only the roots — adding a
       * parent and its in-scope child counts the child twice.
       */
      isScopeRoot: z.boolean(),
    }),
  ),
  spendingByProject: z.array(
    z.object({
      projectId: projectShortcode,
      projectName: z.string(),
      spend: money,
    }),
  ),
  monthlySpend: z.array(expenseMonthlyAggregate),
  plannedVsActual: z.array(
    z.object({ month: z.string(), planned: money, actual: money }),
  ),
  tradeActivity: z.array(expenseTradeAggregate),
  taskHeatmap: z.array(
    z.object({
      projectId: projectShortcode,
      projectName: z.string(),
      openTaskCount: z.number().int(),
    }),
  ),
});
export type ProjectPortfolioAnalyticsOut = z.infer<
  typeof projectPortfolioAnalyticsOut
>;

export type BlockedTaskOut = z.infer<typeof blockedTaskOut>;

export type ActionableTasksOut = z.infer<typeof actionableTasksOut>;

export type ProjectDashboardSummaryOut = z.infer<
  typeof projectDashboardSummaryOut
>;
