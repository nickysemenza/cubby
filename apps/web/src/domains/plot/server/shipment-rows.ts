import type {
  PlotShipmentRow,
  PlotShipmentRowsInput,
  PlotShipmentRowsOutput,
} from "@cubby/schemas/plot";
import {
  shipmentEventKind,
  shipmentTimeBasis,
  type ShipmentObservationInput,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { shipmentDisplayName } from "~/domains/shipment/labels";
import { shipmentObservationDaySql } from "~/domains/shipment/server/repo/delivery-state";
import { shipmentSellerIdSql } from "~/domains/shipment/server/repo/shipment-vendor";
import { vendorLogoKeySql } from "~/domains/vendor/server/repo/vendor-logo";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  purchase,
  shipment,
  shipmentObservation,
  vendor,
} from "~/server/db/schema";
import type { AuthenticatedOperationContext } from "~/server/operation-runtime/operation.server";

import { OTHER_BUCKET } from "./fold";
import {
  evaluateShipmentTiming,
  interpolatedPercentile,
  UNKNOWN_CARRIER_KEY,
  UNKNOWN_CARRIER_LABEL,
  type EvaluatedShipmentTiming,
  type ShipmentTimingExclusionReason,
} from "./sources/shipment-timing";
import { round2 } from "./types";

export const MULTIPLE_MERCHANTS_LABEL = "Multiple merchants";

/**
 * Shape evaluated shipment timing facts into exact contributing rows,
 * enforcing the same cohort, carrier / Other / Unknown filtering, exclusions,
 * and percentiles as `buildShipmentTimingSeries`.
 */
