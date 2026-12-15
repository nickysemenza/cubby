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
  shopOrderRepositoryReadSchema,
  shopOrderSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.shopOrder.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityExternalId,
  expense,
  product,
  shipment,
  shipmentObservation,
  shipmentObservationCapture,
  shipmentSourceCapture,
  shopOrder,
} from "~/server/db/schema";
import {
  loadProductsByPurchaseIds,
  type ProductPill,
  type ShipmentPill,
} from "~/server/domains/purchase/repo/purchase-product-pills";
import { loadShopOrderEffectiveDeliveryStatuses } from "~/server/domains/shipment/repo/delivery-state";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { listScaffold } from "~/server/generic/list/repo/list";

import { shopAmount } from "../policy/amount";
import { scrubRecord } from "../policy/scrub";
import { loadEmailsByShopOrderIds } from "./shop-order-emails";

const storedAmount = z.tuple([z.string().nullable(), z.string().nullable()]);
const amountColumn = (column: typeof shopOrder.total) =>
  sql`ARRAY[${column}::text, ${shopOrder.currency}]`.mapWith((value) => {
    const [minor, currency] = storedAmount.parse(value);
    return minor === null ? null : shopAmount(BigInt(minor), currency);
  });

const variantItemsSchema = z.array(
  z.object({ item: z.object({ id: z.string().nullish() }).nullish() }),
);

const extractVariantIds = (rawPayload: unknown): string[] => {
  const record = z.record(z.string(), z.json()).safeParse(rawPayload).data;
  if (!record) return [];
  return [
    ...new Set(
      (variantItemsSchema.safeParse(record.line_items).data ?? []).flatMap(
        (entry) =>
          entry.item?.id?.startsWith("gid://shopify/ProductVariant/")
            ? [entry.item.id]
            : [],
      ),
    ),
  ];
};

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
    allVariantIds.size > 0
      ? q
          .select({
            variantId: entityExternalId.externalId,
            shortcode: product.shortcode,
            name: product.name,
          })
          .from(entityExternalId)
          .innerJoin(product, eq(product.id, entityExternalId.entityId))
          .where(
            and(
              eq(entityExternalId.entityKind, "product"),
              inArray(entityExternalId.externalId, [...allVariantIds]),
              notDeleted(entityExternalId),
              notDeleted(product),
            ),
          )
      : Promise.resolve([]),
  ]);

  const byVariant = new Map<string, ProductPill>();
  for (const hit of variantHits) {
    if (!byVariant.has(hit.variantId)) {
      byVariant.set(hit.variantId, {
        id: parseShortcodeFor("product", hit.shortcode),
        name: hit.name,
      });
    }
  }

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
      const pill = byVariant.get(variantId);
      if (pill) append(pill);
    }
    out.set(row.id, merged);
  }
  return out;
};

const loadShopOrderShipments = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<ShopOrderId, ShipmentPill[]>> => {
  const orderIds = ids.map((id) => parseEntityId("shopOrder", id));
  const out = new Map<ShopOrderId, ShipmentPill[]>();
  if (orderIds.length === 0) return out;

  const rows = await unwrapDb(db)
    .selectDistinct({
      shopOrderId: shipmentSourceCapture.shopOrderId,
      shortcode: shipment.shortcode,
      name: shipment.name,
    })
    .from(shipmentSourceCapture)
    .innerJoin(
      shipmentObservationCapture,
      eq(shipmentObservationCapture.captureId, shipmentSourceCapture.id),
    )
    .innerJoin(
      shipmentObservation,
      eq(shipmentObservation.id, shipmentObservationCapture.observationId),
    )
    .innerJoin(shipment, eq(shipment.id, shipmentObservation.shipmentId))
    .where(
      and(
        inArray(shipmentSourceCapture.shopOrderId, orderIds),
        notDeleted(shipment),
      ),
    )
    .orderBy(asc(shipment.shortcode));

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
    })
    .from(shopOrder)
    .where(and(notDeleted(shopOrder), eq(shopOrder.shortcode, id)));
  if (!row)
    throw createAppError("SHOP_ORDER_NOT_FOUND", `Shop order ${id} not found.`);
  const record =
    z.record(z.string(), z.json()).safeParse(row.rawPayload).data ?? {};
  const variantIds = [
    ...new Set(
      (variantItemsSchema.safeParse(record.line_items).data ?? []).flatMap(
        (entry) =>
          entry.item?.id?.startsWith("gid://shopify/ProductVariant/")
            ? [entry.item.id]
            : [],
      ),
    ),
  ];
  const [linked, linkedExpenses, variantHits] = await Promise.all([
    q
      .selectDistinct({
        shortcode: shipment.shortcode,
        trackingNumber: shipment.trackingNumber,
      })
      .from(shipmentSourceCapture)
      .innerJoin(
        shipmentObservationCapture,
        eq(shipmentObservationCapture.captureId, shipmentSourceCapture.id),
      )
      .innerJoin(
        shipmentObservation,
        eq(shipmentObservation.id, shipmentObservationCapture.observationId),
      )
      .innerJoin(shipment, eq(shipment.id, shipmentObservation.shipmentId))
      .where(
        and(
          eq(shipmentSourceCapture.shopOrderId, row.id),
          notDeleted(shipment),
        ),
      ),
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
    variantIds.length > 0
      ? q
          .select({
            variantId: entityExternalId.externalId,
            productShortcode: product.shortcode,
            productName: product.name,
          })
          .from(entityExternalId)
          .innerJoin(product, eq(product.id, entityExternalId.entityId))
          .where(
            and(
              eq(entityExternalId.entityKind, "product"),
              inArray(entityExternalId.externalId, variantIds),
              notDeleted(entityExternalId),
              notDeleted(product),
            ),
          )
      : Promise.resolve([]),
  ]);
  return {
    rawPayload: scrubRecord(record),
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
    variantProducts: variantHits.map((entry) => ({
      variantId: entry.variantId,
      productId: parseShortcodeFor("product", entry.productShortcode),
      productName: entry.productName,
    })),
  };
}
