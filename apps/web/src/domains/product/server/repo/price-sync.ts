/**
 * Snapshot-then-diff: the pair every write that can move a Product's effective
 * price has to run.
 *
 * Historical money never lands on Product, so the effective price is rebuilt
 * from Expense on demand — which means a write to Expense can silently change
 * it. Inventory valuation is computed on read, so nothing there goes stale;
 * what does need the moved set is recipe costing. Snapshot before, diff after.
 *
 * Extracted out of `expense/crud.ts` once a second write path (the product
 * Discard) needed the same pair; a duplicated copy is how the two would drift.
 */
import type { ProductId } from "@cubby/schemas/identifiers";
import { isEqual, uniq } from "es-toolkit";

import {
  loadEffectiveProductPriceSnapshotsById,
  type EffectivePriceSnapshot,
} from "~/domains/product/server/repo/pricing";
import type { Database, DrizzleTransaction } from "~/server/db";

export type { EffectivePriceSnapshot };

export const pricingProductIds = (
  values: ReadonlyArray<ProductId | null | undefined>,
) =>
  uniq(
    values.filter(
      (value): value is ProductId => value !== null && value !== undefined,
    ),
  );

/** Capture per-each, measured, and average prices before a write so any change counts as moved. */
export const snapshotEffectivePrices = (
  tx: Database | DrizzleTransaction,
  ids: readonly ProductId[],
): Promise<Map<ProductId, EffectivePriceSnapshot>> =>
  loadEffectiveProductPriceSnapshotsById(tx, ids);

/**
 * Re-derive effective prices after a write. Returns the products that moved
 * (per-each value, measured prices, or average price groups), so the caller
 * can recompute the recipes that cost off them.
 */
export const syncChangedEffectivePrices = async (
  tx: DrizzleTransaction,
  before: Map<ProductId, EffectivePriceSnapshot>,
): Promise<ProductId[]> => {
  const ids = [...before.keys()];
  if (ids.length === 0) return [];
  const after = await loadEffectiveProductPriceSnapshotsById(tx, ids);
  return ids.filter((id) => !isEqual(before.get(id), after.get(id)));
};
