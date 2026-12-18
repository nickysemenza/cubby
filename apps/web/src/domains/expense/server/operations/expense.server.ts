import type { ActorContext } from "@cubby/schemas/context";
import {
  confirmInventoryExpenseBeneficiaryInput,
  expenseInventoryOwnershipContextInput,
} from "@cubby/schemas/inventory-ownership";
import {
  expenseMatchOut,
  expenseMatchPurchaseContext,
} from "@cubby/schemas/project";
import {
  expenseAnalyzeInput,
  expenseAnalyzeOut,
  expenseFacetCountsInput,
  expenseFacetCountsOut,
} from "@cubby/schemas/project";
import type { z } from "zod";

import { expenseContract } from "~/domains/expense/expense.contract";
import {
  expenseAnalytics,
  expenseMonthlySummary,
  expenseSpendSummary,
} from "~/domains/expense/server/repo/analytics";
import {
  buildExpenseAnalysisGrid,
  loadAnalysisBucketEmoji,
  loadExpenseAnalysisCauses,
  loadExpenseAnalysisPeriod,
  loadExpenseFacetCounts,
  previousExpenseFilters,
  readyExpenseAnalysisOutput,
} from "~/domains/expense/server/repo/analyze";
import { loadVendorAttributionDefaults } from "~/domains/expense/server/repo/attribution-defaults";
import { expenseChargeContextWorkflow } from "~/domains/expense/server/repo/charge-context";
import { expenseFlowSankey } from "~/domains/expense/server/repo/flow-sankey";
import {
  analyticsFilters,
  expenseScaffold,
  expenseAllocationScope,
} from "~/domains/expense/server/repo/lookup";
import { matchExpenses } from "~/domains/expense/server/repo/match";
import { loadEffectiveInventoryOwnershipById } from "~/domains/inventory/server/repo/ownership";
import { confirmInventoryExpenseBeneficiary } from "~/domains/inventory/server/repo/ownership-mutations";
import type { Database } from "~/server/db";
import { publicFieldEnvelopeBatch } from "~/server/generic/derived/repo/public-read";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { TraceNames, withTrace } from "~/server/observability/tracing";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export {
  expenseAnalyzeInput,
  expenseAnalyzeOut,
  expenseFacetCountsInput,
  expenseFacetCountsOut,
};

type TraceAttributes = Record<string, string | number | boolean | undefined>;
export const expenseAnalyzeTraceAttributes = (
  input: z.output<typeof expenseAnalyzeInput>,
  result?: z.output<typeof expenseAnalyzeOut>,
) => {
  const request = {
    "expense.analyze.shape": input.columnDimension ? "2d" : "1d",
    "expense.analyze.row_dimension": input.rowDimension,
    "expense.analyze.column_dimension": input.columnDimension ?? "none",
    "expense.analyze.comparison": input.comparison,
  } satisfies TraceAttributes;
  if (!result) return request;
  return result.status === "ready"
    ? {
        ...request,
        "expense.analyze.status": result.status,
        "expense.analyze.row_count": result.rows.length,
        "expense.analyze.column_count": result.columns.length,
        "expense.analyze.cell_count": result.cells.length,
      }
    : {
        ...request,
        "expense.analyze.status": result.status,
        "expense.analyze.limit_reason": result.reason,
        "expense.analyze.limit": result.limit,
        "expense.analyze.observed_at_least": result.observedAtLeast,
      };
};
export const expenseFacetTraceAttributes = (
  input: z.output<typeof expenseFacetCountsInput>,
  result?: z.output<typeof expenseFacetCountsOut>,
) => {
  const request = {
    "expense.facets.requested_ids": input.facetIds.join(","),
    "expense.facets.requested_count": input.facetIds.length,
  } satisfies TraceAttributes;
  if (!result) return request;
  return {
    ...request,
    "expense.facets.returned_count": result.facets.length,
    "expense.facets.option_count": result.facets.reduce(
      (total, facet) => total + facet.options.length,
      0,
    ),
  } satisfies TraceAttributes;
};

type ExpenseAnalyzeInput = z.output<typeof expenseAnalyzeInput>;
type ExpenseFacetCountsInput = z.output<typeof expenseFacetCountsInput>;

