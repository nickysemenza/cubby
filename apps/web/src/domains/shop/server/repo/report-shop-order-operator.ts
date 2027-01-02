import type {
  EntityReportOut,
  OperatorHealth,
  ReportBlock,
  ReportRecordRow,
} from "@cubby/schemas/entity-report";
import { entityExternalIdKind } from "@cubby/schemas/external-id";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { runPurpose } from "@cubby/schemas/run-fields";
import { shipmentTrackingComparisonKey } from "@cubby/schemas/shipment-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { operationCommandRequest } from "~/contracts/define";
import { loadShopOrderEffectiveDeliveryStatuses } from "~/domains/shipment/server/repo/delivery-state";
import {
  shopFulfillmentEstimate,
  shopShipmentLineItems,
} from "~/domains/shop/server/policy/shipments";
import { shopContract } from "~/domains/shop/shop.contract";
import { vendorIdentityMatches } from "~/domains/vendor/server/repo/vendor";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { entityExternalId, purchase, shopOrder } from "~/server/db/schema";
import {
  isoText,
  operatorRows,
  operatorRunRow,
  readRuns,
  runsHealth,
} from "~/server/generic/entity-report/repo/operator-baseline";
import {
  getCronGateStub,
  readCronGateStatus,
} from "~/server/machinery/cron-gate/client";

/** A Shop order not re-read this long while still undelivered means sync stopped reaching it. */
const SYNC_STALE_MS = 3 * 24 * 60 * 60_000;

/** Shop's states that only lag a delivery Cubby already derived. */
const SHOP_UNDELIVERED = new Set([
  "in_transit",
  "out_for_delivery",
  "label_created",
  "pending",
  "confirmed",
]);

const MONTH_OR_DATE =
  /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\d{1,4}[-/]\d{1,2}/iu;

/**
 * Shop's promise as the inspector shows it: nothing once delivered, since a
 * relative phrase ("Arrives tomorrow") goes stale; otherwise the promised day
 * leads a description that names no date of its own.
 */
function promisedText(
  estimate: ReturnType<typeof shopFulfillmentEstimate>,
  delivered: boolean,
): string {
  if (delivered || !estimate) return "—";
  const day = estimate.time.value.slice(0, 10);
  return MONTH_OR_DATE.test(estimate.description)
    ? estimate.description
    : `${day} · ${estimate.description}`;
}

const orderRow = z.object({
  id: z.uuid(),
  shortcode: z.string(),
  ledgerPartyId: z.string().nullable(),
  status: z.string().nullable(),
  deliveryStatus: z.string().nullable(),
  shopifyOrderId: z.string().nullable(),
  orderStatusToken: z.boolean(),
  displayName: z.string().nullable(),
  source: z.string(),
  vendorId: z.string().nullable(),
  sellerName: z.string().nullable(),
  sellerDomain: z.string().nullable(),
  myshopifyDomain: z.string().nullable(),
  hasFinancialChecksum: z.boolean(),
  hasLinkedPurchase: z.boolean(),
  purchase: z.string().nullable(),
  purchaseOrderId: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
  rawPayload: z.unknown(),
});

const shipmentRow = z.object({
  shortcode: z.string(),
  trackingNumber: z.string().nullable(),
  carrier: z.string().nullable(),
});

async function shopGates() {
  try {
    const status = await readCronGateStatus(getCronGateStub());
    return (status?.gates ?? []).filter((gate) => /shop/iu.test(gate.provider));
  } catch {
    return [];
  }
}

function purchaseIdentityRow(
  order: z.infer<typeof orderRow>,
  lines: ReportRecordRow["lines"],
): ReportRecordRow {
  if (order.purchase)
    return {
      entity: "purchase",
      id: order.purchase,
      title: order.purchaseOrderId
        ? `Order ${order.purchaseOrderId}`
        : "Linked Purchase",
      trailing: null,
      badges: [{ label: "Linked", tone: "positive" }],
    };
  return {
    entity: null,
    id: null,
    key: order.hasLinkedPurchase ? "purchase:deleted" : "purchase:none",
    title: order.hasLinkedPurchase ? "Linked Purchase" : "No linked Purchase",
    trailing: null,
    state: {
      kind: "warning",
      label: order.hasLinkedPurchase ? "Deleted" : "Unlinked",
    },
    lines,
  };
}

