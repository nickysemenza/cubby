import { browserTrackingStatus } from "@cubby/schemas/browser-repair";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { runStatus, runPurpose } from "@cubby/schemas/run-fields";
import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, eq, isNotNull, isNull, notExists, sql } from "drizzle-orm";

import { productHasDisplayableImageSql } from "~/domains/image/server/repo/image-displayability";
import { readParcelBrowserChecks } from "~/domains/retailer-capture/server/repo/browser-evidence";
import { formatTimestamp } from "~/lib/date-format";
import { householdDaysAgo } from "~/lib/household-date";
import { notDeleted } from "~/server/db/helpers/predicates";
import { householdDaySql } from "~/server/db/helpers/query";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  product,
  ledgerParty,
  run,
  shipment,
  shipmentItem,
  shipmentObservation,
} from "~/server/db/schema";
import { sqlEnumList } from "~/server/db/sql-enum";
import { recordWorkSource } from "~/server/generic/work-queue/repo/record-source";
import {
  selectWorkCandidates,
  type WorkSource,
} from "~/server/generic/work-queue/repo/work-source";

import {
  CARRIER_TRACKING_CHECK,
  carrierCandidates,
  listTrackingSiteConfig,
} from "./browser-carrier-target";
import {
  recentIncoming,
  shipmentDay,
  unlinkedShipmentOrder,
} from "./recent-orders";

const closedEvents = [
  shipmentEventKind.enum.delivered,
  shipmentEventKind.enum.cancelled,
  shipmentEventKind.enum.returned,
] as const;

export const shipmentCarrierWorkSource = recordWorkSource({
  id: "shipment-missing-carrier",
  entity: "shipment",
  family: "research",
  executor: "human",
  inputLabel: "Active shipments with unknown carrier",
  reason:
    "Verify the carrier against the existing tracking evidence so the parcel can be tracked.",
  read: ({ visiblePurchase }) => ({
    from: shipment,
    eligible: and(
      notDeleted(shipment),
      visiblePurchase?.includes(sql`${shipment.purchaseId}`),
      eq(shipment.purpose, shipmentPurpose.enum.incoming),
      isNotNull(shipment.trackingNumber),
      isNull(shipment.carrierId),
      sql`${householdDaySql(sql`${shipment.createdAt}`)} >= ${householdDaysAgo(30)}::date`,
      sql`NOT EXISTS (
        SELECT 1 FROM ${shipmentObservation}
        WHERE ${shipmentObservation.shipmentId} = ${shipment.id}
          AND ${shipmentObservation.supersededById} IS NULL
          AND (${shipmentObservation.event}->>'timeBasis') IS DISTINCT FROM ${shipmentTimeBasis.enum.estimate}
          AND (${shipmentObservation.event}->>'kind') IN (${sqlEnumList(shipmentEventKind, closedEvents)})
      )`,
    ),
    columns: {
      id: sql`${shipment.shortcode}`,
      name: sql`${shipment.name}`,
      shared: true,
    },
  }),
});

const carrierTrackingSource = {
  id: CARRIER_TRACKING_CHECK,
  entity: "shipment",
  family: "research",
  executor: "external",
  inputLabel: "Carrier tracking in Chrome",
} as const;

/** Chrome owns its site choices and permissions. This reads the same live
 * parcels discovery can consider, with no assertion about a browser's access. */
