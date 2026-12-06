import type { ActorContext } from "@cubby/schemas/context";
import { type ShipmentUpdateData } from "@cubby/schemas/entities/shipment";
import { shipmentRawOut as rawShipmentOut } from "@cubby/schemas/entity-contracts/shipment";
import { entityFieldModels } from "@cubby/schemas/entity-fields";
import {
  parseEntityId,
  parseShortcodeFor,
  type PurchaseId,
  type ShipmentId,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray } from "drizzle-orm";

import {
  shipmentRepositoryReadSchema,
  shipmentSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.shipment.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { DECLARED_EDGE_DELETE_POLICIES } from "~/server/db/generated/declared-edges.gen";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { product, shipment, shipmentItem } from "~/server/db/schema";
import {
  loadProductsByPurchaseIds,
  type ProductPill,
} from "~/server/domains/purchase/repo/purchase-product-pills";
import { editShipmentReferences } from "~/server/domains/shipment/repo/evidence";
import { shipmentSearch } from "~/server/domains/shipment/repo/search-read-shipment";
import { loadEmailsByShipmentIds } from "~/server/domains/shop/repo/shop-order-emails";
import {
  createEntityCrud,
  defineRepository,
  asActor,
  defineMutationWriter,
  type MutationReceipt,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { listScaffold } from "~/server/generic/list/repo/list";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

const loadShipmentProducts = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<ShipmentId, ProductPill[]>> => {
  const shipmentIds = ids.map((id) => parseEntityId("shipment", id));
  const out = new Map<ShipmentId, ProductPill[]>();
  if (shipmentIds.length === 0) return out;

  const q = unwrapDb(db);
  const [rows, parcelRows] = await Promise.all([
    q
      .select({ id: shipment.id, purchaseId: shipment.purchaseId })
      .from(shipment)
      .where(inArray(shipment.id, shipmentIds)),
    q
      .select({
        shipmentId: shipmentItem.shipmentId,
        shortcode: product.shortcode,
        name: product.name,
      })
      .from(shipmentItem)
      .innerJoin(product, eq(product.id, shipmentItem.productId))
      .where(
        and(inArray(shipmentItem.shipmentId, shipmentIds), notDeleted(product)),
      )
      .orderBy(asc(shipmentItem.createdAt), asc(shipmentItem.id)),
  ]);

  const byParcel = new Map<ShipmentId, ProductPill[]>();
  for (const row of parcelRows) {
    const list = byParcel.get(row.shipmentId) ?? [];
    list.push({
      id: parseShortcodeFor("product", row.shortcode),
      name: row.name,
    });
    byParcel.set(row.shipmentId, list);
  }

  const fallbackPurchaseIds = rows.flatMap((row): PurchaseId[] =>
    row.purchaseId && !byParcel.has(row.id) ? [row.purchaseId] : [],
  );
  const byPurchase = await loadProductsByPurchaseIds(db, fallbackPurchaseIds);
  for (const row of rows) {
    const parcel = byParcel.get(row.id);
    out.set(
      row.id,
      parcel ?? (row.purchaseId ? (byPurchase.get(row.purchaseId) ?? []) : []),
    );
  }
  return out;
};

export const shipmentScaffold = listScaffold("shipment", shipment, {
  readSchema: shipmentRepositoryReadSchema,
  read: {
    search: shipmentSearch,
    media: true,
    references: {
      purchaseId: {
        kind: "lookup",
        missing: "null",
        includeDeleted: true,
      },
      carrierId: {
        kind: "lookup",
        missing: "null",
        includeDeleted: true,
      },
    },
    bindings: (bind) => {
      const products = bind.ids(({ db, ids }) => loadShipmentProducts(db, ids));
      const emails = bind.ids(({ db, ids }) =>
        loadEmailsByShipmentIds(
          db,
          ids.map((id) => parseEntityId("shipment", id)),
        ),
      );
      return [
        products.fields(
          rawShipmentOut.pick({ products: true }),
          (row, loaded) => ({
            products: loaded.get(row.id) ?? [],
          }),
        ),
        emails.fields(rawShipmentOut.pick({ emails: true }), (row, loaded) => ({
          emails: loaded.get(row.id) ?? [],
        })),
      ];
    },
  },
});

const reader = createEntityCrud({
  table: shipment,
  entity: "shipment",
  scaffold: shipmentScaffold,
  output: rawShipmentOut,
  toUpdate: (data: Pick<ShipmentUpdateData, "purpose">) =>
    buildPartialUpdateValues(data),
  auditUpdateFields: [...entityFieldModels.shipment.audit],
});

const updateShipment = defineMutationWriter({
  entity: "shipment",
  read: async (
    receipt: MutationReceipt<"shipment">,
    db: Database,
    _code: ShortcodeFor<"shipment">,
    _data: ShipmentUpdateData,
    _actor: ActorContext,
  ) => ({
    output: await reader.getByID(db, receipt.entityId),
    entityId: receipt.entityId,
  }),
  write: async (
    readOutput,
    db: Database,
    code: ShortcodeFor<"shipment">,
    data: ShipmentUpdateData,
    actor: ActorContext,
  ) =>
    withTransactionDatabase(db, async (tx) => {
      const { carrierId, extraTrackingNumbers, ...otherFields } = data;
      // Use the Shipment identity writer before ordinary CRUD locks the record.
      if (carrierId !== undefined || extraTrackingNumbers !== undefined)
        await editShipmentReferences(
          tx,
          { shipmentId: code, carrierId, extraTrackingNumbers },
          actor,
        );
      const { updateShipmentWhere } =
        await import("~/server/domains/shipment/repo/shipment-mutations");
      const { eq } = await import("drizzle-orm");
      const id = await resolveOrThrow(tx, "shipment", code);
      await updateShipmentWhere(tx, otherFields, eq(shipment.id, id), actor);
      return readOutput({ entityId: id });
    }),
});

export const shipmentRepository = defineRepository("shipment", {
  schemas: shipmentSchemaBindings,
  lifecycle: { delete: DECLARED_EDGE_DELETE_POLICIES.shipment },
  scaffold: shipmentScaffold,
  delete: async (ctx, ids) => {
    if (ctx.actorContext.runId || ctx.actorContext.channel === "system")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Retiring a Shipment requires an interactive member decision.",
      );
    const { policyDelete } =
      await import("~/server/generic/removal/repo/dispositions");
    return policyDelete("shipment", DECLARED_EDGE_DELETE_POLICIES.shipment)(
      ctx.db,
      ids,
      ctx.actorContext,
    );
  },
  update: asActor(updateShipment),
  updatePolicy: {
    recordFields: ["carrierId", "extraTrackingNumbers", "purpose"],
  },
});
