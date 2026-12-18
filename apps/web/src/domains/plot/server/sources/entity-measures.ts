import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  ENTITY_ANALYTICS_MEASURE_BY_ID,
  type CompiledEntityAnalyticsMeasure,
  type PlotDrillFilter,
  type PlotDrillTarget,
} from "@cubby/schemas/plot";
import { runPurpose } from "@cubby/schemas/run-fields";
import {
  CURRENT_MEMBER_FILTER,
  UNRESOLVABLE_ENTITY_FILTER,
} from "@cubby/schemas/values/filter";
import { and, sql } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { type EntityKernelEntity } from "~/server/entity-kernel/contracts";
import {
  loadEmailCoverageWindowHook,
  loadEntityScaffold,
  resolveCurrentMemberLedgerParty,
} from "~/server/entity-kernel/plugins";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { entitySubtreeToggle } from "~/server/generic/list/repo/declared-filters";
import { readGroupedQuery } from "~/server/generic/list/repo/grouped-query";
import { withListGroupBy } from "~/server/generic/list/repo/list";
import { descriptorsFor } from "~/server/generic/list/repo/predicate-compiler";

import {
  foldSeries,
  type BucketedFactGroup,
  type BucketedFacts,
} from "../fold";
import { bucketKeyForDate, type TimeSpine } from "../spine";
import { type PlotSourceContext, type PlotSourceResult } from "../types";

type Dimension = CompiledEntityAnalyticsMeasure["dimensions"][number];

async function prepareEntityCount(
  ctx: PlotSourceContext,
  measure: CompiledEntityAnalyticsMeasure,
  dimensionOverride?: Dimension,
) {
  // The generator requires every measure to name a bound kernel repository.
  const entity = measure.entity as EntityKernelEntity;
  const { dateField } = measure;
  const scaffold = await loadEntityScaffold(entity);
  const table = SHORTCODE_TABLE[entity];
  const { db, actorContext, usdaClient } = ctx.operationContext;
  const dimension =
    dimensionOverride ??
    measure.dimensions.find(({ groupBy }) => groupBy === ctx.request.groupBy);
  const descriptors = descriptorsFor(entity);
  const date = descriptors.find(
    ({ columnId }) => columnId === measure.dateFilterId,
  );
  if (date?.wire.kind !== "range") {
    throw new Error(`Missing date range filter for ${measure.id}`);
  }
  const { from, to } = date.wire;
  const filters: Record<string, unknown> = {};
  const drillFilters: PlotDrillFilter[] = [];
  const addFilter = (
    filterId: string,
    value: string[] | boolean,
    drillValue = value,
  ) => {
    const descriptor = descriptors.find(
      ({ columnId }) => columnId === filterId,
    );
    if (descriptor?.wire.kind !== "param") {
      throw new Error(`Missing filter ${filterId} for ${measure.id}`);
    }
    filters[descriptor.wire.name] = value;
    drillFilters.push({ id: filterId, value: drillValue });

    const subtree = entitySubtreeToggle(entity)(filterId);
    if (subtree) {
      filters[subtree.key] = false;
      drillFilters.push({ id: subtree.key, value: false });
    }
  };
  for (const { key, filterId } of measure.filters) {
    const value = ctx.request.filters?.[key];
    if (key === "ledgerPartyId" && value === CURRENT_MEMBER_FILTER) {
      const party = await resolveCurrentMemberLedgerParty(db, actorContext);
      addFilter(
        filterId,
        [party?.shortcode ?? UNRESOLVABLE_ENTITY_FILTER],
        [value],
      );
    } else if (typeof value === "string") {
      addFilter(filterId, [value]);
    } else if (typeof value === "boolean") {
      addFilter(filterId, value);
    }
  }
  // An explicit purpose selects operational history in the Run repository.
  // Carry the same population through rollup and drill readers.
  if (entity === "run" && ctx.request.filters?.purpose === undefined)
    addFilter("purpose", [...runPurpose.options]);
  const dimensionDescriptor = descriptors.find(
    ({ columnId }) => columnId === dimension?.filterId,
  );
  const dimensionSubtree = dimension
    ? entitySubtreeToggle(entity)(dimension.filterId)
    : undefined;
  const drill = (groupKey?: string): PlotDrillTarget => ({
    entity,
    filters:
      dimension && groupKey !== undefined
        ? [
            ...drillFilters.filter(
              ({ id }) =>
                id !== dimension.filterId && id !== dimensionSubtree?.key,
            ),
            {
              id: dimension.filterId,
              value:
                dimensionDescriptor?.kind === "boolean"
                  ? groupKey === "true"
                  : [groupKey],
            },
            ...(dimensionSubtree
              ? [{ id: dimensionSubtree.key, value: false }]
              : []),
          ]
        : drillFilters,
    supportsPivot: true,
    pivotGroupBy: dimension?.field,
    dateFilterId: date.columnId,
  });

  async function readPeriod(spine: TimeSpine, keys?: readonly string[]) {
    const request = withListGroupBy(
      {
        ...filters,
        [from]: spine.effectiveDateFrom,
        [to]: spine.effectiveDateTo,
      },
      [
        ...(dimension ? [{ key: dimension.field }] : []),
        { key: dateField, bucket: ctx.granularity },
      ],
    );
    // The scaffold compiles declared filters, root soft deletes and group SQL
    // through the same path as the entity list and pivot.
    const coverageWindow =
      keys && dimensionOverride?.field === "coverageVendorId"
        ? await (
            await loadEmailCoverageWindowHook()
          )(db, keys, spine.effectiveDateFrom, spine.effectiveDateTo)
        : undefined;
    const listContext = (
      await scaffold.context(
        db,
        {
          filters: request,
          // A count skips canonical record titles and derived grouping inputs.
          readIntent: "page",
          includeMetrics: false,
        },
        coverageWindow,
        { projection: false },
      )
    ).withReader({ actor: actorContext, usdaClient });
    const groups = scaffold.group(request, listContext);
    const groupKey = groups[0]?.key;
    return readGroupedQuery({
      db,
      source: table,
      id: sql`${table.id}`,
      code: sql`${table.shortcode}`,
      where: and(
        scaffold.where(request, { context: listContext }),
        keys && groupKey
          ? sql`${groupKey} = ANY(${textArrayParam(keys)})`
          : undefined,
      ),
      groups,
      metrics: [],
      order: [sql`${table.id}`],
      limit: 0,
      offset: 0,
    });
  }

  return { dimension, drill, readPeriod };
}

