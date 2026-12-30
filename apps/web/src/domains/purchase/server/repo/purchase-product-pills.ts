import {
  parseShortcodeFor,
  type PurchaseId,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, asc, inArray, sql, type SQL } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { shipment } from "~/server/db/schema";

export interface ProductPill {
  id: ShortcodeFor<"product">;
  name: string;
}

export interface ShipmentPill {
  id: ShortcodeFor<"shipment">;
  name: string;
}

/** Ordered candidates used by both batch and correlated Purchase reads. */
export const purchaseProductPillRows = (
  matches: (purchaseId: SQL) => SQL,
) => sql`
    SELECT e."purchaseId", 0 AS src, e."createdAt", e.id, p.shortcode, p.name
    FROM "Expense" e
    INNER JOIN "Product" p ON p.id = e."productId" AND ${notDeleted("p")}
    WHERE ${matches(sql`e."purchaseId"`)} AND ${notDeleted("e")}
    UNION ALL
    SELECT el."fromEntityId" AS "purchaseId", 1 AS src, el."createdAt", el.id, p.shortcode, p.name
    FROM "EntityLink" el
    INNER JOIN "Product" p ON p.id = el."toEntityId" AND ${notDeleted("p")}
    WHERE el.kind = 'purchaseProduct' AND ${notDeleted("el")}
      AND ${matches(sql`el."fromEntityId"`)}
  `;

type ProductPillCandidate = { shortcode: string; name: string };

export function firstProductPills(
  rows: readonly ProductPillCandidate[],
): ProductPill[] {
  const seen = new Set<string>();
  const out: ProductPill[] = [];
  for (const { shortcode, name } of rows) {
    if (seen.has(shortcode)) continue;
    seen.add(shortcode);
    out.push({ id: parseShortcodeFor("product", shortcode), name });
  }
  return out;
}

export async function loadProductsByPurchaseIds(
  db: Database | DrizzleTransaction,
  purchaseIds: readonly PurchaseId[],
): Promise<Map<PurchaseId, ProductPill[]>> {
  if (purchaseIds.length === 0) return new Map();
  const ids = [...new Set(purchaseIds)];
  const { rows } = await unwrapDb(db).execute<
    ProductPillCandidate & { purchaseId: PurchaseId }
  >(sql`
    SELECT p."purchaseId", p.shortcode, p.name
    FROM (${purchaseProductPillRows((id) => sql`${id} = ANY(${uuidArrayParam(ids)})`)}) p
    ORDER BY p."purchaseId", p.src, p."createdAt", p.id
  `);
  const byPurchase = new Map<PurchaseId, ProductPillCandidate[]>();
  for (const row of rows) {
    const list = byPurchase.get(row.purchaseId);
    if (list) list.push(row);
    else byPurchase.set(row.purchaseId, [row]);
  }
  return new Map(
    [...byPurchase].map(([id, list]) => [id, firstProductPills(list)]),
  );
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
