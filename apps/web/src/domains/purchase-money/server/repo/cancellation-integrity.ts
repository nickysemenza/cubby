import type { PurchaseId } from "@cubby/schemas/identifiers";
import { and, inArray } from "drizzle-orm";
import { groupBy } from "es-toolkit";

import { notDeleted } from "~/server/db/helpers/predicates";
import {
  repositoryQueries,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { expense } from "~/server/db/schema";

import { hasCompleteCancellationOffsets } from "../policy/cancellation-offsets";

/** Batch only the cancelled purchases in the requested quality page. */
export async function brokenCancellationIds(
  db: RepositoryQueryInput,
  ids: PurchaseId[],
) {
  if (!ids.length) return new Set<PurchaseId>();
  const rows = await repositoryQueries(db)
    .select({
      id: expense.id,
      offsetsExpenseId: expense.offsetsExpenseId,
      purchaseId: expense.purchaseId,
      future: expense.future,
      economicRole: expense.economicRole,
      bookingTransactionCode: expense.bookingTransactionCode,
      lineKind: expense.lineKind,
      cost: expense.cost,
      productId: expense.productId,
      productQuantity: expense.productQuantity,
      productQuantityUnit: expense.productQuantityUnit,
    })
    .from(expense)
    .where(and(inArray(expense.purchaseId, ids), notDeleted(expense)));
  const grouped = groupBy(rows, (row) => row.purchaseId!);
  return new Set(
    ids.filter(
      (id) => grouped[id] && !hasCompleteCancellationOffsets(grouped[id]),
    ),
  );
}
