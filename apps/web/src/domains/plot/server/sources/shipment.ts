import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import type { PlotDrillFilter, PlotDrillTarget } from "@cubby/schemas/plot";
import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  reconcileShipmentTimeline,
  shipmentMilestones,
} from "~/domains/shipment/server/repo/timeline";
import {
  householdDateTime,
  householdLocalDate,
  shiftPlainDate,
} from "~/lib/household-date";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  purchase,
  shipment,
  shipmentObservation,
  vendor,
} from "~/server/db/schema";

import {
  foldSeries,
  ROLLUP_BUCKET,
  type BucketedFactGroup,
  type BucketedFacts,
} from "../fold";
import { bucketKeyForDate, type TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  plotSeries,
  round2,
  sumNumbers,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return round2(sorted[0]!);
  const pos = (sorted.length - 1) * p;
  const low = Math.floor(pos);
  const high = Math.ceil(pos);
  const weight = pos - low;
  const interp = sorted[low]! * (1 - weight) + sorted[high]! * weight;
  return round2(interp);
}

const ISO_CIVIL_DATE_RE = /^(\d{4}-\d{2}-\d{2})/;

function observedCivilDay(event: ShipmentObservationInput): string | null {
  if (event.timeBasis === "estimate") return null;
  if (event.time.kind === "instant") {
    const ms = Date.parse(event.time.value);
    return Number.isFinite(ms) ? householdLocalDate(new Date(ms)) : null;
  }
  if (event.time.kind === "date") {
    return ISO_CIVIL_DATE_RE.test(event.time.value)
      ? event.time.value.slice(0, 10)
      : null;
  }
  if (event.time.kind === "local") {
    const match = ISO_CIVIL_DATE_RE.exec(event.time.value.trim());
    return match?.[1] ?? null;
  }
  return null;
}