async function shopBookingWarning(
  db: Database,
  order: z.infer<typeof orderRow>,
): Promise<{ note: string; lines: ReportRecordRow["lines"] } | null> {
  if (order.purchase) return null;
  if (order.hasLinkedPurchase) {
    return {
      note: "Linked Purchase deleted",
      lines: [
        {
          text: "The linked Purchase was deleted. Shop keeps the link for review and skips creating a duplicate.",
          tone: "warning",
        },
      ],
    };
  }
  if (order.source !== "shopify" || !order.hasFinancialChecksum) return null;
  const notice = (note: string) => ({
    note,
    lines: [{ text: note, tone: "warning" as const }],
  });
  if (order.vendorId) return notice("Shopify order not booked yet");

  const domain = order.sellerDomain ?? order.myshopifyDomain;
  const matches = await vendorIdentityMatches(db, {
    website: domain ? "https://" + domain : null,
    names: order.sellerName ? [order.sellerName] : [],
    ordinaryOnly: true,
  });
  if (matches.length <= 1) return notice("Seller vendor unresolved");

  matches.sort((left, right) => left.shortcode.localeCompare(right.shortcode));
  return {
    note: `Ambiguous vendor match (${matches.map((match) => match.shortcode).join(", ")})`,
    lines: matches.map((match) => ({
      text: match.name,
      tone: "warning",
      ref: { entity: "vendor", id: match.shortcode },
    })),
  };
}

type OrderRow = z.infer<typeof orderRow>;
type ShipmentRow = z.infer<typeof shipmentRow>;
type ShopGate = Awaited<ReturnType<typeof shopGates>>[number];
type ShopBookingWarning = Awaited<ReturnType<typeof shopBookingWarning>>;
type ShopOrderAlias = {
  id: string;
  source: string;
  kind: string;
  externalId: string;
};

async function loadShopOrderOperatorData(db: Database, order: OrderRow) {
  return Promise.all([
    loadShopOrderEffectiveDeliveryStatuses(db, [order.id]),
    order.ledgerPartyId
      ? readRuns(
          db,
          sql`r.purpose = ${runPurpose.enum.shop_sync} AND r."ledgerPartyId" = ${order.ledgerPartyId}::uuid`,
          5,
        )
      : Promise.resolve([]),
    order.purchase
      ? repositoryQueries(db)
          .select({
            id: entityExternalId.id,
            source: entityExternalId.source,
            kind: entityExternalId.kind,
            externalId: sql<string>`CASE WHEN ${entityExternalId.kind} = ${entityExternalIdKind.enum.order_status_token}
              THEN 'Recorded' ELSE ${entityExternalId.externalId} END`,
          })
          .from(entityExternalId)
          .innerJoin(
            shopOrder,
            eq(shopOrder.linkedPurchaseId, entityExternalId.entityId),
          )
          .innerJoin(purchase, eq(purchase.id, shopOrder.linkedPurchaseId))
          .where(
            and(
              notDeleted(shopOrder),
              notDeleted(purchase),
              eq(purchase.shortcode, order.purchase),
              eq(shopOrder.id, parseEntityId("shopOrder", order.id)),
              notDeleted(entityExternalId),
            ),
          )
          .orderBy(asc(entityExternalId.kind), asc(entityExternalId.externalId))
          .limit(20)
      : Promise.resolve([]),
    operatorRows(
      db,
      shipmentRow,
      sql`SELECT DISTINCT s.shortcode, s."trackingNumber", v.name AS carrier
    FROM "ShipmentSourceCapture" c
    JOIN LATERAL (
      SELECT link."observationId" FROM "ShipmentObservationCapture" link
      WHERE link."captureId" = c.id
      UNION
      SELECT original.id FROM "ShipmentObservation" original
      WHERE original."sourceCaptureId" = c.id
    ) observations ON true
    JOIN "ShipmentObservation" o ON o.id = observations."observationId"
    JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")} LEFT JOIN "Vendor" v ON v.id = s."carrierId"
    WHERE c."shopOrderId" = ${order.id}::uuid ORDER BY s.shortcode LIMIT 20`,
    ),
    shopGates(),
    shopBookingWarning(db, order),
  ]);
}

