import { inArray, eq, and, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { activeRecordKeySql } from "~/server/db/helpers/record-key";
import { evidenceBinding, factKey, recordKey } from "~/server/db/kernel-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { sourceOrderObservation } from "~/server/db/schema";
import {
  orderEventKey,
  orderPaymentKeys,
} from "~/server/domains/purchase-import/policy/payment-keys";
import { reconcileNow } from "~/server/kernel/api";

import { orderSettlementRoutes } from "./order-identity";

/** Settle a page without draining model work. Every phase receives the whole page. */
export async function settleOrderEvidence(
  db: Database,
  orders: readonly (typeof sourceOrderObservation.$inferSelect)[],
) {
  if (!orders.length) return [];
  const peers = await repositoryQueries(db)
    .selectDistinct({ observation: sourceOrderObservation })
    .from(sourceOrderObservation)
    .innerJoin(
      factKey,
      and(
        eq(factKey.factKind, "orderObservation"),
        eq(factKey.factId, sql`${sourceOrderObservation.id}::text`),
      ),
    )
    .where(inArray(factKey.key, orders.map(orderEventKey)));
  const paymentKeys = [
    ...new Set(
      [...orders, ...peers.map(({ observation }) => observation)].flatMap(
        orderPaymentKeys,
      ),
    ),
  ];
  const matching = await reconcileNow(
    db,
    paymentKeys.map((key) => ({ kind: "purchaseEvent", key })),
  );
  const bindings = await repositoryQueries(db)
    .select()
    .from(evidenceBinding)
    .where(
      and(
        eq(evidenceBinding.factKind, "orderObservation"),
        inArray(
          evidenceBinding.factId,
          orders.map((row) => row.id),
        ),
      ),
    );
  const orderKeys = orders.map(orderEventKey);
  const keys = [
    ...new Set([
      ...orderKeys,
      ...orderSettlementRoutes(orders, bindings).values(),
    ]),
  ];
  const settled = await reconcileNow(
    db,
    keys.map((key) => ({ kind: "purchaseEvent", key })),
  );
  const pendingFolds = bindings.flatMap((binding) => {
    const order = orders.find((row) => row.id === binding.factId);
    const orderKey = order && orderEventKey(order);
    return orderKey && orderKey !== binding.eventKey
      ? [{ orderKey, destination: binding.eventKey }]
      : [];
  });
  if (!pendingFolds.length) return [...matching, ...settled];

  // The order visit may have booked a Purchase after the bank's first visit.
  const liveOrders = await repositoryQueries(db)
    .select({ key: recordKey.scopeKey })
    .from(recordKey)
    .where(
      and(
        eq(recordKey.scopeKind, "purchaseEvent"),
        eq(recordKey.entity, "purchase"),
        activeRecordKeySql(),
        inArray(recordKey.scopeKey, [
          ...new Set(pendingFolds.map((fold) => fold.orderKey)),
        ]),
      ),
    );
  const liveKeys = new Set(liveOrders.map(({ key }) => key));
  const destinations = new Set(
    pendingFolds
      .filter(({ orderKey }) => liveKeys.has(orderKey))
      .map(({ destination }) => destination),
  );
  const folded = destinations.size
    ? await reconcileNow(
        db,
        [...destinations].map((key) => ({ kind: "purchaseEvent", key })),
      )
    : [];
  return [...matching, ...settled, ...folded];
}