export function buildPlotShipmentRowsOutput(
  facts: readonly EvaluatedShipmentTiming[],
  input: PlotShipmentRowsInput,
): PlotShipmentRowsOutput {
  const excludeSet = new Set(input.excludeCarriers ?? []);
  const matchingCohort: EvaluatedShipmentTiming[] = [];
  let undatedDeliveryCount = 0;

  for (const fact of facts) {
    if (input.carrier === UNKNOWN_CARRIER_KEY) {
      if (fact.input.carrierKey !== UNKNOWN_CARRIER_KEY) continue;
    } else if (input.carrier === OTHER_BUCKET) {
      if (
        fact.input.carrierKey === UNKNOWN_CARRIER_KEY ||
        excludeSet.has(fact.input.carrierKey)
      ) {
        continue;
      }
    } else if (input.carrier) {
      if (fact.input.carrierKey !== input.carrier) continue;
    }
    if (fact.cohortDay === null) {
      if (fact.undatedDelivery) undatedDeliveryCount++;
      continue;
    }
    if (fact.cohortDay < input.dateFrom || fact.cohortDay > input.dateTo) {
      continue;
    }
    matchingCohort.push(fact);
  }

  const eligibleValues: number[] = [];
  const exclusionsMap = new Map<ShipmentTimingExclusionReason, number>();
  let legacyTimeBasisCount = 0;

  const allRows: PlotShipmentRow[] = matchingCohort.map((fact) => {
    let eligible = false;
    let rawElapsed: number | null = null;
    let elapsed: number | null = null;
    let exclusionReason: ShipmentTimingExclusionReason | null = null;
    let legacyTimeBasis = false;

    if (input.basis === "order") {
      if (fact.orderToDelivery.eligible) {
        eligible = true;
        rawElapsed = fact.orderToDelivery.days;
        elapsed = rawElapsed;
        legacyTimeBasis = fact.orderToDelivery.legacyTimeBasis;
      } else {
        exclusionReason = fact.orderToDelivery.reason;
      }
    } else if (input.basis === "notice") {
      if (fact.noticeToDelivery.eligible) {
        eligible = true;
        rawElapsed = fact.noticeToDelivery.days;
        elapsed = rawElapsed;
        legacyTimeBasis = fact.noticeToDelivery.legacyDeliveryTimeBasis;
      } else {
        exclusionReason = fact.noticeToDelivery.reason;
      }
    } else {
      if (fact.carrierTransit.eligible) {
        eligible = true;
        rawElapsed = fact.carrierTransit.hours;
        elapsed = round2(rawElapsed);
      } else {
        exclusionReason = fact.carrierTransit.reason;
      }
    }

    if (eligible && rawElapsed !== null) {
      eligibleValues.push(rawElapsed);
      if (legacyTimeBasis) legacyTimeBasisCount++;
    } else if (exclusionReason) {
      exclusionsMap.set(
        exclusionReason,
        (exclusionsMap.get(exclusionReason) ?? 0) + 1,
      );
    }

    const isMultiMerchant = fact.input.merchantCount > 1;
    const merchantName = isMultiMerchant
      ? MULTIPLE_MERCHANTS_LABEL
      : fact.input.merchantName;
    const merchantId = isMultiMerchant ? null : fact.input.merchantShortcode;
    const merchantLogoUrl = isMultiMerchant ? null : fact.input.merchantLogoUrl;

    return {
      shipmentId: fact.input.shortcode,
      shipmentName: shipmentDisplayName({
        name: fact.input.name,
        vendorName: merchantName,
        carrierName:
          fact.input.carrierKey === UNKNOWN_CARRIER_KEY
            ? null
            : fact.input.carrierLabel,
        trackingNumber: fact.input.trackingNumber,
      }),
      cohortDate: fact.cohortDay!,
      orderDate: fact.input.purchaseDate,
      purchaseId: fact.input.purchaseShortcode,
      dispatchDate: fact.dispatchDay,
      dispatchSourceKind: fact.dispatchSourceKind,
      dispatchTimeBasis: fact.dispatchTimeBasis,
      carrierScanAt: fact.carrierPossessionAt,
      carrierScanDate: fact.carrierPossessionDay,
      deliveredAt: fact.deliveredAt,
      deliveredDate: fact.deliveredDay,
      status: fact.shipmentStatus,
      carrierId: fact.input.carrierShortcode,
      carrierName: fact.input.carrierLabel,
      carrierLogoUrl: fact.input.carrierLogoUrl,
      merchantId,
      merchantName,
      merchantLogoUrl,
      merchantCount: fact.input.merchantCount,
      eligible,
      elapsed,
      exclusionReason,
      legacyTimeBasis,
    };
  });

  const filtered = allRows.filter((row) => {
    if (input.exclusionReason) {
      return row.exclusionReason === input.exclusionReason;
    }
    if (input.inclusion === "eligible") return row.eligible;
    if (input.inclusion === "excluded") return !row.eligible;
    return true;
  });

  const dir = input.sortDir === "asc" ? 1 : -1;
  filtered.sort((a, b) => {
    let cmp = 0;
    switch (input.sortBy) {
      case "date":
        cmp = a.cohortDate.localeCompare(b.cohortDate);
        break;
      case "elapsed": {
        const av = a.elapsed;
        const bv = b.elapsed;
        if (av === null && bv === null) cmp = 0;
        else if (av === null) return 1;
        else if (bv === null) return -1;
        else cmp = av - bv;
        break;
      }
      case "carrier":
        cmp = a.carrierName.localeCompare(b.carrierName);
        break;
      case "merchant":
        cmp = (a.merchantName ?? "").localeCompare(b.merchantName ?? "");
        break;
      case "status":
        cmp = a.status.localeCompare(b.status);
        break;
    }
    return cmp !== 0 ? cmp * dir : a.shipmentId.localeCompare(b.shipmentId);
  });

  const start = (input.page - 1) * input.pageSize;
  const pageRows = filtered.slice(start, start + input.pageSize);
  const exclusions = [...exclusionsMap.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([reason, count]) => ({ reason, count }));

  return {
    basis: input.basis,
    unit: input.basis === "carrier" ? "hours" : "days",
    dateFrom: input.dateFrom,
    dateTo: input.dateTo,
    totalCohort: matchingCohort.length,
    eligibleCount: eligibleValues.length,
    excludedCount: matchingCohort.length - eligibleValues.length,
    undatedDeliveryCount,
    legacyTimeBasisCount,
    p50: interpolatedPercentile(eligibleValues, 0.5),
    p90: interpolatedPercentile(eligibleValues, 0.9),
    exclusions,
    filteredTotal: filtered.length,
    page: input.page,
    pageSize: input.pageSize,
    rows: pageRows,
  };
}