export const shipmentCarrierTrackingWorkSource: WorkSource = {
  ...carrierTrackingSource,
  link: { kind: "record" },
  preserveReason: true,
  reasons: [{ key: CARRIER_TRACKING_CHECK, label: "Carrier tracking" }],
  async candidates(db, scope) {
    if (!scope.memberOnly || !scope.memberPartyId) return null;
    const q = repositoryQueries(db);
    const [party] = await q
      .select({ id: ledgerParty.id, userId: ledgerParty.userId })
      .from(ledgerParty)
      .where(
        and(
          eq(ledgerParty.id, parseEntityId("ledgerParty", scope.memberPartyId)),
          notDeleted(ledgerParty),
        ),
      )
      .limit(1);
    if (!party?.userId) return null;
    const member = { userId: party.userId, ledgerPartyId: party.id };
    const { trackingSites } = await listTrackingSiteConfig(db);
    const candidates = await carrierCandidates(db, member, {
      origins: trackingSites.map(({ origin }) => origin),
      shipmentCode: scope.record?.id,
    });
    if (!candidates.length) return null;
    const exact = scope.record
      ? await readParcelBrowserChecks(db, member, scope.record.id)
      : null;
    const reason = exact?.nextAt
      ? `Earliest next Chrome check ${formatTimestamp(exact.nextAt.toISOString())}. An allowed browser must be online.`
      : "Waiting for Chrome with tracking and carrier site access enabled.";
    const values = candidates.map(
      ({ code, label, binding, state, purchaseDate }) => ({
        code,
        label,
        binding,
        day: state.etaDay ?? state.lastEventDay ?? purchaseDate,
      }),
    );
    return {
      query: selectWorkCandidates(db, carrierTrackingSource, {
        entity: "shipment",
        id: sql`parcel.code`,
        name: sql`parcel.label`,
        date: sql`parcel.day`,
        reason,
        reasonKeys: [CARRIER_TRACKING_CHECK],
        owners: sql`ARRAY[${party.id}::uuid]`,
        exclusiveOwner: sql`${party.id}::uuid`,
      })
        .from(sql`jsonb_to_recordset(${JSON.stringify(values)}::jsonb)
          AS parcel(code text, label text, binding text, day date)`)
        .where(
          notExists(
            q
              .select({ id: run.id })
              .from(run)
              .where(
                and(
                  eq(run.actorUserId, member.userId),
                  eq(run.ledgerPartyId, member.ledgerPartyId),
                  eq(run.purpose, runPurpose.enum.background),
                  eq(run.status, runStatus.enum.completed),
                  notDeleted(run),
                  isNull(run.retiredAt),
                  sql`${run.input}->>'kind' = 'browser_evidence'`,
                  sql`${run.input}->>'binding' = parcel.binding`,
                  sql`${run.input}->'result'->>'kind' = 'carrier_tracking'`,
                  sql`${run.input}->'result'->>'status' = ${browserTrackingStatus.enum.delivered}`,
                ),
              ),
          ),
        ),
    };
  },
};

// Group only for the inbox. Each parcel must still explain its own gap
// when opened directly. A carrier and number are a hint, never a join.
export const shipmentOrderWorkSource = recordWorkSource({
  id: "shipment-order-gap",
  entity: "shipment",
  family: "research",
  executor: "external",
  inputLabel: "Recent shipments missing a purchase",
  reason: "Check the order receipt, then match its items and product photos.",
  read: () => ({
    from: sql`(SELECT ${shipment.shortcode} as code, ${shipment.name} as label, ${shipmentDay} as day,
       min(${shipment.shortcode}) over (partition by coalesce(${shipment.carrierId},${shipment.id}),${shipment.orderId}) as first_code
      FROM ${shipment} WHERE ${unlinkedShipmentOrder()}) recent`,
    eligible: undefined,
    columns: {
      key: sql`'shipment-order-gap:' || recent.first_code || ':' || recent.code`,
      id: sql`recent.code`,
      name: sql`recent.label`,
      date: sql`recent.day`,
      shared: true,
    },
  }),
});

// Only actual parcel items qualify. A purchase-wide fallback cannot prove
// which product shipped in a particular box.
export const shippedProductPhotoSource = recordWorkSource({
  id: "shipment-product-photo",
  entity: "product",
  family: "research",
  executor: "external",
  inputLabel: "Recently shipped products missing photos",
  reason: "Find a photo of the exact product and variant.",
  read: ({ visiblePurchase }) => ({
    from: sql`${product} JOIN (
      SELECT ${shipmentItem.productId} as item_id, max(${shipmentDay}) as day
      FROM ${shipment} JOIN ${shipmentItem} ON ${shipmentItem.shipmentId}=${shipment.id}
      WHERE ${and(recentIncoming(), visiblePurchase?.includes(sql`${shipment.purchaseId}`))}
      GROUP BY ${shipmentItem.productId}
    ) shipped ON shipped.item_id=${product.id}`,
    eligible: and(
      notDeleted(product),
      sql`NOT ${productHasDisplayableImageSql(product.id)}`,
    ),
    columns: {
      id: sql`${product.shortcode}`,
      name: sql`${product.name}`,
      date: sql`shipped.day`,
      shared: true,
    },
  }),
});
