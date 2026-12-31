import type { ProductId } from "@cubby/schemas/identifiers";
import { isServiceProductCategory } from "@cubby/schemas/product-category-fields";
import {
  classifyProductOnHand,
  productStockFacts,
  type ProductStockFacts,
} from "@cubby/schemas/product-read-fields";
import { and, eq, exists, sql } from "drizzle-orm";

import { resolveCategoryDecisionField } from "~/domains/inventory/server/repo/stock-tracking";
import { deriveProductQuantitySummary } from "~/domains/product/server/repo/quantity-summary";
import type { Database, DrizzleTransaction } from "~/server/db";
import { actualExpense } from "~/server/db/computed/expense-aggregate-sql";
import {
  categoryDecisionSql,
  categorySummarySql,
} from "~/server/db/computed/product-category-sql";
import {
  databaseForTransaction,
  isTransaction,
  unwrapDb,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { expense, product } from "~/server/db/schema";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";

import { ownershipExitExpensePredicate } from "./ownership";
import { loadProductOwnershipEvidenceBatch } from "./ownership-evidence";
import {
  EMPTY_QUANTITY_LEDGER,
  loadLiveProductInventoryAmounts,
  loadProductPlacementFacts,
  loadProductQuantityProjections,
} from "./quantity-ledger";
import { productStockContext } from "./stock-context";
import { partsAccountedKitsSql } from "./work-facts-sql";

/**
 * Current stock facts for a bounded page, read from authoritative Expense,
 * Inventory and Location rows so a member's own write shows at once. The
 * list predicates in work-facts-sql.ts are the SQL form of `workFacts`.
 */
export const loadProductStockFacts = async (
  db: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, ProductStockFacts>> => {
  if (ids.length === 0) return new Map();
  // Unlinked disposal Expenses are valid; EXISTS keeps membership boolean.
  const recordedDisposal = unwrapDb(db)
    .select({ id: expense.id })
    .from(expense)
    .where(
      and(
        eq(expense.productId, product.id),
        notDeleted(expense),
        actualExpense(),
        ownershipExitExpensePredicate(),
      ),
    );
  const rows = await unwrapDb(db)
    .select({
      id: product.id,
      stockTracked: product.stockTracked,
      accountedKits: sql<number | null>`${partsAccountedKitsSql(
        sql`${product.id}`,
      )}::double precision`,
      recordedDisposal: exists(recordedDisposal),
      category: categorySummarySql(sql`${product.categoryId}`),
      categoryStockTracking: categoryDecisionSql(
        "stockTracked",
        sql`${product.categoryId}`,
      ),
    })
    .from(product)
    // A tombstoned Product's detail still explains its last stock.
    .where(sql`${product.id} = ANY(${uuidArrayParam([...ids])})`);
  // Sequential: a transaction-bound client cannot run statements concurrently.
  const database = isTransaction(db) ? databaseForTransaction(db) : db;
  const rowIds = rows.map((row) => row.id);
  const placements = await loadProductPlacementFacts(database, rowIds);
  const projections = await loadProductQuantityProjections(database, rowIds);
  const ownership = await loadProductOwnershipEvidenceBatch(
    database,
    rows,
    projections,
  );
  const inventories = await loadLiveProductInventoryAmounts(db, rowIds);
  return new Map(
    rows.map((row) => {
      const ownershipEvidence = ownership.get(row.id);
      if (!ownershipEvidence)
        throw new Error("Product stock facts omitted an admitted row");
      const inventory = inventories.get(row.id) ?? [];
      const tracking = resolveCategoryDecisionField(
        row.stockTracked,
        row.categoryStockTracking,
        "product decision",
      ).value;
      const stockTracked =
        tracking === true ? true : tracking === false ? false : null;
      const service = isServiceProductCategory(row.category);
      const ledger =
        projections.get(row.id)?.quantityLedger ?? EMPTY_QUANTITY_LEDGER;
      const quantity = deriveProductQuantitySummary(inventory, ledger, service);
      const value = productStockFacts.parse({
        workFacts: {
          accountedKits: row.accountedKits,
          unknownAcquisition: ledger.unknownAcquisitionLines > 0,
          kitAccounting:
            quantity.onHandUnits !== null &&
            quantity.onHandUnits > 0 &&
            row.accountedKits !== null &&
            row.accountedKits > 0 &&
            quantity.onHandUnits + row.accountedKits > ledger.expectedQuantity,
          ownershipReconciliation:
            row.recordedDisposal &&
            quantity.onHandUnits !== null &&
            quantity.onHandUnits > 0 &&
            ledger.expectedQuantity <= 0 &&
            ledger.unknownAcquisitionLines === 0 &&
            ledger.measuredAcquisitionLines === 0,
          unknownQuantityLines:
            ledger.unknownAcquisitionLines + ledger.unknownExitLines > 0,
        },
        ...quantity,
        ledgerExpectedQuantity: service ? null : ledger.expectedQuantity,
        pickerOnHand: service
          ? { state: "none" }
          : classifyProductOnHand({
              units: quantity.onHandUnits,
              label: quantity.onHandUnitsLabel,
              inventoryCount: inventory.length,
              locationCount: ledger.locationCount,
            }),
        primaryPlacement: placements.get(row.id)?.primaryPlacement ?? null,
        ownershipEvidence,
        stockEvidence: {
          inventoryAmounts: inventory.map((entry) => entry.amount),
          stockTracked,
          service,
        },
        ...productStockContext({
          category: row.category,
          quantityLedger: ledger,
          inventoryEntry: inventory,
          stockTracked,
        }),
      });
      return [row.id, value];
    }),
  );
};

/** Compact reads (pickers, kit previews, purchase lines) use the same live
 * stock facts as full Product pages; only price comes from its publication. */
export async function loadProductDisplay(
  db: Database,
  ids: readonly ProductId[],
): Promise<{
  stored: Awaited<ReturnType<typeof loadStoredDerived>>;
  facts: Map<
    ProductId,
    { readonly value: ProductStockFacts | null; readonly stale: boolean }
  >;
}> {
  const stored = await loadStoredDerived(db, "product", [...ids], ["price"]);
  const live = await loadProductStockFacts(db, ids);
  const facts = new Map(
    ids.map(
      (id) => [id, { value: live.get(id) ?? null, stale: false }] as const,
    ),
  );
  return { stored, facts };
}
