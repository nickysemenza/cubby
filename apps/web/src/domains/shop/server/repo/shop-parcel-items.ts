import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, inArray, notExists, sql } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  auditLog,
  entityExternalId,
  expense,
  product,
  shipment,
  shipmentItem,
} from "~/server/db/schema";

/** A Shop title's trailing variant suffix: `"Name — Blue"`. */
const VARIANT_SUFFIX = /\s+[—–]\s+.*$/u;

type ShopParcelItemsInput = {
  shipmentCode: string;
  purchaseId: PurchaseId | null;
  items: readonly {
    variantId: string | null;
    title: string | null;
    quantity: number | null;
  }[];
};

/**
 * Seed a Shop parcel's ShipmentItems from its fulfillment line items, matched
 * by Shopify variant identity, else by the linked Purchase's line names: an
 * exact name first, then the Shop title without its trailing variant suffix
 * (`"Name — Blue"` reads `"Name"`) when that names exactly one line. A
 * Shipment whose items a member (or an earlier sync) already set is left alone.
 * Returns how many ShipmentItems it inserted.
 */
export function attachShopParcelItems(
  db: Database,
  input: ShopParcelItemsInput,
) {
  return withMoneyLock(db, (tx) => attachShopParcelItemsLocked(tx, input));
}

async function attachShopParcelItemsLocked(
  db: Database,
  input: ShopParcelItemsInput,
) {
  const q = getDb(db);
  const [target] = await q
    .select({ id: shipment.id })
    .from(shipment)
    .where(
      and(
        eq(shipment.shortcode, input.shipmentCode),
        notDeleted(shipment),
        input.purchaseId
          ? eq(shipment.purchaseId, input.purchaseId)
          : undefined,
        sql`(NOT ${shipment.purchaseAssociationReviewed} OR ${shipment.purchaseId} IS NOT NULL)`,
        notExists(
          q
            .select({ id: shipmentItem.id })
            .from(shipmentItem)
            .where(eq(shipmentItem.shipmentId, shipment.id)),
        ),
        // Preserve an explicit removal even when the Purchase stays linked.
        notExists(
          q
            .select({ id: auditLog.id })
            .from(auditLog)
            .where(
              and(
                eq(auditLog.entityId, shipment.id),
                sql`${auditLog.changes}->'parcelItem'->'to' = 'null'::jsonb`,
              ),
            ),
        ),
      ),
    )
    .limit(1);
  if (!target) return 0;
  const lines = input.purchaseId
    ? await q
        .select({
          id: expense.id,
          productId: expense.productId,
          name: expense.name,
          productName: product.name,
        })
        .from(expense)
        .leftJoin(
          product,
          and(eq(product.id, expense.productId), notDeleted(product)),
        )
        .where(
          and(eq(expense.purchaseId, input.purchaseId), notDeleted(expense)),
        )
    : [];
  const variantIds = input.items.flatMap((item) =>
    item.variantId ? [item.variantId] : [],
  );
  const variants = variantIds.length
    ? await q
        .select({
          variantId: entityExternalId.externalId,
          productId: entityExternalId.entityId,
        })
        .from(entityExternalId)
        .where(
          and(
            eq(entityExternalId.entityKind, "product"),
            inArray(entityExternalId.externalId, variantIds),
            notDeleted(entityExternalId),
          ),
        )
    : [];
  const same = (a: string | null | undefined, b: string | null) =>
    !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
  const rows = new Map<string, typeof shipmentItem.$inferInsert>();
  for (const item of input.items) {
    const variantProduct = variants.find(
      (row) => row.variantId === item.variantId,
    )?.productId;
    const named = (title: string | null) =>
      lines.filter(
        (row) =>
          row.productId &&
          (same(row.name, title) || same(row.productName, title)),
      );
    const base = item.title?.replace(VARIANT_SUFFIX, "") ?? null;
    const loose = base && base !== item.title ? named(base) : [];
    const line =
      lines.find((row) => variantProduct && row.productId === variantProduct) ??
      named(item.title)[0] ??
      (loose.length === 1 ? loose[0] : undefined);
    const productId = variantProduct ?? line?.productId;
    if (!productId || rows.has(productId)) continue;
    rows.set(productId, {
      shipmentId: target.id,
      productId: parseEntityId("product", productId),
      expenseId: line ? parseEntityId("expense", line.id) : null,
      quantity: item.quantity,
    });
  }
  if (!rows.size) return 0;
  const inserted = await q
    .insert(shipmentItem)
    .values([...rows.values()])
    .onConflictDoNothing()
    .returning({ id: shipmentItem.id });
  return inserted.length;
}
