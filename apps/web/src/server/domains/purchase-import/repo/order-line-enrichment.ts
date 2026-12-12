/**
 * Durable Product enrichment from retained order lines.
 *
 * Settlement, a targeted capture and a late Product link each call this in
 * the transaction that wrote (or already holds) the line binding, so the
 * request commits with the binding or not at all. Nothing here fetches: the
 * `product.cover-lookup` Pass does that later, outside the money lock, and
 * re-reads the binding before publishing.
 */
import type { ProductId } from "@cubby/schemas/identifiers";

import type { Database } from "~/server/db";
import { requestCatalogLookup } from "~/server/domains/product/repo/catalog-requests";
import { requestOrderLineCoverLookups } from "~/server/domains/product/repo/cover-lookup";
import {
  planOrderLineCovers,
  readOrderLineCoverBindings,
  type OrderLineCoverConflict,
  type OrderLineCoverScope,
} from "~/server/domains/product/repo/order-line-cover";

export type OrderLineEnrichmentOutcome = {
  requestedCovers: ProductId[];
  conflicts: OrderLineCoverConflict[];
};

/** Record binding-safe cover requests for the scoped accepted lines. */
export async function requestOrderLineEnrichment(
  db: Database,
  scope: OrderLineCoverScope,
): Promise<OrderLineEnrichmentOutcome> {
  const bindings = await readOrderLineCoverBindings(db, scope);
  const evidence = new Map<ProductId, string[]>();
  for (const line of bindings) {
    const ids = evidence.get(line.productId) ?? [];
    ids.push(
      JSON.stringify([line.observationId, line.lineKey, line.expenseId]),
    );
    evidence.set(line.productId, ids);
  }
  for (const [id, keys] of evidence)
    await requestCatalogLookup(db, id, keys.toSorted().join("|"));
  const { plans, conflicts } = planOrderLineCovers(bindings);
  const requestedCovers = await requestOrderLineCoverLookups(db, plans);
  return { requestedCovers, conflicts };
}
