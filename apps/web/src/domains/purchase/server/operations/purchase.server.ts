import { SETTLEMENT_CANDIDATE_LIMIT } from "@cubby/schemas/financial-transaction";
import {
  type linkExpensesToPurchaseInput,
  type splitExpenseInput,
} from "@cubby/schemas/purchase";
import type { RawPurchaseOut } from "@cubby/schemas/purchase-raw-read";

import { recomputeRecipesForPriceAffectedProducts } from "~/domains/expense/server/repo/price-affected-recipes";
import { expenseLineRoleClassifier } from "~/domains/expense/server/service/expense-line-role";
import { searchProducts } from "~/domains/product/server/operations/product.server";
import { purchaseContract } from "~/domains/purchase/purchase.contract";
import { readNoPaymentFound } from "~/domains/purchase/server/repo/no-payment-found";
import {
  readPurchase as readPurchaseByCode,
  linkExpensesToPurchase,
  reclassifyPurchaseDocument,
  splitExpense,
} from "~/domains/purchase/server/repo/purchase";
import {
  checkLinkExpensesFor,
  checkSplitFor,
  explicitlyAttachedProductIds,
  listLinkExpenseCandidates,
  loadSplitOriginal,
} from "~/domains/purchase/server/repo/purchase-finance-actions";
import {
  readPurchaseLinePeople,
  setPurchaseLinePerson,
  undoPurchaseLinePerson,
} from "~/domains/purchase/server/repo/purchase-line-people";
import {
  composeLinkProductCandidates,
  LINK_PRODUCT_LIMIT,
} from "~/domains/purchase/server/repo/purchase-link-draft";
import { checkSettlementAllocationDraft } from "~/domains/purchase/server/repo/purchase-settlement-allocation";
import {
  listPurchaseSettlementCandidates,
  readPurchaseSettlementCandidates,
} from "~/domains/purchase/server/repo/purchase-settlement-candidates";
import { composeSettlementReview } from "~/domains/purchase/server/repo/purchase-settlement-review";
import {
  loadSettlementTransaction,
  loadSettlementTransactions,
} from "~/domains/purchase/server/repo/purchase-settlement-transactions";
import { startSplitDraft } from "~/domains/purchase/server/repo/purchase-split-draft";
import { readPurchaseReceipt } from "~/domains/purchase/server/repo/report-purchase-receipt";
import { aiCallOwner } from "~/server/ai/policy/call-owner";
import { suggestSettlementMatch } from "~/server/ai/settlement-candidate-rank";
import { withTransactionDatabase } from "~/server/db/helpers/core";
import type { EntityKernelContext } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import { readPublicEntityRows } from "~/server/generic/derived/service/public-read";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

export function linkExpensesToPurchaseWorkflow(
  context: EntityKernelContext,
  input: typeof linkExpensesToPurchaseInput._output,
) {
  return withTransactionDatabase(context.db, async (transactionDb) => {
    const result = await linkExpensesToPurchase(
      transactionDb,
      input,
      context.actorContext,
    );
    await recordChange(transactionDb, {
      kind: "source",
      categories: ["expense"],
    });
    return result;
  });
}

export async function splitExpenseWorkflow(
  context: EntityKernelContext,
  input: typeof splitExpenseInput._output,
) {
  const split = await splitExpense(
    context.db,
    input,
    context.actorContext,
    expenseLineRoleClassifier(),
  );
  if (split.priceAffectedProductIds.length > 0) {
    await recomputeRecipesForPriceAffectedProducts(
      context.db,
      context.services.recipeCosting,
      split.priceAffectedProductIds,
      "purchase.split",
    );
  }
  return {
    items: split.items,
    conservation: split.conservation,
    splitId: split.splitId,
  };
}

async function readPurchase(context: EntityKernelContext, row: RawPurchaseOut) {
  return (
    await readPublicEntityRows({
      db: context.db,
      entity: "purchase",
      projection: "detail",
      rows: [row],
    })
  )[0]!;
}

async function readSplitExpenses(
  context: EntityKernelContext,
  rows: Awaited<ReturnType<typeof splitExpenseWorkflow>>["items"],
) {
  return readPublicEntityRows({
    db: context.db,
    entity: "expense",
    projection: "detail",
    rows,
  });
}

