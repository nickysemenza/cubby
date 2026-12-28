import type { ActorContext } from "@cubby/schemas/context";
import { parseEntityId, type PurchaseId } from "@cubby/schemas/identifiers";
import { and, eq, notExists, sql, isNull } from "drizzle-orm";

import { recordParcelReceipt } from "~/domains/shipment/server/repo/parcel-receipt";
import type { Database } from "~/server/db";
import { expensePackCount } from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withMoneyLock } from "~/server/db/money-lock";
import {
  auditLog,
  expense,
  product,
  shipment,
  shipmentItem,
} from "~/server/db/schema";

import { loadVariantOwners } from "./variant-owners";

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
 * by Shopify variant identity, else by the linked Purchase's line names: a unique
 * exact name first, then the Shop title without its trailing variant suffix
 * (`"Name — Blue"` reads `"Name"`) when that names exactly one line. A
 * Shipment whose items a member (or an earlier sync) already set is left alone.
 * Returns how many ShipmentItems it inserted.
 */
export function attachShopParcelItems(
  db: Database,
  input: ShopParcelItemsInput,
  actor: ActorContext,
  source: string,
) {
  return withMoneyLock(db, async (tx) => {
    const plan = await planShopParcelItems(tx, input);
    if (typeof plan === "string") return 0;
    const { target, rows } = plan;
    const inserted = await getDb(tx)
      .insert(shipmentItem)
      .values(rows)
      .returning({ id: shipmentItem.id });
    await recordParcelReceipt(tx, actor, target, source, inserted.length);
    return inserted.length;
  });
}

/** Preview one parcel against current evidence. Commit always plans again
 * under the money lock because siblings share an Expense quantity. */
export async function previewShopParcelItems(
  db: Database,
  input: ShopParcelItemsInput,
) {
  const plan = await planShopParcelItems(db, input);
  return typeof plan === "string" ? plan : "eligible";
}

async function planShopParcelItems(db: Database, input: ShopParcelItemsInput) {
  const q = getDb(db);
  const [target] = await q
    .select({
      id: shipment.id,
      purchaseId: shipment.purchaseId,
      purpose: shipment.purpose,
      trackingNumber: shipment.trackingNumber,
    })
    .from(shipment)
    .where(
      and(
        eq(shipment.shortcode, input.shipmentCode),
        notDeleted(shipment),
        input.purchaseId
          ? eq(shipment.purchaseId, input.purchaseId)
          : isNull(shipment.purchaseId),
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
                eq(auditLog.entityKind, "shipment"),
                // Merge keeps the original audit subject and flattens redirects.
                sql`${auditLog.entityId} IN (
                  SELECT ${shipment.id} UNION ALL
                  SELECT prior.id FROM "Entity" prior WHERE prior."mergedIntoId" = ${shipment.id}
                )`,
                sql`(${auditLog.changes}->'parcelItem'->'to' = 'null'::jsonb OR ${auditLog.changes} ? 'undoShopItems' OR ${auditLog.changes} ? 'undoParcelItems')`,
              ),
            ),
        ),
      ),
    )
    .limit(1);
  if (!target) return "protected" as const;
  const lines = input.purchaseId
    ? await q
        .select({
          id: expense.id,
          productId: product.id,
          quantity: expensePackCount(),
          // A product-only sibling or missing quantity leaves the available
          // count unknown, even if another sibling has a precise line.
          assigned: sql<number | null>`(
            SELECT CASE WHEN count(*)=count(i.quantity) AND count(*)=count(i."expenseId")
              THEN coalesce(sum(i.quantity),0)::int END
            FROM "ShipmentItem" i JOIN "Shipment" s ON s.id=i."shipmentId" AND ${notDeleted("s")}
            WHERE i."expenseId"=${expense.id}
              OR (s."purchaseId"=${expense.purchaseId} AND i."productId"=${expense.productId} AND i."expenseId" IS NULL)
          )`,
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
  const variants = await loadVariantOwners(db, variantIds);
  const rows = new Map<string, typeof shipmentItem.$inferInsert>();
  for (const item of input.items) {
    const match = matchShopParcelItem(item, lines, variants);
    // A partial seed would exclude this parcel from every later retry.
    if (typeof match === "string") return match;
    const { productId, line } = match;
    // A repeated product can be a replayed observation or a second line.
    // Neither summing nor keeping the first proves the quantity.
    if (rows.has(productId)) return "repeatedProduct" as const;
    rows.set(productId, {
      shipmentId: target.id,
      productId: parseEntityId("product", productId),
      expenseId: line ? parseEntityId("expense", line.id) : null,
      quantity: item.quantity,
    });
  }
  return rows.size
    ? { target, rows: [...rows.values()] }
    : ("unresolved" as const);
}

// Variant identity can disambiguate a title. Never combine the Product
// from one source with the Expense of another.
function matchShopParcelItem(
  item: ShopParcelItemsInput["items"][number],
  lines: readonly {
    id: string;
    productId: string | null;
    name: string;
    productName: string | null;
    quantity: number | null;
    assigned: number | null;
  }[],
  variants: Awaited<ReturnType<typeof loadVariantOwners>>,
) {
  const owner = item.variantId ? variants.get(item.variantId) : undefined;
  if (owner === null) return "ambiguous" as const;
  const variant = owner?.id;
  const same = (a: string | null, b: string | null) =>
    !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
  const named = (title: string | null) =>
    lines.filter(
      (row) => same(row.name, title) || same(row.productName, title),
    );
  const exact = named(item.title);
  const namedLines = exact.length
    ? exact
    : named(item.title?.replace(VARIANT_SUFFIX, "") ?? null);
  const candidates = variant
    ? lines.filter((row) => row.productId === variant)
    : namedLines;
  if (
    variant &&
    namedLines.length &&
    !namedLines.some((row) => row.productId === variant)
  )
    return "ambiguous" as const;
  if (candidates.length > 1) return "ambiguous" as const;
  const [line] = candidates;
  const productId = variant ?? line?.productId;
  if (!productId) return "unresolved" as const;
  if (line) {
    if (
      line.assigned === null ||
      (line.assigned > 0 && (line.quantity === null || item.quantity === null))
    )
      return "quantityConflict" as const;
    if (
      line.quantity !== null &&
      line.assigned + (item.quantity ?? 1) > line.quantity
    )
      return "quantityConflict" as const;
  }
  return { productId, line };
}
