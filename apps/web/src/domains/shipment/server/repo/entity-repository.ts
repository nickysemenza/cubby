import type { ActorContext } from "@cubby/schemas/context";
import type { ShipmentUpdateData } from "@cubby/schemas/entity-contracts/shipment";
import { shipmentRawOut as rawShipmentOut } from "@cubby/schemas/entity-contracts/shipment";
import {
  parseEntityId,
  parseShortcodeFor,
  type ShipmentId,
  type ShortcodeFor,
} from "@cubby/schemas/identifiers";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { shipmentListMemberField } from "~/domains/ledger-party/server/repo/record-party";
import { type ProductPill } from "~/domains/purchase/server/repo/purchase-product-pills";
import {
  AUTO_PLACEHOLDER_PATTERN,
  shipmentPlaceholders,
} from "~/domains/shipment/labels";
import { loadShipmentDeliveryStates } from "~/domains/shipment/server/repo/delivery-state";
import { editShipmentReferences } from "~/domains/shipment/server/repo/evidence";
import { shipmentSearch } from "~/domains/shipment/server/repo/search-read-shipment";
import { updateShipmentRows } from "~/domains/shipment/server/repo/shipment-mutations";
import {
  SHIPMENT_MULTIPLE_MERCHANTS_KEY,
  SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
  shipmentMerchantGroupKeySql,
  shipmentSellerIdSql,
} from "~/domains/shipment/server/repo/shipment-vendor";
import { loadEmailsByShipmentIds } from "~/domains/shop/server/repo/shop-order-emails";
import {
  shipmentRepositoryReadSchema,
  shipmentSchemaBindings,
} from "~/entity/generated/entity-schema-bindings.shipment.gen";
import { formatCalendarDay } from "~/lib/date-format";
import type { Database, DrizzleTransaction } from "~/server/db";
import { trimTextSql } from "~/server/db/computed/text-whitespace";
import {
  columnArrayParam,
  textArrayParam,
} from "~/server/db/helpers/array-param";
import { unwrapDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { outer, related } from "~/server/db/helpers/related";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { withMoneyScope } from "~/server/db/money-lock";
import { product, shipment, shipmentItem, vendor } from "~/server/db/schema";
import {
  readMutationById,
  createEntityCrud,
  defineRepository,
  asActor,
  defineMutationWriter,
  type MutationReceipt,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { listScaffold } from "~/server/generic/list/repo/list";
import { policyDelete } from "~/server/generic/removal/repo/dispositions";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { recordTargetedRepairHints } from "~/server/workflows/targeted-repair";

const loadShipmentProducts = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<ShipmentId, ProductPill[]>> => {
  const shipmentIds = ids.map((id) => parseEntityId("shipment", id));
  const out = new Map<ShipmentId, ProductPill[]>();
  if (shipmentIds.length === 0) return out;

  // The purchase link supplies order context. Only parcel memberships can
  // identify contents, including after a member removes the last item.
  const parcelRows = await unwrapDb(db)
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
    .orderBy(asc(shipmentItem.createdAt), asc(shipmentItem.id));
  for (const row of parcelRows) {
    const list = out.get(row.shipmentId) ?? [];
    list.push({
      id: parseShortcodeFor("product", row.shortcode),
      name: row.name,
    });
    out.set(row.shipmentId, list);
  }

  return out;
};

const shipmentSeller = related(
  vendor,
  (v) => sql`${v.id} = ${shipmentSellerIdSql}`,
);
const shipmentVendorNameSql = shipmentSeller.value<string>((v) => v.name);

const shipmentCarrierNameSql = related(
  vendor,
  (c) => sql`${c.id} = ${outer(shipment.carrierId)}`,
).value<string>((c) => c.name);

const shipmentNameText = sql`NULLIF(${trimTextSql(outer(shipment.name))}, '')`;
const shipmentTrackingText = sql`NULLIF(${trimTextSql(outer(shipment.trackingNumber))}, '')`;

const shipmentProductsTitleSql = related(shipmentItem, (si) =>
  eq(si.shipmentId, outer(shipment.id)),
)
  .join(product, (p, si) => eq(p.id, si.productId))
  .where((p) => sql`${trimTextSql(p.name)} <> ''`)
  .aggregate(
    (p) =>
      sql`CASE count(*) WHEN 0 THEN NULL WHEN 1 THEN min(${trimTextSql(p.name)}) ELSE count(*) || ' items' END`,
  );

/** `shipmentDisplayName` for labels composed in the database. */
const shipmentTitleSql = sql<string>`(SELECT CASE
  WHEN t."vendor" IS NOT NULL AND t."products" IS NOT NULL THEN t."vendor" || ' · ' || t."products"
  WHEN t."custom" IS NOT NULL AND t."vendor" IS NOT NULL AND NOT starts_with(lower(t."custom"), lower(t."vendor"))
    THEN t."vendor" || ' · ' || t."custom"
  ELSE COALESCE(t."custom", t."vendor", t."products", t."carrier" || ' package', 'Package')
END FROM (SELECT
  s.*,
  CASE WHEN lower(s."name") <> ALL(${textArrayParam(shipmentPlaceholders)})
    AND (s."carrier" IS NULL OR lower(s."name") NOT IN (lower(s."carrier"), lower(s."carrier") || ' package'))
    AND (s."tracking" IS NULL OR position(s."tracking" IN s."name") = 0)
    AND s."name" !~* ${AUTO_PLACEHOLDER_PATTERN.source}
  THEN s."name" END AS "custom"
FROM (SELECT
  ${shipmentNameText} AS "name",
  ${shipmentTrackingText} AS "tracking",
  NULLIF(${trimTextSql(sql`(${shipmentVendorNameSql})`)}, '') AS "vendor",
  NULLIF(${trimTextSql(sql`(${shipmentCarrierNameSql})`)}, '') AS "carrier",
  (${shipmentProductsTitleSql}) AS "products"
) s) t)`;

const shipmentMember = shipmentListMemberField(sql`${shipment.id}`);

const shipmentPurchaserNameSql = sql<string | null>`(
  SELECT party.name FROM "LedgerParty" party
  WHERE party.shortcode = (${shipmentMember.value})
  LIMIT 1
)`;

export const shipmentScaffold = listScaffold("shipment", shipment, {
  readSchema: shipmentRepositoryReadSchema,
  derived: {
    purchaserId: shipmentMember,
    vendorId: shipmentSeller.value<string>((v) => v.shortcode),
    merchantGroupId: {
      sql: shipmentMerchantGroupKeySql,
      groupSentinels: {
        [SHIPMENT_MULTIPLE_MERCHANTS_KEY]: SHIPMENT_MULTIPLE_MERCHANTS_LABEL,
      },
    },
  },
  read: {
    columns: {
      vendorName: shipmentVendorNameSql,
      displayName: shipmentTitleSql,
      purchaserId: shipmentMember.value,
      purchaserName: shipmentPurchaserNameSql,
    },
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
      const delivery = bind.ids(({ db, ids }) =>
        loadShipmentDeliveryStates(db, ids),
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
        delivery.fields(
          rawShipmentOut.pick({
            deliveryStatus: true,
            expectedDeliveryDate: true,
            expectedDeliveryWindow: true,
          }),
          (row, loaded) => {
            const state = loaded.get(row.id);
            const activeEta =
              state?.lifecycle === "active" ? state.etaDay : null;
            const dateWindow =
              state?.etaBounds &&
              state.etaBounds.from !== state.etaBounds.until;
            return {
              deliveryStatus: state?.status ?? null,
              expectedDeliveryDate: activeEta,
              expectedDeliveryWindow: activeEta
                ? dateWindow
                  ? state.etaWindow
                  : [formatCalendarDay(activeEta, "monthDay"), state?.etaWindow]
                      .filter(Boolean)
                      .join(" · ")
                : null,
            };
          },
        ),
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
});

async function recordShipmentTargetedHints(
  db: Database,
  rows: readonly {
    id: ShipmentId;
    purchaseId: string | null;
    orderId: string | null;
    trackingNumber: string | null;
    extraTrackingNumbers: readonly { trackingNumber: string }[];
  }[],
  extraRemovedTracking: readonly string[] = [],
): Promise<void> {
  if (!rows.length) return;
  const trackingNumbers = [
    ...extraRemovedTracking,
    ...rows.flatMap((row) => [
      ...(row.trackingNumber ? [row.trackingNumber] : []),
      ...row.extraTrackingNumbers.map((entry) => entry.trackingNumber),
    ]),
  ];
  await recordTargetedRepairHints(db, {
    shipmentIds: rows.map((row) => row.id),
    purchaseIds: rows.flatMap((row) =>
      row.purchaseId ? [row.purchaseId] : [],
    ),
    orderKeys: rows.flatMap((row) =>
      row.orderId?.trim() ? [row.orderId] : [],
    ),
    trackingNumbers,
  });
}

async function updateShipments(
  db: Database,
  updates: readonly {
    id: ShortcodeFor<"shipment">;
    data: ShipmentUpdateData;
  }[],
  actor: ActorContext,
) {
  const codes = new Set<string>();
  for (const { id } of updates) {
    if (codes.has(id))
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        `Shipment ${id} appears twice in one update batch.`,
      );
    codes.add(id);
  }
  return withTransactionDatabase(db, async (tx) => {
    const references = updates.flatMap(
      ({ id, data: { carrierId, extraTrackingNumbers } }) =>
        carrierId !== undefined || extraTrackingNumbers !== undefined
          ? [{ shipmentId: id, carrierId, extraTrackingNumbers }]
          : [],
    );
    await editShipmentReferences(tx, references, actor);
    return withMoneyScope(tx, [], async (locked) => {
      const rows = await unwrapDb(locked)
        .select()
        .from(shipment)
        .where(
          and(
            sql`${shipment.shortcode} = ANY(${columnArrayParam([...codes])})`,
            notDeleted(shipment),
          ),
        );
      const byCode = new Map(rows.map((row) => [row.shortcode, row]));
      const edits = [];
      const receipts = [];
      for (const { id, data } of updates) {
        const row = byCode.get(id);
        if (!row) {
          await resolveOrThrow(locked, "shipment", id);
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            `${id}: The Shipment is no longer available.`,
          );
        }
        if (data.purpose !== undefined)
          edits.push({ row, values: { purpose: data.purpose } });
        receipts.push({ entityId: row.id, shortcode: id });
      }
      if (edits.length) await updateShipmentRows(locked, edits, actor);
      if (references.length && rows.length) {
        const removedTracking = updates.flatMap(({ data }) =>
          (data.extraTrackingNumbers ?? []).map(
            (entry) => entry.key.trackingNumber,
          ),
        );
        await recordShipmentTargetedHints(locked, rows, removedTracking);
      }
      return receipts;
    });
  });
}

const updateShipment = defineMutationWriter({
  entity: "shipment",
  read: async (
    receipt: MutationReceipt<"shipment">,
    db: Database,
    _code: ShortcodeFor<"shipment">,
    _data: ShipmentUpdateData,
    _actor: ActorContext,
  ) => readMutationById(reader.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    code: ShortcodeFor<"shipment">,
    data: ShipmentUpdateData,
    actor: ActorContext,
  ) => {
    const [receipt] = await updateShipments(db, [{ id: code, data }], actor);
    return readOutput(receipt!);
  },
});

export const shipmentRepository = defineRepository("shipment", {
  schemas: shipmentSchemaBindings,
  scaffold: shipmentScaffold,
  delete: async (ctx, ids) => {
    if (ctx.actorContext.runId || ctx.actorContext.channel === "system")
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "Retiring a Shipment requires an interactive member decision.",
      );
    const beforeRows = ids.length
      ? await unwrapDb(ctx.db)
          .select({
            id: shipment.id,
            purchaseId: shipment.purchaseId,
            orderId: shipment.orderId,
            trackingNumber: shipment.trackingNumber,
            extraTrackingNumbers: shipment.extraTrackingNumbers,
          })
          .from(shipment)
          .where(
            and(
              sql`${shipment.shortcode} = ANY(${columnArrayParam([...ids])})`,
              notDeleted(shipment),
            ),
          )
      : [];
    const result = await policyDelete("shipment")(
      ctx.db,
      ids,
      ctx.actorContext,
    );
    await recordShipmentTargetedHints(ctx.db, beforeRows);
    return result;
  },
  update: asActor(updateShipment.read),
  updateMany: (ctx, updates) =>
    updateShipments(ctx.db, updates, ctx.actorContext),
  updatePolicy: {
    recordFields: ["carrierId", "extraTrackingNumbers", "purpose"],
  },
});