export const purchaseHandlers = implementOperationDomain(purchaseContract, {
  noPaymentFound: (context, input) => readNoPaymentFound(context.db, input),
  settlementCandidates: async (context, input) => {
    // The ranking's own Purchase facts: a full Purchase read hydrated its
    // whole detail projection for four fields.
    const { purchase, candidates } = await readPurchaseSettlementCandidates(
      context.db,
      input.purchaseId,
    );
    const transactions = await loadSettlementTransactions(
      context,
      candidates.map((candidate) => candidate.transactionId),
    );
    const ranked = candidates.map(({ transactionId, ...rank }) => ({
      ...rank,
      transaction: transactions.get(transactionId)!,
    }));
    const review = composeSettlementReview(
      {
        id: input.purchaseId,
        date: purchase.date,
        statedTotal: purchase.statedTotal,
        sourceCurrency: purchase.sourceCurrency,
        fxStatus: purchase.fxStatus,
      },
      ranked,
    );
    const publicTransactions = await readPublicEntityRows({
      db: context.db,
      entity: "financialTransaction",
      projection: "detail",
      rows: review.candidates.map((candidate) => candidate.transaction),
    });
    return {
      advisory: true as const,
      ...review,
      candidates: review.candidates.map((candidate, index) => ({
        ...candidate,
        transaction: publicTransactions[index]!,
      })),
    };
  },
  checkSettlementAllocation: async (context, input) => {
    const transaction = await loadSettlementTransaction(
      context,
      input.transactionId,
    );
    return checkSettlementAllocationDraft(
      input.allocations,
      transaction.amount,
      transaction.kind,
    );
  },
  suggestSettlementMatch: async (context, input) => {
    const purchase = await readPurchaseByCode(context.db, input.purchaseId);
    if (!purchase)
      throw createAppError("PURCHASE_NOT_FOUND", "Purchase not found");
    // Recomputed here, never taken from the client: the tie is a server fact.
    const ranks = await listPurchaseSettlementCandidates(
      context.db,
      input.purchaseId,
    );
    // Every candidate the model compares, read as one set up front; a sole
    // candidate costs no model call and so no read.
    const transactions =
      ranks.length < 2
        ? new Map()
        : await loadSettlementTransactions(
            context,
            ranks
              .slice(0, SETTLEMENT_CANDIDATE_LIMIT)
              .map((rank) => rank.transactionId),
          );
    return suggestSettlementMatch({
      subject: {
        vendorName: purchase.vendorName,
        date: purchase.date,
        statedTotal: purchase.statedTotal,
        orderId: purchase.orderId,
      },
      ranks,
      loadTransaction: async (id) =>
        transactions.get(id) ?? loadSettlementTransaction(context, id),
      openUsage: async () => ({
        db: context.db,
        ...aiCallOwner(context.actorContext),
        operation: "purchase.suggestSettlementMatch",
        entity: { entityKind: "purchase", entityId: input.purchaseId },
        cacheStatus: "none",
      }),
    });
  },
  link: async (context, input) =>
    readPurchase(context, await linkExpensesToPurchaseWorkflow(context, input)),
  split: async (context, input) =>
    readSplitExpenses(
      context,
      (await splitExpenseWorkflow(context, input)).items,
    ),
  splitStart: async (context, input) =>
    startSplitDraft(await loadSplitOriginal(context.db, input.expenseId)),
  checkSplit: (context, input) =>
    checkSplitFor(
      context.db,
      input,
      context.actorContext,
      expenseLineRoleClassifier(),
    ),
  linkExpenseCandidates: (context, input) =>
    listLinkExpenseCandidates(context.db, input),
  checkLinkExpenses: (context, input) =>
    checkLinkExpensesFor(context.db, input),
  linkProductCandidates: async (context, input) => {
    const attached = await explicitlyAttachedProductIds(
      context.db,
      input.purchaseId,
    );
    // Loaded on demand: the product search pulls in the semantic fallback.
    const found = await searchProducts(context, {
      filters: { nameFilter: input.search?.trim() || undefined },
      pagination: {
        pageIndex: 0,
        // Room for what is hidden, so attached products never shorten the page.
        pageSize: LINK_PRODUCT_LIMIT + attached.size,
      },
      sort: [{ orderBy: "name", direction: "asc" }],
    });
    return composeLinkProductCandidates(
      found.items,
      attached,
      LINK_PRODUCT_LIMIT,
    );
  },
  linePeople: async (context, input) =>
    readPurchaseLinePeople(
      context.db,
      await resolveOrThrow(context.db, "purchase", input.purchaseId),
    ),
  setLinePerson: async (context, input) =>
    setPurchaseLinePerson(
      context.db,
      await resolveOrThrow(context.db, "purchase", input.purchaseId),
      input,
      context.actorContext,
    ),
  undoLinePerson: async (context, input) =>
    undoPurchaseLinePerson(
      context.db,
      await resolveOrThrow(context.db, "purchase", input.purchaseId),
      input,
      context.actorContext,
    ),
  attachProducts: async (context, input) => {
    // The kernel's own relation write, so the link is audited and settled exactly as the
    // generic attach is.
    const result = await executeEntity(context, {
      action: "attach",
      entity: "purchase",
      relation: "products",
      id: input.purchaseId,
      items: input.productIds.map((id) => ({ id })),
    });
    if (!("relation" in result))
      throw new Error("Entity kernel returned the wrong attach result");
    return result.result;
  },
  splitWithDelta: async (context, input) => {
    const { items, conservation, splitId } = await splitExpenseWorkflow(
      context,
      input,
    );
    return {
      items: await readSplitExpenses(context, items),
      ...conservation,
      splitId,
    };
  },
  reclassifyDocument: async (context, input) =>
    readPurchase(
      context,
      await reclassifyPurchaseDocument(context.db, input, context.actorContext),
    ),
  receipt: (context, input) =>
    readPurchaseReceipt(context.db, input.purchaseId),
});