function evaluateShopOrderHealth(params: {
  order: OrderRow;
  derived: string | null;
  runs: Awaited<ReturnType<typeof readRuns>>;
  gates: ShopGate[];
  bookingWarning: ShopBookingWarning;
}) {
  const { order, derived, runs, gates, bookingWarning } = params;
  const blocked = gates.filter(
    (gate) =>
      gate.status !== "open" &&
      gate.blockedUntilMs !== null &&
      gate.blockedUntilMs > Date.now(),
  );
  const fromRuns = runsHealth(runs);
  const undelivered =
    derived !== "delivered" && order.deliveryStatus !== "delivered";
  const syncStale =
    undelivered &&
    order.lastSyncedAt !== null &&
    Date.now() - Date.parse(order.lastSyncedAt) > SYNC_STALE_MS;
  const disagree =
    derived !== null &&
    order.deliveryStatus !== null &&
    derived !== order.deliveryStatus.toLowerCase();
  // Shop's snapshot lagging a delivery Cubby proved is expected, not a fault.
  const shopLagsDelivery =
    derived === "delivered" &&
    SHOP_UNDELIVERED.has(order.deliveryStatus?.toLowerCase() ?? "");

  let health: OperatorHealth = fromRuns?.health ?? "ok";
  const notes: string[] = [];
  const escalate = (next: OperatorHealth, note: string) => {
    if (health === "ok") health = next;
    notes.push(note);
  };
  if (syncStale) {
    escalate("stalled", `Not synced since ${order.lastSyncedAt!.slice(0, 10)}`);
  }
  if (blocked.length) {
    escalate(
      "warning",
      `Shop gate ${blocked[0]!.status.replaceAll("_", " ")} until ${new Date(blocked[0]!.blockedUntilMs!).toISOString().slice(0, 16).replace("T", " ")} UTC`,
    );
  }
  if (fromRuns && fromRuns.health !== "ok") notes.push(fromRuns.summary);
  if (bookingWarning) escalate("warning", bookingWarning.note);

  const summary = [
    `Shop ${order.deliveryStatus ?? "unknown"} · Cubby ${derived?.replaceAll("_", " ") ?? "no parcels"}`,
    ...notes,
  ].join(" · ");
  return {
    fromRuns,
    undelivered,
    disagree,
    shopLagsDelivery,
    health,
    summary,
  };
}

function buildParcelRows(
  parcels: ReturnType<typeof shopShipmentLineItems>,
  shipments: ShipmentRow[],
): ReportRecordRow[] {
  return [...parcels.entries()].map(([tracking, items]): ReportRecordRow => {
    const trackingKey = shipmentTrackingComparisonKey(tracking);
    const shipment = shipments.find((row) => {
      if (row.trackingNumber === null) return false;
      return trackingKey.length > 0
        ? shipmentTrackingComparisonKey(row.trackingNumber) === trackingKey
        : row.trackingNumber === tracking;
    });
    return {
      entity: shipment ? "shipment" : null,
      id: shipment?.shortcode ?? null,
      key: `parcel:${tracking}`,
      title: tracking,
      trailing: countLabel(items.length, "line"),
      badges: shipment
        ? undefined
        : [{ label: "No Shipment", tone: "warning" }],
      lines: items
        .slice(0, 8)
        .map((item: { title: string | null; quantity: number | null }) => ({
          text: `${item.title ?? "Untitled line"}${item.quantity ? ` × ${item.quantity}` : ""}`,
          tone: "muted" as const,
        })),
    };
  });
}

function buildShopSyncBlock(
  order: OrderRow,
  runs: Awaited<ReturnType<typeof readRuns>>,
  gates: ShopGate[],
  health: OperatorHealth,
): ReportBlock {
  return {
    kind: "records",
    key: "operator:sync",
    title: "Shop sync",
    empty: "No Shop sync Run for this member yet.",
    rows: [
      ...runs.map(operatorRunRow),
      ...gates.map((gate): ReportRecordRow => ({
        entity: null,
        id: null,
        key: `gate:${gate.provider}`,
        title: `Rate-limit gate · ${gate.provider}`,
        trailing: gate.upstream429Count
          ? `${gate.upstream429Count} × 429`
          : null,
        state:
          gate.status === "open"
            ? { kind: "done", label: "Open" }
            : { kind: "warning", label: gate.status.replaceAll("_", " ") },
        lines: gate.blockedUntilMs
          ? [
              {
                text: `Blocked until ${new Date(gate.blockedUntilMs).toISOString()}`,
                tone: "muted",
              },
            ]
          : undefined,
      })),
    ],
    commands: [
      {
        id: `operator:shop-sync:${order.shortcode}`,
        label: "Sync Shop now",
        prominent: health !== "ok",
        confirm: null,
        request: operationCommandRequest(shopContract, "syncNow", {
          mode: "incremental",
        }),
      },
    ],
    footer: order.lastSyncedAt
      ? `Last synced ${order.lastSyncedAt.slice(0, 16).replace("T", " ")} UTC`
      : undefined,
  };
}

function buildOrderIdentityRows(
  order: OrderRow,
  aliases: ShopOrderAlias[],
  bookingWarning: ShopBookingWarning,
): ReportRecordRow[] {
  const inlineAliases = [
    order.displayName
      ? { kind: "Printed order", value: order.displayName }
      : null,
    order.shopifyOrderId
      ? { kind: "Shopify order id", value: order.shopifyOrderId }
      : null,
    order.orderStatusToken
      ? { kind: "Order status token", value: "Recorded" }
      : null,
  ].filter((row): row is { kind: string; value: string } => row !== null);

  return [
    purchaseIdentityRow(order, bookingWarning?.lines),
    ...inlineAliases.map((row): ReportRecordRow => ({
      entity: null,
      id: null,
      key: `alias:${row.kind}`,
      title: row.kind,
      trailing: row.value,
    })),
    ...aliases.map((alias): ReportRecordRow => ({
      entity: null,
      id: null,
      key: `external:${alias.id}`,
      title: `${alias.source} · ${alias.kind}`,
      trailing: alias.externalId,
      badges: [{ label: "Purchase alias", tone: "muted" }],
    })),
  ];
}

