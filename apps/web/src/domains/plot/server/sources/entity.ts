import type { PlotSeriesOut } from "@cubby/schemas/plot";
import type { ShipmentObservationInput } from "@cubby/schemas/shipment-evidence";
import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  sql,
} from "drizzle-orm";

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
import { householdDaySql } from "~/server/db/helpers/query";
import {
  gardenEntry,
  inventoryEntry,
  meal,
  project,
  purchase,
  shipment,
  shipmentObservation,
  task,
  vendor,
} from "~/server/db/schema";

import { bucketKeyForDate, pairCompareValues, type TimeSpine } from "../spine";
import {
  paletteTokenAt,
  round2,
  sumNumbers,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type EntityMetricId =
  | "shipments_count"
  | "shipments_transit_p50_hours"
  | "shipments_transit_p90_hours"
  | "purchases_count"
  | "meals_count"
  | "tasks_completed_count"
  | "garden_entries_count"
  | "inventory_received_count";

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

interface GroupedCountInput {
  key: string;
  label: string;
  values: number[];
  drillFilter: Record<string, string> | null;
}

const UNRESOLVED_ENTITY_KEYS = new Set<string>([
  "__unknown_carrier__",
  "__unknown_vendor__",
  "__no_vendor__",
]);

function foldGroupedCounts(
  ctx: PlotSourceContext,
  groups: GroupedCountInput[],
  topN: number,
  compareGroups?: Map<string, number[]>,
): PlotSeriesOut[] {
  const bucketCount = ctx.spine.buckets.length;
  const canPairCompare =
    compareGroups !== undefined &&
    ctx.compareSpine !== null &&
    ctx.compareSpine.buckets.length === bucketCount;

  const named: Array<GroupedCountInput & { total: number }> = [];
  const unresolved: Array<GroupedCountInput & { total: number }> = [];

  for (const g of groups) {
    const total = g.values.reduce((s, v) => s + v, 0);
    if (total <= 0) continue;
    if (UNRESOLVED_ENTITY_KEYS.has(g.key)) {
      unresolved.push({ ...g, total });
    } else {
      named.push({ ...g, total });
    }
  }

  named.sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));
  unresolved.sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));

  const kept = named.slice(0, topN);
  const remainder = named.slice(topN);
  const keptKeys = new Set([
    ...kept.map((g) => g.key),
    ...unresolved.map((g) => g.key),
  ]);

  const out: PlotSeriesOut[] = kept.map((g, idx) => {
    const prev = compareGroups?.get(g.key) ?? null;
    const compareValues = canPairCompare
      ? Array.from({ length: bucketCount }, (_, i) => prev?.[i] ?? 0)
      : null;
    const compareTotal = compareGroups
      ? (prev?.reduce((s, v) => s + v, 0) ?? 0)
      : null;
    return {
      id: `${ctx.requestId}:${g.key}`,
      requestId: ctx.requestId,
      metric: ctx.request.metric,
      label: g.label,
      unit: "count",
      missingPolicy: "zero",
      aggregation: "count",
      breakdownKey: g.key,
      breakdownLabel: g.label,
      emoji: null,
      colorToken: paletteTokenAt(ctx.seriesIndex + idx),
      pattern: null,
      isRemainder: false,
      values: g.values,
      compareValues,
      total: g.total,
      compareTotal,
      count: g.total,
      drillFilter: g.drillFilter,
    };
  });

  // Compute reconciled prior-period Other across all named compareGroups keys not in keptKeys.
  let priorOtherTotal = 0;
  if (compareGroups) {
    for (const [key, vals] of compareGroups) {
      if (!keptKeys.has(key) && !UNRESOLVED_ENTITY_KEYS.has(key)) {
        priorOtherTotal += vals.reduce((s, v) => s + v, 0);
      }
    }
  }
  const priorOtherValues =
    compareGroups && canPairCompare
      ? Array.from({ length: bucketCount }, (_, i) => {
          let sum = 0;
          for (const [key, vals] of compareGroups) {
            if (!keptKeys.has(key) && !UNRESOLVED_ENTITY_KEYS.has(key)) {
              sum += vals[i] ?? 0;
            }
          }
          return sum;
        })
      : null;

  if (remainder.length > 0 || priorOtherTotal > 0) {
    const otherVals = Array.from({ length: bucketCount }, (_, i) =>
      remainder.reduce((sum, g) => sum + (g.values[i] ?? 0), 0),
    );
    const otherTotal = otherVals.reduce((s, v) => s + v, 0);
    const label =
      remainder.length > 0
        ? `Other (${remainder.length})`
        : "Other (prior only)";
    out.push({
      id: `${ctx.requestId}:__other__`,
      requestId: ctx.requestId,
      metric: ctx.request.metric,
      label,
      unit: "count",
      missingPolicy: "zero",
      aggregation: "count",
      breakdownKey: "__other__",
      breakdownLabel: label,
      emoji: null,
      colorToken: "var(--chart-remainder)",
      pattern: null,
      isRemainder: true,
      values: otherVals,
      compareValues: priorOtherValues,
      total: otherTotal,
      compareTotal: compareGroups ? priorOtherTotal : null,
      count: otherTotal,
      drillFilter: null,
    });
  }

  for (const g of unresolved) {
    const prev = compareGroups?.get(g.key) ?? null;
    const compareValues = canPairCompare
      ? Array.from({ length: bucketCount }, (_, i) => prev?.[i] ?? 0)
      : null;
    const compareTotal = compareGroups
      ? (prev?.reduce((s, v) => s + v, 0) ?? 0)
      : null;
    out.push({
      id: `${ctx.requestId}:${g.key}`,
      requestId: ctx.requestId,
      metric: ctx.request.metric,
      label: g.label,
      unit: "count",
      missingPolicy: "zero",
      aggregation: "count",
      breakdownKey: g.key,
      breakdownLabel: g.label,
      emoji: null,
      colorToken: "var(--chart-gap)",
      pattern: "hatch",
      isRemainder: true,
      values: g.values,
      compareValues,
      total: g.total,
      compareTotal,
      count: g.total,
      drillFilter: g.drillFilter,
    });
  }

  return out;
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
      shortcode: shipment.shortcode,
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
    const id = obs.shipmentId as string;
    let list = obsByShipment.get(id);
    if (!list) {
      list = [];
      obsByShipment.set(id, list);
    }
    list.push({ id: obs.id as string, event: obs.event, superseded: false });
  }

  // Also fetch purchase vendor when grouped by vendor.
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
      purchaseVendorById.set(p.purchaseId as string, {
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
    const obsList = obsByShipment.get(r.id as string) ?? [];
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
      ? purchaseVendorById.get(r.purchaseId as string)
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

async function runShipmentsPlot(
  ctx: PlotSourceContext,
  metric:
    | "shipments_count"
    | "shipments_transit_p50_hours"
    | "shipments_transit_p90_hours",
): Promise<PlotSourceResult> {
  const db = ctx.operationContext.db;
  const facts = await queryShipmentFacts(
    db,
    ctx.dateFrom,
    ctx.dateTo,
    ctx.request.filters?.carrier,
  );
  const groupBy = ctx.request.groupBy ?? null;

  if (metric === "shipments_count") {
    const buildCounts = (
      items: typeof facts,
      spine: TimeSpine,
    ): { total: number[]; groups: Map<string, GroupedCountInput> } => {
      const total = Array<number>(spine.buckets.length).fill(0);
      const groups = new Map<string, GroupedCountInput>();
      for (const f of items) {
        const key = bucketKeyForDate(f.activityDay, ctx.granularity);
        const idx = spine.indexByKey.get(key);
        if (idx === undefined) continue;
        total[idx] = (total[idx] ?? 0) + 1;

        if (groupBy) {
          const gKey =
            groupBy === "carrier"
              ? f.carrierKey
              : groupBy === "shipmentStatus"
                ? f.status
                : f.vendorKey;
          const gLabel =
            groupBy === "carrier"
              ? f.carrierLabel
              : groupBy === "shipmentStatus"
                ? f.status.replaceAll("_", " ")
                : f.vendorLabel;
          let entry = groups.get(gKey);
          if (!entry) {
            entry = {
              key: gKey,
              label: gLabel,
              values: Array<number>(spine.buckets.length).fill(0),
              drillFilter:
                groupBy === "carrier" && !gKey.startsWith("__")
                  ? { carrier: gKey }
                  : null,
            };
            groups.set(gKey, entry);
          }
          entry.values[idx] = (entry.values[idx] ?? 0) + 1;
        }
      }
      return { total, groups };
    };

    const current = buildCounts(facts, ctx.spine);
    const previous =
      ctx.compareRange && ctx.compareSpine
        ? buildCounts(
            await queryShipmentFacts(
              db,
              ctx.compareRange.dateFrom,
              ctx.compareRange.dateTo,
              ctx.request.filters?.carrier,
            ),
            ctx.compareSpine,
          )
        : null;

    if (!groupBy) {
      const total = sumNumbers(current.total);
      const compareTotal = previous ? sumNumbers(previous.total) : null;
      return {
        series: [
          {
            id: ctx.requestId,
            requestId: ctx.requestId,
            metric,
            label: ctx.descriptor.label,
            unit: "count",
            missingPolicy: "zero",
            aggregation: "count",
            breakdownKey: null,
            breakdownLabel: null,
            emoji: null,
            colorToken: paletteTokenAt(ctx.seriesIndex),
            pattern: null,
            isRemainder: false,
            values: current.total,
            compareValues: previous
              ? pairCompareValues(previous.total, ctx.spine.buckets.length)
              : null,
            total,
            compareTotal,
            count: total,
            drillFilter: null,
          },
        ],
        warnings: [],
      };
    }

    const compareMap = previous
      ? new Map([...previous.groups.entries()].map(([k, g]) => [k, g.values]))
      : undefined;

    return {
      series: foldGroupedCounts(
        ctx,
        [...current.groups.values()],
        ctx.request.topN ?? 7,
        compareMap,
      ),
      warnings: [],
    };
  }

  // Evidence-backed transit p50 / p90 hours.
  const q = metric === "shipments_transit_p50_hours" ? 0.5 : 0.9;
  const agg = metric === "shipments_transit_p50_hours" ? "p50" : "p90";
  const deliveredFacts = facts.filter(
    (f) => f.deliveredDay !== null && f.transitHours !== null,
  );

  if (!groupBy) {
    const perBucket: number[][] = Array.from(
      { length: ctx.spine.buckets.length },
      () => [],
    );
    const allHours: number[] = [];
    for (const f of deliveredFacts) {
      const idx = ctx.spine.indexByKey.get(
        bucketKeyForDate(f.deliveredDay!, ctx.granularity),
      );
      if (idx === undefined) continue;
      perBucket[idx]!.push(f.transitHours!);
      allHours.push(f.transitHours!);
    }
    return {
      series: [
        {
          id: ctx.requestId,
          requestId: ctx.requestId,
          metric,
          label: ctx.descriptor.label,
          unit: "hours",
          missingPolicy: "gap",
          aggregation: agg,
          breakdownKey: null,
          breakdownLabel: null,
          emoji: null,
          colorToken: paletteTokenAt(ctx.seriesIndex),
          pattern: null,
          isRemainder: false,
          values: perBucket.map((vals) => percentile(vals, q)),
          compareValues: null,
          total: percentile(allHours, q),
          compareTotal: null,
          count: allHours.length,
          drillFilter: null,
          meta: { sampleCount: allHours.length },
        },
      ],
      warnings: [],
    };
  }

  // Grouped by carrier
  const byCarrier = new Map<
    string,
    { label: string; perBucket: number[][]; all: number[] }
  >();
  for (const f of deliveredFacts) {
    const idx = ctx.spine.indexByKey.get(
      bucketKeyForDate(f.deliveredDay!, ctx.granularity),
    );
    if (idx === undefined) continue;
    let entry = byCarrier.get(f.carrierKey);
    if (!entry) {
      entry = {
        label: f.carrierLabel,
        perBucket: Array.from({ length: ctx.spine.buckets.length }, () => []),
        all: [],
      };
      byCarrier.set(f.carrierKey, entry);
    }
    entry.perBucket[idx]!.push(f.transitHours!);
    entry.all.push(f.transitHours!);
  }

  const ranked = [...byCarrier.entries()]
    .sort((a, b) => b[1].all.length - a[1].all.length)
    .slice(0, ctx.request.topN ?? 6);

  return {
    series: ranked.map(([key, entry], idx) => ({
      id: `${ctx.requestId}:${key}`,
      requestId: ctx.requestId,
      metric,
      label: entry.label,
      unit: "hours",
      missingPolicy: "gap",
      aggregation: agg,
      breakdownKey: key,
      breakdownLabel: entry.label,
      emoji: null,
      colorToken: paletteTokenAt(ctx.seriesIndex + idx),
      pattern: null,
      isRemainder: false,
      values: entry.perBucket.map((vals) => percentile(vals, q)),
      compareValues: null,
      total: percentile(entry.all, q),
      compareTotal: null,
      count: entry.all.length,
      drillFilter: key.startsWith("__") ? null : { carrier: key },
      meta: { sampleCount: entry.all.length },
    })),
    warnings: [],
  };
}

async function querySimpleEntityCounts(
  db: Database,
  metric: Exclude<
    EntityMetricId,
    | "shipments_count"
    | "shipments_transit_p50_hours"
    | "shipments_transit_p90_hours"
  >,
  dateFrom: string,
  dateTo: string,
  spine: TimeSpine,
  granularity: PlotSourceContext["granularity"],
  groupBy: PlotSourceContext["request"]["groupBy"],
  filters?: PlotSourceContext["request"]["filters"],
): Promise<{ total: number[]; groups: Map<string, GroupedCountInput> }> {
  const total = Array<number>(spine.buckets.length).fill(0);
  const groups = new Map<string, GroupedCountInput>();

  const record = (
    day: string,
    count: number,
    gKey?: string,
    gLabel?: string,
    drillFilter?: Record<string, string> | null,
  ) => {
    const idx = spine.indexByKey.get(bucketKeyForDate(day, granularity));
    if (idx === undefined) return;
    total[idx] = (total[idx] ?? 0) + count;
    if (gKey && gLabel) {
      let entry = groups.get(gKey);
      if (!entry) {
        entry = {
          key: gKey,
          label: gLabel,
          values: Array<number>(spine.buckets.length).fill(0),
          drillFilter: drillFilter ?? null,
        };
        groups.set(gKey, entry);
      }
      entry.values[idx] = (entry.values[idx] ?? 0) + count;
    }
  };

  if (metric === "purchases_count") {
    const dayExpr = sql<string>`to_char(${purchase.date}, 'YYYY-MM-DD')`;
    const vendorFilter = filters?.vendor;
    if (groupBy === "vendor") {
      const rows = await getDb(db)
        .select({
          day: dayExpr,
          code: sql<string>`coalesce(${vendor.shortcode}, '__no_vendor__')`,
          name: sql<string>`coalesce(${vendor.name}, 'No vendor')`,
          count: sql<number>`count(*)::int`.mapWith(Number),
        })
        .from(purchase)
        .leftJoin(
          vendor,
          and(eq(purchase.vendorId, vendor.id), notDeleted(vendor)),
        )
        .where(
          and(
            notDeleted(purchase),
            isNotNull(purchase.date),
            gte(purchase.date, dateFrom),
            lte(purchase.date, dateTo),
            vendorFilter ? eq(vendor.shortcode, vendorFilter) : undefined,
          ),
        )
        .groupBy(sql`1, 2, 3`);
      for (const r of rows) {
        record(
          r.day,
          r.count,
          r.code,
          r.name,
          r.code.startsWith("__") ? null : { vendor: r.code },
        );
      }
    } else if (vendorFilter) {
      const rows = await getDb(db)
        .select({
          day: dayExpr,
          count: sql<number>`count(*)::int`.mapWith(Number),
        })
        .from(purchase)
        .innerJoin(
          vendor,
          and(eq(purchase.vendorId, vendor.id), notDeleted(vendor)),
        )
        .where(
          and(
            notDeleted(purchase),
            isNotNull(purchase.date),
            gte(purchase.date, dateFrom),
            lte(purchase.date, dateTo),
            eq(vendor.shortcode, vendorFilter),
          ),
        )
        .groupBy(sql`1`);
      for (const r of rows) record(r.day, r.count);
    } else {
      const rows = await getDb(db)
        .select({
          day: dayExpr,
          count: sql<number>`count(*)::int`.mapWith(Number),
        })
        .from(purchase)
        .where(
          and(
            notDeleted(purchase),
            isNotNull(purchase.date),
            gte(purchase.date, dateFrom),
            lte(purchase.date, dateTo),
          ),
        )
        .groupBy(sql`1`);
      for (const r of rows) record(r.day, r.count);
    }
    return { total, groups };
  }

  if (metric === "meals_count") {
    const dayExpr = sql<string>`to_char(${meal.date}, 'YYYY-MM-DD')`;
    const rows = await getDb(db)
      .select({
        day: dayExpr,
        count: sql<number>`count(*)::int`.mapWith(Number),
      })
      .from(meal)
      .where(
        and(notDeleted(meal), gte(meal.date, dateFrom), lte(meal.date, dateTo)),
      )
      .groupBy(sql`1`);
    for (const r of rows) record(r.day, r.count);
    return { total, groups };
  }

  if (metric === "tasks_completed_count") {
    const dayExpr = sql<string>`to_char(${task.completedOn}, 'YYYY-MM-DD')`;
    const projectFilter = filters?.project;
    if (groupBy === "project") {
      const rows = await getDb(db)
        .select({
          day: dayExpr,
          code: sql<string>`coalesce(${project.shortcode}, '__no_project__')`,
          name: sql<string>`coalesce(${project.name}, 'No project')`,
          count: sql<number>`count(*)::int`.mapWith(Number),
        })
        .from(task)
        .leftJoin(
          project,
          and(eq(task.projectId, project.id), notDeleted(project)),
        )
        .where(
          and(
            notDeleted(task),
            isNotNull(task.completedOn),
            gte(task.completedOn, dateFrom),
            lte(task.completedOn, dateTo),
            projectFilter ? eq(project.shortcode, projectFilter) : undefined,
          ),
        )
        .groupBy(sql`1, 2, 3`);
      for (const r of rows) {
        record(
          r.day,
          r.count,
          r.code,
          r.name,
          r.code.startsWith("__") ? null : { project: r.code },
        );
      }
    } else if (projectFilter) {
      const rows = await getDb(db)
        .select({
          day: dayExpr,
          count: sql<number>`count(*)::int`.mapWith(Number),
        })
        .from(task)
        .innerJoin(
          project,
          and(eq(task.projectId, project.id), notDeleted(project)),
        )
        .where(
          and(
            notDeleted(task),
            isNotNull(task.completedOn),
            gte(task.completedOn, dateFrom),
            lte(task.completedOn, dateTo),
            eq(project.shortcode, projectFilter),
          ),
        )
        .groupBy(sql`1`);
      for (const r of rows) record(r.day, r.count);
    } else {
      const rows = await getDb(db)
        .select({
          day: dayExpr,
          count: sql<number>`count(*)::int`.mapWith(Number),
        })
        .from(task)
        .where(
          and(
            notDeleted(task),
            isNotNull(task.completedOn),
            gte(task.completedOn, dateFrom),
            lte(task.completedOn, dateTo),
          ),
        )
        .groupBy(sql`1`);
      for (const r of rows) record(r.day, r.count);
    }
    return { total, groups };
  }

  if (metric === "garden_entries_count") {
    const dayExpr = sql<string>`to_char(${gardenEntry.observedOn}, 'YYYY-MM-DD')`;
    const rows = await getDb(db)
      .select({
        day: dayExpr,
        count: sql<number>`count(*)::int`.mapWith(Number),
      })
      .from(gardenEntry)
      .where(
        and(
          notDeleted(gardenEntry),
          gte(gardenEntry.observedOn, dateFrom),
          lte(gardenEntry.observedOn, dateTo),
        ),
      )
      .groupBy(dayExpr);
    for (const r of rows) record(r.day, r.count);
    return { total, groups };
  }

  // inventory_received_count
  const dayExpr = sql<string>`to_char(${householdDaySql(inventoryEntry.createdAt)}, 'YYYY-MM-DD')`;
  const rows = await getDb(db)
    .select({
      day: dayExpr,
      count: sql<number>`count(*)::int`.mapWith(Number),
    })
    .from(inventoryEntry)
    .where(
      and(
        notDeleted(inventoryEntry),
        gte(inventoryEntry.createdAt, householdDateTime(dateFrom)),
        lt(
          inventoryEntry.createdAt,
          householdDateTime(shiftPlainDate(dateTo, 1)),
        ),
      ),
    )
    .groupBy(dayExpr);
  for (const r of rows) record(r.day, r.count);
  return { total, groups };
}

export async function runEntityPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const metric = ctx.request.metric as EntityMetricId;
  if (
    metric === "shipments_count" ||
    metric === "shipments_transit_p50_hours" ||
    metric === "shipments_transit_p90_hours"
  ) {
    return runShipmentsPlot(ctx, metric);
  }

  const db = ctx.operationContext.db;
  const current = await querySimpleEntityCounts(
    db,
    metric,
    ctx.dateFrom,
    ctx.dateTo,
    ctx.spine,
    ctx.granularity,
    ctx.request.groupBy,
    ctx.request.filters,
  );
  const previous =
    ctx.compareRange && ctx.compareSpine
      ? await querySimpleEntityCounts(
          db,
          metric,
          ctx.compareRange.dateFrom,
          ctx.compareRange.dateTo,
          ctx.compareSpine,
          ctx.granularity,
          ctx.request.groupBy,
          ctx.request.filters,
        )
      : null;

  if (!ctx.request.groupBy) {
    const total = sumNumbers(current.total);
    const compareTotal = previous ? sumNumbers(previous.total) : null;
    return {
      series: [
        {
          id: ctx.requestId,
          requestId: ctx.requestId,
          metric,
          label: ctx.descriptor.label,
          unit: "count",
          missingPolicy: "zero",
          aggregation: "count",
          breakdownKey: null,
          breakdownLabel: null,
          emoji: null,
          colorToken: paletteTokenAt(ctx.seriesIndex),
          pattern: null,
          isRemainder: false,
          values: current.total,
          compareValues: previous
            ? pairCompareValues(previous.total, ctx.spine.buckets.length)
            : null,
          total,
          compareTotal,
          count: total,
          drillFilter: null,
        },
      ],
      warnings: [],
    };
  }

  const compareMap = previous
    ? new Map([...previous.groups.entries()].map(([k, g]) => [k, g.values]))
    : undefined;

  return {
    series: foldGroupedCounts(
      ctx,
      [...current.groups.values()],
      ctx.request.topN ?? 7,
      compareMap,
    ),
    warnings: [],
  };
}
