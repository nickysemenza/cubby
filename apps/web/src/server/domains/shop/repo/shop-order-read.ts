import {
  parseShortcodeFor,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import {
  shopOrderRepositoryReadSchema,
  shopOrderSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.shopOrder.gen";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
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
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { listScaffold } from "~/server/generic/list/repo/list";

import { shopAmount } from "../policy/amount";
import { scrubRecord } from "../policy/scrub";

const storedAmount = z.tuple([z.string().nullable(), z.string().nullable()]);
const amountColumn = (
  column:
    | typeof shopOrder.total
    | typeof shopOrder.lineSum
    | typeof shopOrder.unitemizedDelta,
) =>
  sql`ARRAY[${column}::text, ${shopOrder.currency}]`.mapWith((value) => {
    const [minor, currency] = storedAmount.parse(value);
    return minor === null ? null : shopAmount(BigInt(minor), currency);
  });

export const shopOrderRepository = defineRepository("shopOrder", {
  schemas: shopOrderSchemaBindings,
  scaffold: listScaffold("shopOrder", shopOrder, {
    readSchema: shopOrderRepositoryReadSchema,
    read: {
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
    },
  }),
});

const variantItemsSchema = z.array(
  z.object({ item: z.object({ id: z.string().nullish() }).nullish() }),
);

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