/**
 * Load enriched incoming delivery-cohort shipments (including carrier & seller
 * logos and multi-merchant detection) for exact contributing rows drill-through.
 */
export async function queryShipmentTimingFacts(
  db: Database,
  dateFrom: string,
  dateTo: string,
  carrierFilter?: string,
  includeDetails = false,
): Promise<EvaluatedShipmentTiming[]> {
  const carrierVendor = alias(vendor, "carrier");
  const sellerVendor = alias(vendor, "seller");
  const sqlCarrierFilter =
    carrierFilter &&
    carrierFilter !== UNKNOWN_CARRIER_KEY &&
    carrierFilter !== OTHER_BUCKET
      ? eq(carrierVendor.shortcode, carrierFilter)
      : carrierFilter === UNKNOWN_CARRIER_KEY
        ? isNull(carrierVendor.shortcode)
        : undefined;

  const rows = await getDb(db)
    .select({
      id: shipment.id,
      createdAt: shipment.createdAt,
      carrierCode: carrierVendor.shortcode,
      carrierName: carrierVendor.name,
      purchaseDate: purchase.date,
      shortcode: shipment.shortcode,
      name: shipment.name,
      trackingNumber: shipment.trackingNumber,
      purpose: shipment.purpose,
      carrierLogoKey: includeDetails
        ? vendorLogoKeySql(sql`${carrierVendor.id}`)
        : sql<null>`NULL`,
      merchantCode: sellerVendor.shortcode,
      merchantName: sellerVendor.name,
      merchantLogoKey: includeDetails
        ? vendorLogoKeySql(sql`${sellerVendor.id}`)
        : sql<null>`NULL`,
      purchaseShortcode: purchase.shortcode,
      extraOrderDates: sql<string[] | null>`(
        SELECT array_agg(DISTINCT p2.date::text)
        FROM "ShipmentItem" si
        JOIN "Expense" ex ON ex.id = si."expenseId" AND ${notDeleted("ex")}
        JOIN "Purchase" p2 ON p2.id = ex."purchaseId" AND ${notDeleted("p2")}
        WHERE si."shipmentId" = ${shipment.id}
          AND p2.date IS NOT NULL
      )`,
      merchantCount: includeDetails
        ? sql<number>`(
        SELECT count(DISTINCT merchants.id)::int FROM (
        SELECT ${purchase.vendorId} AS id
        UNION ALL
        SELECT p2."vendorId"
        FROM "ShipmentItem" si
        JOIN "Expense" ex ON ex.id = si."expenseId" AND ${notDeleted("ex")}
        JOIN "Purchase" p2 ON p2.id = ex."purchaseId" AND ${notDeleted("p2")}
        WHERE si."shipmentId" = ${shipment.id}
        ) merchants
      )`
        : sql<number>`0`,
    })
    .from(shipment)
    .leftJoin(
      carrierVendor,
      and(eq(shipment.carrierId, carrierVendor.id), notDeleted(carrierVendor)),
    )
    .leftJoin(
      sellerVendor,
      includeDetails
        ? and(
            eq(sellerVendor.id, shipmentSellerIdSql),
            notDeleted(sellerVendor),
          )
        : sql`false`,
    )
    .leftJoin(
      purchase,
      and(eq(shipment.purchaseId, purchase.id), notDeleted(purchase)),
    )
    .where(
      and(
        notDeleted(shipment),
        eq(shipment.purpose, shipmentPurpose.enum.incoming),
        sqlCarrierFilter,
        sql`(
          EXISTS (
            SELECT 1 FROM "ShipmentObservation" o
            WHERE o."shipmentId" = ${shipment.id}
              AND o."supersededById" IS NULL
              AND o.event->>'kind' = ${shipmentEventKind.enum.delivered}
              AND coalesce(o.event->>'timeBasis', '') <> ${shipmentTimeBasis.enum.estimate}
              AND (${shipmentObservationDaySql}) >= ${dateFrom}::date
              AND (${shipmentObservationDaySql}) <= ${dateTo}::date
          )
          OR (
            EXISTS (
              SELECT 1 FROM "ShipmentObservation" o
              WHERE o."shipmentId" = ${shipment.id}
                AND o."supersededById" IS NULL
                AND o.event->>'kind' = ${shipmentEventKind.enum.delivered}
                AND coalesce(o.event->>'timeBasis', '') <> ${shipmentTimeBasis.enum.estimate}
                AND (${shipmentObservationDaySql}) IS NULL
            )
            AND NOT EXISTS (
              SELECT 1 FROM "ShipmentObservation" o
              WHERE o."shipmentId" = ${shipment.id}
                AND o."supersededById" IS NULL
                AND o.event->>'kind' = ${shipmentEventKind.enum.delivered}
                AND coalesce(o.event->>'timeBasis', '') <> ${shipmentTimeBasis.enum.estimate}
                AND (${shipmentObservationDaySql}) IS NOT NULL
            )
          )
        )`,
      ),
    );

  if (rows.length === 0) return [];

  const shipmentIds = rows.map((r) => r.id);
  const obsRows = await getDb(db)
    .select({
      id: shipmentObservation.id,
      shipmentId: shipmentObservation.shipmentId,
      event: shipmentObservation.event,
    })
    .from(shipmentObservation)
    .where(
      and(
        inArray(shipmentObservation.shipmentId, shipmentIds),
        isNull(shipmentObservation.supersededById),
      ),
    );

  const obsByShipment = new Map<
    string,
    Array<{ id: string; event: ShipmentObservationInput; superseded: boolean }>
  >();
  for (const obs of obsRows) {
    let list = obsByShipment.get(obs.shipmentId);
    if (!list) {
      list = [];
      obsByShipment.set(obs.shipmentId, list);
    }
    list.push({ id: obs.id, event: obs.event, superseded: false });
  }

  return rows.map((r) => {
    const merchantCount = Number(r.merchantCount) || (r.merchantCode ? 1 : 0);
    return evaluateShipmentTiming({
      id: r.id,
      shortcode: r.shortcode,
      name: r.name ?? null,
      trackingNumber: r.trackingNumber ?? null,
      purpose: r.purpose,
      createdAt:
        r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt),
      carrierKey: r.carrierCode ?? UNKNOWN_CARRIER_KEY,
      carrierLabel: r.carrierName ?? UNKNOWN_CARRIER_LABEL,
      carrierShortcode: r.carrierCode ?? null,
      carrierLogoUrl: r.carrierLogoKey
        ? getR2PublicUrl(r.carrierLogoKey)
        : null,
      merchantShortcode: r.merchantCode ?? null,
      merchantName: r.merchantName ?? null,
      merchantLogoUrl: r.merchantLogoKey
        ? getR2PublicUrl(r.merchantLogoKey)
        : null,
      merchantCount,
      purchaseShortcode: r.purchaseShortcode ?? null,
      purchaseDate: r.purchaseDate ?? null,
      distinctOrderDates: Array.isArray(r.extraOrderDates)
        ? r.extraOrderDates
        : undefined,
      observations: obsByShipment.get(r.id) ?? [],
    });
  });
}

export async function executePlotShipmentRows(
  context: AuthenticatedOperationContext,
  input: PlotShipmentRowsInput,
): Promise<PlotShipmentRowsOutput> {
  const facts = await queryShipmentTimingFacts(
    context.db,
    input.dateFrom,
    input.dateTo,
    input.carrier,
    true,
  );
  return buildPlotShipmentRowsOutput(facts, input);
}
