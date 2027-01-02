import { shopOrderRawOut } from "@cubby/schemas/entity-contracts/shopOrder";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type ShopOrderId,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import {
  loadProductsByPurchaseIds,
  type ProductPill,
  type ShipmentPill,
} from "~/domains/purchase/server/repo/purchase-product-pills";
import { loadShopOrderEffectiveDeliveryStatuses } from "~/domains/shipment/server/repo/delivery-state";
import {
  shopOrderRepositoryReadSchema,
  shopOrderSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.shopOrder.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { columnArrayParam } from "~/server/db/helpers/array-param";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { expense, product, shopOrder } from "~/server/db/schema";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { listScaffold } from "~/server/generic/list/repo/list";

import { shopLineVariant } from "../../variant";
import { shopAmount } from "../policy/amount";
import { scrubShopOrderPayload } from "../policy/scrub";
import { loadEmailsByShopOrderIds } from "./shop-order-emails";
import { shopTrackingEvidenceSql } from "./shop-tracking";
import { loadVariantOwners } from "./variant-owners";

const storedAmount = z.tuple([z.string().nullable(), z.string().nullable()]);
const amountColumn = (column: typeof shopOrder.total) =>
  sql`ARRAY[${column}::text, ${shopOrder.currency}]`.mapWith((value) => {
    const [minor, currency] = storedAmount.parse(value);
    return minor === null ? null : shopAmount(BigInt(minor), currency);
  });

const variantItem = z.object({
  id: z.union([z.string(), z.number()]).nullish(),
  variant_id: z.union([z.string(), z.number()]).nullish(),
  item: z.object({ id: z.union([z.string(), z.number()]).nullish() }).nullish(),
});
function extractVariantIds(raw: unknown) {
  const entries =
    z.object({ line_items: z.array(z.unknown()) }).safeParse(raw).data
      ?.line_items ?? [];
  const ids = new Set<string>();
  for (const entry of entries) {
    const variant = shopLineVariant(variantItem.safeParse(entry).data);
    if (variant) ids.add(variant);
  }
  return [...ids];
}

const loadShopOrderProducts = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<ShopOrderId, ProductPill[]>> => {
  const orderIds = ids.map((id) => parseEntityId("shopOrder", id));
  const out = new Map<ShopOrderId, ProductPill[]>();
  if (orderIds.length === 0) return out;

  const q = unwrapDb(db);
  const rows = await q
    .select({
      id: shopOrder.id,
      linkedPurchaseId: shopOrder.linkedPurchaseId,
      // Only `line_items` feeds the variant ids; a non-object payload stays
      // unparseable, as the whole payload would be.
      rawPayload: sql<unknown>`CASE WHEN jsonb_typeof(${shopOrder.rawPayload}) = 'object' THEN jsonb_build_object('line_items', ${shopOrder.rawPayload}->'line_items') ELSE 'null'::jsonb END`,
    })
    .from(shopOrder)
    .where(inArray(shopOrder.id, orderIds));

  const purchaseIds: PurchaseId[] = [];
  const variantIdsByOrder = new Map<ShopOrderId, string[]>();
  const allVariantIds = new Set<string>();
  for (const row of rows) {
    if (row.linkedPurchaseId) purchaseIds.push(row.linkedPurchaseId);
    const variants = extractVariantIds(row.rawPayload);
    if (variants.length > 0) {
      variantIdsByOrder.set(row.id, variants);
      for (const variantId of variants) allVariantIds.add(variantId);
    }
  }

  const [byPurchase, variantHits] = await Promise.all([
    loadProductsByPurchaseIds(db, purchaseIds),
    loadVariantOwners(db, [...allVariantIds]),
  ]);

  for (const row of rows) {
    const merged: ProductPill[] = [];
    const seen = new Set<string>();
    const append = (pill: ProductPill) => {
      if (seen.has(pill.id)) return;
      seen.add(pill.id);
      merged.push(pill);
    };
    if (row.linkedPurchaseId) {
      for (const pill of byPurchase.get(row.linkedPurchaseId) ?? []) {
        append(pill);
      }
    }
    for (const variantId of variantIdsByOrder.get(row.id) ?? []) {
      const hit = variantHits.get(variantId);
      if (hit)
        append({
          id: parseShortcodeFor("product", hit.shortcode),
          name: hit.name,
        });
    }
    out.set(row.id, merged);
  }
  return out;
};

const shopOrderShipmentRow = z.object({
  shopOrderId: z.string().nullable(),
  shortcode: z.string(),
  name: z.string(),
  trackingNumber: z.string().nullable(),
});

export async function shopOrderShipments(
  db: Database | DrizzleTransaction,
  orderIds: ShopOrderId[],
) {
  if (orderIds.length === 0) return [];
  const { rows } = await unwrapDb(db).execute<Record<string, unknown>>(
    sql`SELECT DISTINCT
        c."shopOrderId"::text AS "shopOrderId",
        s.shortcode,
        s.name,
        s."trackingNumber"
      FROM "ShipmentSourceCapture" c
      JOIN LATERAL (
        SELECT link."observationId"
        FROM "ShipmentObservationCapture" link
        WHERE link."captureId" = c.id
        UNION
        SELECT original.id
        FROM "ShipmentObservation" original
        WHERE original."sourceCaptureId" = c.id
      ) observations ON true
      JOIN "ShipmentObservation" o ON o.id = observations."observationId"
      JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")}
      WHERE c."shopOrderId" = ANY(${columnArrayParam(orderIds)})
      ORDER BY s.shortcode ASC`,
  );
  return z
    .array(shopOrderShipmentRow)
    .parse(rows)
    .map((row) => ({
      ...row,
      shopOrderId: row.shopOrderId
        ? parseEntityId("shopOrder", row.shopOrderId)
        : null,
    }));
}

const loadShopOrderShipments = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<ShopOrderId, ShipmentPill[]>> => {
  const orderIds = ids.map((id) => parseEntityId("shopOrder", id));
  const out = new Map<ShopOrderId, ShipmentPill[]>();
  if (orderIds.length === 0) return out;

  const rows = await shopOrderShipments(db, orderIds);
  for (const row of rows) {
    if (!row.shopOrderId) continue;
    const list = out.get(row.shopOrderId) ?? [];
    list.push({
      id: parseShortcodeFor("shipment", row.shortcode),
      name: row.name,
    });
    out.set(row.shopOrderId, list);
  }
  return out;
};

const shopOrderScaffold = listScaffold("shopOrder", shopOrder, {
  readSchema: shopOrderRepositoryReadSchema,
  derived: { trackingEvidence: shopTrackingEvidenceSql() },
  read: {
    media: true,
    columns: {
      total: amountColumn(shopOrder.total),
      lineSum: amountColumn(shopOrder.lineSum),
      unitemizedDelta: amountColumn(shopOrder.unitemizedDelta),
    },
    references: {
      ledgerPartyId: {
        kind: "lookup",
        missing: "error",
        includeDeleted: true,
      },
      linkedPurchaseId: {
        kind: "lookup",
        missing: "null",
        includeDeleted: true,
      },
      vendorId: { kind: "lookup", missing: "null", includeDeleted: true },
    },
    bindings: (bind) => {
      const products = bind.ids(({ db, ids }) =>
        loadShopOrderProducts(db, ids),
      );
      const shipments = bind.ids(({ db, ids }) =>
        loadShopOrderShipments(db, ids),
      );
      const emails = bind.ids(({ db, ids }) =>
        loadEmailsByShopOrderIds(db, ids),
      );
      const delivery = bind.ids(({ db, ids }) =>
        loadShopOrderEffectiveDeliveryStatuses(db, ids),
      );
      return [
        delivery.fields(
          shopOrderRawOut.pick({ effectiveDeliveryStatus: true }),
          (row, loaded) => ({
            effectiveDeliveryStatus: loaded.get(row.id) ?? null,
          }),
        ),
        products.fields(
          shopOrderRawOut.pick({ products: true }),
          (row, loaded) => ({
            products: loaded.get(row.id) ?? [],
          }),
        ),
        shipments.fields(
          shopOrderRawOut.pick({ shipments: true }),
          (row, loaded) => ({
            shipments: loaded.get(row.id) ?? [],
          }),
        ),
        emails.fields(
          shopOrderRawOut.pick({ emails: true }),
          (row, loaded) => ({
            emails: loaded.get(row.id) ?? [],
          }),
        ),
      ];
    },
  },
});

export const shopOrderRepository = defineRepository("shopOrder", {
  schemas: shopOrderSchemaBindings,
  scaffold: shopOrderScaffold,
});

export async function readShopOrderRawPayload(
  db: Database,
  id: ShortcodeFor<"shopOrder">,
) {
  const q = getDb(db);
  const [row] = await q
    .select({
      id: shopOrder.id,
      linkedPurchaseId: shopOrder.linkedPurchaseId,
      rawPayload: shopOrder.rawPayload,
      orderStatusToken: shopOrder.orderStatusToken,
    })
    .from(shopOrder)
    .where(and(notDeleted(shopOrder), eq(shopOrder.shortcode, id)));
  if (!row)
    throw createAppError("SHOP_ORDER_NOT_FOUND", `Shop order ${id} not found.`);
  const record =
    z.record(z.string(), z.json()).safeParse(row.rawPayload).data ?? {};
  const variantIds = extractVariantIds(record);
  const [linked, linkedExpenses, variantHits] = await Promise.all([
    shopOrderShipments(db, [row.id]),
    row.linkedPurchaseId
      ? q
          .select({
            shortcode: expense.shortcode,
            name: expense.name,
            productShortcode: product.shortcode,
            productName: product.name,
          })
          .from(expense)
          .leftJoin(
            product,
            and(eq(product.id, expense.productId), notDeleted(product)),
          )
          .where(
            and(
              eq(expense.purchaseId, row.linkedPurchaseId),
              eq(expense.lineKind, "principal"),
              notDeleted(expense),
            ),
          )
          .orderBy(asc(expense.createdAt), asc(expense.id))
      : Promise.resolve([]),
    loadVariantOwners(db, variantIds),
  ]);
  return {
    rawPayload: scrubShopOrderPayload(record, row.orderStatusToken),
    shipments: linked.map((entry) => ({
      id: parseShortcodeFor("shipment", entry.shortcode),
      trackingNumber: entry.trackingNumber,
    })),
    expenses: linkedExpenses.map((entry) => ({
      id: parseShortcodeFor("expense", entry.shortcode),
      name: entry.name,
      productId: entry.productShortcode
        ? parseShortcodeFor("product", entry.productShortcode)
        : null,
      productName: entry.productName ?? null,
    })),
    conflictingVariantIds: variantIds.filter(
      (id) => variantHits.get(id) === null,
    ),
    variantProducts: variantIds.flatMap((variantId) => {
      const hit = variantHits.get(variantId);
      return hit
        ? [
            {
              variantId,
              productId: parseShortcodeFor("product", hit.shortcode),
              productName: hit.name,
            },
          ]
        : [];
    }),
  };
}
