import {
  parseShortcodeFor,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  shopOrderRepositoryReadSchema,
  shopOrderSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.shopOrder.gen";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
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

export async function readShopOrderRawPayload(
  db: Database,
  id: ShortcodeFor<"shopOrder">,
) {
  const q = getDb(db);
  const [row] = await q
    .select({ id: shopOrder.id, rawPayload: shopOrder.rawPayload })
    .from(shopOrder)
    .where(and(notDeleted(shopOrder), eq(shopOrder.shortcode, id)));
  if (!row)
    throw createAppError("SHOP_ORDER_NOT_FOUND", `Shop order ${id} not found.`);
  const linked = await q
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
      and(eq(shipmentSourceCapture.shopOrderId, row.id), notDeleted(shipment)),
    );
  const record =
    z.record(z.string(), z.json()).safeParse(row.rawPayload).data ?? {};
  return {
    rawPayload: scrubRecord(record),
    shipments: linked.map((entry) => ({
      id: parseShortcodeFor("shipment", entry.shortcode),
      trackingNumber: entry.trackingNumber,
    })),
  };
}