/**
 * `shopOrder.operator`: Shop's raw delivery status beside Cubby's cross-source
 * `effectiveDeliveryStatus`, the member's last Shop sync with its rate-limit gate, the order's
 * aliases, and the fulfillment promise and per-parcel lines the payload carries.
 */
export async function shopOrderOperatorReport(
  db: Database,
  code: string,
): Promise<EntityReportOut> {
  const [order] = await operatorRows(
    db,
    orderRow,
    sql`SELECT so.id::text AS id, so.shortcode, so."ledgerPartyId"::text AS "ledgerPartyId", so.status, so."deliveryStatus",
      so."shopifyOrderId", so."orderStatusToken" IS NOT NULL AS "orderStatusToken", so."displayName",
      so.source, so."vendorId"::text AS "vendorId", so."sellerName", so."sellerDomain",
      so."myshopifyDomain", so."financialChecksum" IS NOT NULL AS "hasFinancialChecksum",
      so."linkedPurchaseId" IS NOT NULL AS "hasLinkedPurchase",
      p.shortcode AS purchase, p."orderId" AS "purchaseOrderId", ${isoText(sql`so."lastSyncedAt"`)} AS "lastSyncedAt", so."rawPayload"
    FROM "ShopOrder" so LEFT JOIN "Purchase" p ON p.id = so."linkedPurchaseId" AND ${notDeleted("p")}
    WHERE so.shortcode = ${code} AND ${notDeleted("so")} LIMIT 1`,
  );
  if (!order) {
    return {
      blocks: [
        { kind: "note", text: "This Shop order is deleted.", tone: "muted" },
      ],
    };
  }
  const [effective, runs, aliases, shipments, gates, bookingWarning] =
    await loadShopOrderOperatorData(db, order);
  const derived = effective.get(order.id) ?? null;
  const record = z
    .record(z.string(), z.json())
    .safeParse(order.rawPayload).data;
  const estimate = record ? shopFulfillmentEstimate(record) : null;
  const parcels = record ? shopShipmentLineItems(record) : new Map();
  const { fromRuns, undelivered, disagree, shopLagsDelivery, health, summary } =
    evaluateShopOrderHealth({
      order,
      derived,
      runs,
      gates,
      bookingWarning,
    });

  const blocks: ReportBlock[] = [
    {
      kind: "stats",
      title: "Delivery",
      figures: [
        {
          label: "Shop reports",
          icon: "shopOrder",
          value: null,
          format: "text",
          text: order.deliveryStatus ?? "—",
        },
        {
          label: "Cubby derives",
          icon: "shipment",
          value: null,
          format: "text",
          text: derived?.replaceAll("_", " ") ?? "—",
          tone: disagree && !shopLagsDelivery ? "warning" : undefined,
        },
        {
          label: "Order status",
          icon: "purchase",
          value: null,
          format: "text",
          text: order.status ?? "—",
        },
        {
          label: "Promised",
          icon: "date",
          value: null,
          format: "text",
          text: promisedText(estimate, !undelivered),
        },
      ],
    },
    ...(disagree
      ? [
          {
            kind: "note" as const,
            text: `Shop's snapshot says ${order.deliveryStatus}; Cubby's linked Shipments say ${derived?.replaceAll("_", " ")}. Cubby's projection wins on the Purchase; Shop's reported status stays separate.`,
            tone: "muted" as const,
          },
        ]
      : []),
    buildShopSyncBlock(order, runs, gates, health),
    {
      kind: "records",
      key: "operator:parcels",
      title: "Fulfillment parcels",
      empty: "The payload lists no per-parcel lines.",
      rows: buildParcelRows(parcels, shipments),
    },
    {
      kind: "records",
      key: "operator:identity",
      title: "Order identity",
      empty: "No aliases recorded.",
      rows: buildOrderIdentityRows(order, aliases, bookingWarning),
    },
  ];
  return {
    blocks,
    operator: {
      health,
      summary,
      sentryUrl: fromRuns?.health === "error" ? fromRuns.sentryUrl : null,
      cloudflareUrl:
        fromRuns?.health === "error" ? fromRuns.cloudflareUrl : null,
      durationMs: fromRuns?.durationMs ?? null,
      runId: fromRuns?.runId ?? null,
    },
  };
}