export function expenseAnalyzeWorkflow(
  db: Database,
  input: ExpenseAnalyzeInput,
) {
  return withTrace(TraceNames.service("expense", "analyze"), async (span) => {
    span.setAttributes(expenseAnalyzeTraceAttributes(input));
    const currentWhere = await expenseScaffold.prepareWhere(
      db,
      analyticsFilters(input.filters),
    );
    const comparison =
      input.comparison === "previousPeriod"
        ? previousExpenseFilters(input.filters)
        : null;
    const previousWhere = comparison
      ? await expenseScaffold.prepareWhere(
          db,
          analyticsFilters(comparison.filters),
        )
      : undefined;
    const projectScope = expenseAllocationScope(input.filters);
    const [currentPeriod, previousPeriod] = await Promise.all([
      loadExpenseAnalysisPeriod(
        db,
        currentWhere,
        currentWhere,
        input.rowDimension,
        input.columnDimension,
        projectScope,
        input.spendingCategoryRollup,
      ),
      comparison
        ? loadExpenseAnalysisPeriod(
            db,
            previousWhere,
            previousWhere,
            input.rowDimension,
            input.columnDimension,
            projectScope,
            input.spendingCategoryRollup,
          )
        : Promise.resolve(null),
    ]);
    const grid = buildExpenseAnalysisGrid(
      currentPeriod,
      previousPeriod,
      comparison,
      input.columnDimension,
      input.rowDimension,
    );
    let output: z.output<typeof expenseAnalyzeOut>;
    if (grid.limitResult !== null) {
      output = grid.limitResult;
    } else {
      const emoji = await loadAnalysisBucketEmoji(db, input, grid);
      const [currentCauses, previousCauses] = await Promise.all([
        loadExpenseAnalysisCauses(
          db,
          input,
          currentWhere,
          projectScope,
          currentPeriod.causes,
        ),
        comparison
          ? loadExpenseAnalysisCauses(
              db,
              input,
              previousWhere,
              projectScope,
              previousPeriod?.causes,
            )
          : Promise.resolve(null),
      ]);
      output = readyExpenseAnalysisOutput(
        input,
        comparison,
        currentPeriod,
        previousPeriod,
        grid,
        currentCauses,
        previousCauses,
        emoji,
      );
    }
    span.setAttributes(expenseAnalyzeTraceAttributes(input, output));
    return output;
  });
}

export function expenseFacetCountsWorkflow(
  db: Database,
  input: ExpenseFacetCountsInput,
) {
  return withTrace(
    TraceNames.service("expense", "facetCounts"),
    async (span) => {
      span.setAttributes(expenseFacetTraceAttributes(input));
      const output = await loadExpenseFacetCounts(db, input);
      span.setAttributes(expenseFacetTraceAttributes(input, output));
      return output;
    },
  );
}
async function expenseInventoryOwnershipContext(
  db: Database,
  input: z.output<typeof expenseInventoryOwnershipContextInput>,
) {
  const inventoryId = await resolveOrThrow(
    db,
    "inventory",
    input.inventoryEntryId,
  );
  const effectiveOwnership = await loadEffectiveInventoryOwnershipById(
    db,
    inventoryId,
  );
  if (!effectiveOwnership) {
    throw new Error("Resolved inventory entry disappeared");
  }
  return {
    inventoryEntryId: input.inventoryEntryId,
    effectiveOwnership,
    suggestedBeneficiaries: effectiveOwnership.effectiveOwner
      ? [{ partyId: effectiveOwnership.effectiveOwner.id, weight: 1 }]
      : [],
  };
}

async function confirmInventoryBeneficiary(
  context: { db: Database; actorContext: ActorContext },
  input: z.output<typeof confirmInventoryExpenseBeneficiaryInput>,
) {
  const [inventoryId, expenseId] = await Promise.all([
    resolveOrThrow(context.db, "inventory", input.inventoryEntryId),
    resolveOrThrow(context.db, "expense", input.expenseId),
  ]);
  const result = await confirmInventoryExpenseBeneficiary(
    context.db,
    inventoryId,
    expenseId,
    input.evidenceFingerprint,
    context.actorContext,
  );

  return { expenseId: input.expenseId, ...result };
}

export const expenseHandlers = implementOperationDomain(expenseContract, {
  analytics: (context, input) => expenseAnalytics(context.db, input),
  spendSummary: (context, input) => expenseSpendSummary(context.db, input),
  monthlySummary: (context, input) =>
    expenseMonthlySummary(context.db, input, { daily: true }),
  analyze: (context, input) => expenseAnalyzeWorkflow(context.db, input),
  flowSankey: (context, input) => expenseFlowSankey(context.db, input),
  facetCounts: (context, input) =>
    expenseFacetCountsWorkflow(context.db, input),
  chargeContext: async (context, input) => {
    const result = await expenseChargeContextWorkflow(context.db, input);
    if (!result) return null;
    return {
      ...result,
      siblings: await readPublicEntityRows({
        db: context.db,
        entity: "expense",
        projection: "detail",
        rows: result.siblings,
      }),
    };
  },
  inventoryOwnershipContext: (context, input) =>
    expenseInventoryOwnershipContext(context.db, input),
  vendorAttributionDefaults: (context, input) =>
    loadVendorAttributionDefaults(context.db, input.vendor),
  confirmInventoryBeneficiary: (context, input) =>
    confirmInventoryBeneficiary(context, input),
  match: async (context, input) => {
    const matched = await matchExpenses(context.db, input);
    const purchases = await publicFieldEnvelopeBatch({
      db: context.db,
      reads: matched.matches.flatMap((match) =>
        match.candidates.flatMap((candidate) =>
          candidate.purchase
            ? [
                {
                  entity: "purchase",
                  schema: expenseMatchPurchaseContext,
                  row: {
                    ...candidate.purchase,
                    observation: candidate.purchase,
                  },
                },
              ]
            : [],
        ),
      ),
    });
    return expenseMatchOut.parse({
      ...matched,
      matches: matched.matches.map((match) => ({
        ...match,
        candidates: match.candidates.map((candidate) => ({
          ...candidate,
          purchase: candidate.purchase ? purchases.shift() : null,
        })),
      })),
    });
  },
});
