import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityLink, expense, product, shipment } from "~/server/db/schema";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

export interface ProductPill {
  id: ShortcodeFor<"product">;
  name: string;
}

export interface ShipmentPill {
  id: ShortcodeFor<"shipment">;
  name: string;
}

/**
 * Deduplicated Product link pills per Purchase, matching the canonical
 * `Purchase ↔ Product` union: live Expenses carrying a live Product plus live
 * explicit `purchaseProduct` links.
 */
export async function loadProductsByPurchaseIds(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<Map<PurchaseId, ProductPill[]>> {
  const uniqueIds = [...new Set(purchaseIds)];
  const out = new Map<PurchaseId, ProductPill[]>();
  if (uniqueIds.length === 0) return out;

  const q = unwrapDb(db);
  const [fromExpenses, fromLinks] = await Promise.all([
    q
      .select({
        purchaseId: expense.purchaseId,
        shortcode: product.shortcode,
        name: product.name,
      })
      .from(expense)
      .innerJoin(product, eq(product.id, expense.productId))
      .where(
        and(
          inArray(expense.purchaseId, uniqueIds),
          notDeleted(expense),
          notDeleted(product),
        ),
      )
      .orderBy(asc(expense.createdAt), asc(expense.id)),
    q
      .select({
        purchaseId: entityLink.fromEntityId,
        shortcode: product.shortcode,
        name: product.name,
      })
      .from(entityLink)
      .innerJoin(product, eq(product.id, entityLink.toEntityId))
      .where(
        and(
          liveLinks("purchaseProduct"),
          inArray(entityLink.fromEntityId, uniqueIds),
          notDeleted(product),
        ),
      )
      .orderBy(asc(entityLink.createdAt), asc(entityLink.id)),
  ]);

  const seen = new Map<PurchaseId, Set<string>>();
  const add = (
    purchaseId: PurchaseId,
    shortcode: string,
    name: string,
  ): void => {
    let ids = seen.get(purchaseId);
    if (!ids) {
      ids = new Set();
      seen.set(purchaseId, ids);
    }
    if (ids.has(shortcode)) return;
    ids.add(shortcode);
    const list = out.get(purchaseId) ?? [];
    list.push({ id: parseShortcodeFor("product", shortcode), name });
    out.set(purchaseId, list);
  };

  for (const row of fromExpenses) {
    if (row.purchaseId) add(row.purchaseId, row.shortcode, row.name);
  }
  for (const row of fromLinks) {
    add(parseEntityId("purchase", row.purchaseId), row.shortcode, row.name);
  }
  return out;
}

/** Live Shipment link pills per Purchase, ordered chronologically. */
export async function loadShipmentsByPurchaseIds(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<Map<PurchaseId, ShipmentPill[]>> {
  const uniqueIds = [...new Set(purchaseIds)];
  const out = new Map<PurchaseId, ShipmentPill[]>();
  if (uniqueIds.length === 0) return out;

  const rows = await unwrapDb(db)
    .select({
      purchaseId: shipment.purchaseId,
      shortcode: shipment.shortcode,
      name: shipment.name,
    })
    .from(shipment)
    .where(and(inArray(shipment.purchaseId, uniqueIds), notDeleted(shipment)))
    .orderBy(asc(shipment.createdAt), asc(shipment.id));

  for (const row of rows) {
    if (!row.purchaseId) continue;
    const list = out.get(row.purchaseId) ?? [];
    list.push({
      id: parseShortcodeFor("shipment", row.shortcode),
      name: row.name,
    });
    out.set(row.purchaseId, list);
  }
  return out;
}