export async function runEntityPlotSource(
  ctx: PlotSourceContext,
  measure = ENTITY_ANALYTICS_MEASURE_BY_ID.get(ctx.request.metric),
): Promise<PlotSourceResult> {
  if (!measure)
    throw new Error(`No list scaffold for plot measure ${ctx.request.metric}`);
  const { dimension, drill, readPeriod } = await prepareEntityCount(
    ctx,
    measure,
  );

  async function facts(spine: TimeSpine): Promise<BucketedFacts> {
    const result = await readPeriod(spine);
    const bucketTotals = Array<number>(spine.buckets.length).fill(0);
    const groups = new Map<string, BucketedFactGroup>();
    const indexForDay = (day: string) =>
      spine.indexByKey.get(bucketKeyForDate(day, ctx.granularity));
    for (const row of dimension ? result.margins : result.groups) {
      const [day] = row.path;
      if (!day) continue;
      const index = indexForDay(day);
      if (index !== undefined) bucketTotals[index] = row.count;
    }
    if (dimension) {
      for (const { path, label, count } of result.groups) {
        const [key, day] = path;
        if (key === undefined || day !== undefined) continue;
        groups.set(key, {
          key,
          label,
          count,
          values: Array<number>(spine.buckets.length).fill(0),
          resolution: key === FILTER_NONE ? "unresolved" : undefined,
          drill: drill(key),
        });
      }
      for (const { path, count } of result.groups) {
        const [key, day] = path;
        if (key === undefined || day === undefined) continue;
        const index = indexForDay(day);
        const group = groups.get(key);
        if (group && index !== undefined) group.values[index] = count;
      }
    }
    return {
      groups: [...groups.values()],
      bucketTotals,
      count: result.count,
      total: result.count,
      drill: drill(),
    };
  }

  const current = await facts(ctx.spine);
  const previous = ctx.compareSpine ? await facts(ctx.compareSpine) : null;
  return {
    series: foldSeries(ctx, current, { previous, emitRollup: true }),
    warnings: [],
  };
}

export async function readEntitySparklineBuckets(
  ctx: PlotSourceContext,
  keys: readonly string[],
) {
  const measure = ENTITY_ANALYTICS_MEASURE_BY_ID.get(ctx.request.metric);
  if (!measure) throw new Error(`No entity measure for ${ctx.request.metric}`);
  // Mail coverage can attribute one Email to multiple Vendors. Independent
  // sparklines count that membership without advertising an additive stack.
  const coverageVendor: Dimension | undefined =
    ctx.request.metric === "email.count"
      ? {
          groupBy: "vendor",
          field: "coverageVendorId",
          filterId: "coverageVendorId",
        }
      : undefined;
  const { readPeriod } = await prepareEntityCount(ctx, measure, coverageVendor);
  const { groups } = await readPeriod(ctx.spine, keys);
  return groups.flatMap(({ path: [key, day], count }) =>
    key !== undefined && day !== undefined ? [{ key, day, value: count }] : [],
  );
}
