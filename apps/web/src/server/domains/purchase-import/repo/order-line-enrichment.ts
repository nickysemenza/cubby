/**
 * Durable Product enrichment from retained order lines.
 *
 * Settlement, a targeted capture and a late Product link each call this in
 * the transaction that wrote (or already holds) the line binding, so the
 * request commits with the binding or not at all. Nothing here fetches: the
 * `product.cover-lookup` Pass does that later, outside the money lock, and
 * re-reads the binding before publishing. A failure here never aborts the
 * caller's money transaction: the work runs in a savepoint and is logged, and
 * the request is recorded again on the next settlement of the same evidence.
 */
import type { ProductId } from "@cubby/schemas/identifiers";
import { createLogger } from "@cubby/worker-tracing";

import { scrubErrorMessage } from "~/lib/error-diagnostics";
import type { Database } from "~/server/db";
import { repositoryTransactionDatabase } from "~/server/db/repository-access.boundary";
import { requestOrderLineCoverLookups } from "~/server/domains/product/repo/cover-lookup";
import {
  planOrderLineCovers,
  readOrderLineCoverBindings,
  type OrderLineCoverConflict,
  type OrderLineCoverScope,
} from "~/server/domains/product/repo/order-line-cover";

const log = createLogger("order-line-enrichment");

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
  const { plans, conflicts } = planOrderLineCovers(bindings);
  const requestedCovers = await requestOrderLineCoverLookups(db, plans);
  return { requestedCovers, conflicts };
}

/**
 * {@link requestOrderLineEnrichment} in a savepoint of the caller's
 * transaction. A failure rolls back only the requests and is logged, so it can
 * never roll back the Purchase, its Expenses or settlement.
 */
export async function requestOrderLineEnrichmentSafely(
  db: Database,
  scope: OrderLineCoverScope,
): Promise<OrderLineEnrichmentOutcome | null> {
  try {
    return await repositoryTransactionDatabase(db, (savepoint) =>
      requestOrderLineEnrichment(savepoint, scope),
    );
  } catch (error) {
    log.warn("Order line enrichment request skipped", {
      error: scrubErrorMessage(String(error)),
    });
    return null;
  }
}