async function queryShipmentFacts(
  db: Database,
  dateFrom: string,
  dateTo: string,
  carrierFilter?: string,
) {
  const carrierVendor = vendor;
  // Bound candidate shipments in SQL to the requested window padded by a
  // generous 60-day transit buffer so queries never scan full shipment history.
  const paddedStart = householdDateTime(shiftPlainDate(dateFrom, -60));
  const paddedEnd = householdDateTime(shiftPlainDate(dateTo, 2));

  const rows = await getDb(db)
    .select({
      id: shipment.id,
      createdAt: shipment.createdAt,
      carrierCode: carrierVendor.shortcode,
      carrierName: carrierVendor.name,
      purchaseId: shipment.purchaseId,
    })
    .from(shipment)
    .leftJoin(
      carrierVendor,
      and(eq(shipment.carrierId, carrierVendor.id), notDeleted(carrierVendor)),
    )
    .where(
      and(
        notDeleted(shipment),
        carrierFilter ? eq(carrierVendor.shortcode, carrierFilter) : undefined,
        sql`(
          (${shipment.createdAt} >= ${paddedStart} AND ${shipment.createdAt} < ${paddedEnd})
          OR EXISTS (
            SELECT 1 FROM "ShipmentObservation" so
            WHERE so."shipmentId" = ${shipment.id}
              AND so."supersededById" IS NULL
              AND (
                (so."firstSeenAt" >= ${paddedStart} AND so."firstSeenAt" < ${paddedEnd})
                OR (so."lastSeenAt" >= ${paddedStart} AND so."lastSeenAt" < ${paddedEnd})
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
    const id = obs.shipmentId;
    let list = obsByShipment.get(id);
    if (!list) {
      list = [];
      obsByShipment.set(id, list);
    }
    list.push({ id: obs.id, event: obs.event, superseded: false });
  }

  // Resolve purchase vendors alongside carrier facts for all consumers.
  const purchaseIds = rows.flatMap((r) => (r.purchaseId ? [r.purchaseId] : []));
  const purchaseVendorById = new Map<string, { code: string; name: string }>();
  if (purchaseIds.length > 0) {
    const pRows = await getDb(db)
      .select({
        purchaseId: purchase.id,
        vendorCode: vendor.shortcode,
        vendorName: vendor.name,
      })
      .from(purchase)
      .innerJoin(
        vendor,
        and(eq(purchase.vendorId, vendor.id), notDeleted(vendor)),
      )
      .where(and(inArray(purchase.id, purchaseIds), notDeleted(purchase)));
    for (const p of pRows) {
      purchaseVendorById.set(p.purchaseId, {
        code: p.vendorCode,
        name: p.vendorName,
      });
    }
  }

  const facts: Array<{
    activityDay: string;
    deliveredDay: string | null;
    carrierKey: string;
    carrierLabel: string;
    status: string;
    vendorKey: string;
    vendorLabel: string;
    transitHours: number | null;
  }> = [];

  for (const r of rows) {
    const obsList = obsByShipment.get(r.id) ?? [];
    const events = obsList.map((o) => o.event);
    const timeline = reconcileShipmentTimeline(obsList);
    const milestones = shipmentMilestones(events, null);
    const deliveredDay = milestones.deliveredAt
      ? householdLocalDate(new Date(milestones.deliveredAt))
      : null;

    // Select the latest dated, non-estimated observation so future estimates
    // and undated events never distort observed shipment activity dates.
    let latestObservedDay: string | null = null;
    let latestObservedKind: string | null = null;
    for (let i = timeline.length - 1; i >= 0; i--) {
      const ev = timeline[i]?.event;
      if (!ev) continue;
      const day = observedCivilDay(ev);
      if (day) {
        latestObservedDay = day;
        latestObservedKind = ev.kind;
        break;
      }
    }
    const activityDay =
      deliveredDay ?? latestObservedDay ?? householdLocalDate(r.createdAt);

    if (activityDay < dateFrom || activityDay > dateTo) continue;

    const status = deliveredDay
      ? "delivered"
      : (latestObservedKind ?? timeline.at(-1)?.event.kind ?? "created");
    const pVendor = r.purchaseId
      ? purchaseVendorById.get(r.purchaseId)
      : undefined;

    facts.push({
      activityDay,
      deliveredDay,
      carrierKey: r.carrierCode ?? "__unknown_carrier__",
      carrierLabel: r.carrierName ?? "Unknown carrier",
      status,
      vendorKey: pVendor?.code ?? "__unknown_vendor__",
      vendorLabel: pVendor?.name ?? "No vendor",
      transitHours: milestones.transitHours,
    });
  }

  return facts;
}

type ShipmentFact = Awaited<ReturnType<typeof queryShipmentFacts>>[number];

function shipmentDrill(
  ctx: PlotSourceContext,
  group?: { id: "carrierId" | "vendorId"; value: string },
): PlotDrillTarget {
  const carrier = ctx.request.filters?.carrier;
  const filters: PlotDrillFilter[] = [];
  if (carrier && group?.id !== "carrierId")
    filters.push({ id: "carrierId", value: [carrier] });
  if (group) filters.push({ id: group.id, value: [group.value] });
  return {
    entity: "shipment",
    filters,
    supportsPivot: true,
    // Activity can come from creation, a verified delivery, or another event.
    // The list's lastEventDate filter cannot represent that date consistently.
    pivotGroupBy:
      ctx.request.groupBy === "carrier"
        ? "carrierId"
        : ctx.request.groupBy === "vendor"
          ? "vendorId"
          : undefined,
  };
}

function shipmentCounts(
  ctx: PlotSourceContext,
  facts: readonly ShipmentFact[],
  spine: TimeSpine,
): BucketedFacts {
  const bucketTotals = Array<number>(spine.buckets.length).fill(0);
  const groups = new Map<string, BucketedFactGroup>();
  const groupBy = ctx.request.groupBy;
  for (const fact of facts) {
    const index = spine.indexByKey.get(
      bucketKeyForDate(fact.activityDay, ctx.granularity),
    );
    if (index === undefined) continue;
    bucketTotals[index]!++;
    if (!groupBy) continue;

    const key =
      groupBy === "carrier"
        ? fact.carrierKey
        : groupBy === "vendor"
          ? fact.vendorKey
          : fact.status;
    const unresolved =
      key === "__unknown_carrier__" || key === "__unknown_vendor__";
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        label:
          groupBy === "carrier"
            ? fact.carrierLabel
            : groupBy === "vendor"
              ? fact.vendorLabel
              : fact.status.replaceAll("_", " "),
        values: Array<number>(spine.buckets.length).fill(0),
        count: 0,
        resolution: unresolved ? "unresolved" : undefined,
        drill:
          groupBy === "shipmentStatus"
            ? null
            : shipmentDrill(ctx, {
                id: groupBy === "carrier" ? "carrierId" : "vendorId",
                value: unresolved ? FILTER_NONE : key,
              }),
      };
      groups.set(key, group);
    }
    group.values[index]!++;
  }
  for (const group of groups.values()) group.count = sumNumbers(group.values);
  return {
    groups: [...groups.values()],
    bucketTotals,
    count: sumNumbers(bucketTotals),
    drill: shipmentDrill(ctx),
  };
}

function shipmentTransit(
  ctx: PlotSourceContext,
  facts: readonly ShipmentFact[],
) {
  const quantile =
    ctx.request.metric === "shipment.transit_p50_hours" ? 0.5 : 0.9;
  const sampleSet = () => ({
    all: [] as number[],
    buckets: Array.from(
      { length: ctx.spine.buckets.length },
      (): number[] => [],
    ),
  });
  const overall = sampleSet();
  const byCarrier = new Map<
    string,
    { label: string } & ReturnType<typeof sampleSet>
  >();
  const grouped = ctx.request.groupBy === "carrier";

  for (const fact of facts) {
    if (fact.deliveredDay === null || fact.transitHours === null) continue;
    const index = ctx.spine.indexByKey.get(
      bucketKeyForDate(fact.deliveredDay, ctx.granularity),
    );
    if (index === undefined) continue;
    overall.all.push(fact.transitHours);
    overall.buckets[index]!.push(fact.transitHours);
    if (!grouped) continue;

    let carrier = byCarrier.get(fact.carrierKey);
    if (!carrier) {
      carrier = { label: fact.carrierLabel, ...sampleSet() };
      byCarrier.set(fact.carrierKey, carrier);
    }
    carrier.all.push(fact.transitHours);
    carrier.buckets[index]!.push(fact.transitHours);
  }

  const summarize = (samples: ReturnType<typeof sampleSet>) => ({
    values: samples.buckets.map((bucket) => percentile(bucket, quantile)),
    total: percentile(samples.all, quantile),
    count: samples.all.length,
    meta: { sampleCount: samples.all.length },
  });
  const summary = plotSeries(ctx, {
    ...summarize(overall),
    drill: shipmentDrill(ctx),
  });
  if (!grouped) return [summary];

  const unknownKey = "__unknown_carrier__";
  const unresolved = byCarrier.get(unknownKey);
  byCarrier.delete(unknownKey);
  const ranked = [...byCarrier.entries()]
    .sort(
      ([aKey, a], [bKey, b]) =>
        b.all.length - a.all.length || aKey.localeCompare(bKey),
    )
    .slice(0, ctx.request.topN ?? 6);

  const series = [
    ...ranked,
    ...(unresolved ? [[unknownKey, unresolved] as const] : []),
  ].map(([key, carrier], rank) =>
    plotSeries(ctx, {
      ...summarize(carrier),
      id: `${ctx.requestId}:${key}`,
      label: carrier.label,
      breakdownKey: key,
      breakdownLabel: carrier.label,
      rank: key === unknownKey ? 0 : rank,
      role: key === unknownKey ? "unresolved" : "named",
      drill: shipmentDrill(ctx, {
        id: "carrierId",
        value: key === unknownKey ? FILTER_NONE : key,
      }),
    }),
  );
  series.push({
    ...summary,
    id: `${ctx.requestId}:${ROLLUP_BUCKET}`,
    role: "rollup",
    rank: 0,
    breakdownKey: ROLLUP_BUCKET,
    breakdownLabel: "Total",
  });
  return series;
}

export async function runShipmentPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const load = (spine: TimeSpine) => {
    const carrier = ctx.request.filters?.carrier;
    const { effectiveDateFrom: from, effectiveDateTo: to } = spine;
    return memoizePlotQuery(
      ctx,
      JSON.stringify(["shipment", from, to, carrier]),
      () => queryShipmentFacts(ctx.operationContext.db, from, to, carrier),
    );
  };
  const facts = await load(ctx.spine);
  if (ctx.request.metric !== "shipment.count") {
    return { series: shipmentTransit(ctx, facts), warnings: [] };
  }
  const current = shipmentCounts(ctx, facts, ctx.spine);
  const previous = ctx.compareSpine
    ? shipmentCounts(ctx, await load(ctx.compareSpine), ctx.compareSpine)
    : null;
  return {
    series: foldSeries(ctx, current, { previous, emitRollup: true }),
    warnings: [],
  };
}
