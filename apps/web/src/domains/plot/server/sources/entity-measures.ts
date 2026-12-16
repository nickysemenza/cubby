import { FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
import {
  ENTITY_ANALYTICS_MEASURE_BY_ID,
  type PlotDrillFilter,
  type PlotDrillTarget,
} from "@cubby/schemas/plot";
import { sql } from "drizzle-orm";

import { gardenEntryScaffold } from "~/domains/garden/server/repo/garden";
import { inventoryScaffold } from "~/domains/inventory/server/repo/crud";
import { mealScaffold } from "~/domains/meal/server/repo/crud";
import { purchaseScaffold } from "~/domains/purchase/server/repo/purchase";
import { taskScaffold } from "~/domains/task/server/repo/lookup";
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

const scaffolds = {
  gardenEntry: gardenEntryScaffold,
  inventory: inventoryScaffold,
  meal: mealScaffold,
  purchase: purchaseScaffold,
  task: taskScaffold,
};

function hasScaffold(entity: string): entity is keyof typeof scaffolds {
  return Object.hasOwn(scaffolds, entity);
}

export async function runEntityPlotSource(
  ctx: PlotSourceContext,
): Promise<PlotSourceResult> {
  const measure = ENTITY_ANALYTICS_MEASURE_BY_ID.get(ctx.request.metric);
  if (!measure || !hasScaffold(measure.entity)) {
    throw new Error(`No list scaffold for plot measure ${ctx.request.metric}`);
  }
  const { entity, dateField } = measure;
  const scaffold = scaffolds[entity];
  const table = SHORTCODE_TABLE[entity];
  const db = ctx.operationContext.db;
  const dimension = measure.dimensions.find(
    ({ groupBy }) => groupBy === ctx.request.groupBy,
  );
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
  const addFilter = (filterId: string, value: string) => {
    const descriptor = descriptors.find(
      ({ columnId }) => columnId === filterId,
    );
    if (descriptor?.wire.kind !== "param") {
      throw new Error(`Missing filter ${filterId} for ${measure.id}`);
    }
    filters[descriptor.wire.name] = [value];
    drillFilters.push({ id: filterId, value: [value] });

    const subtree = entitySubtreeToggle(entity)(filterId);
    if (subtree) {
      filters[subtree.key] = false;
      drillFilters.push({ id: subtree.key, value: false });
    }
  };
  for (const { key, filterId } of measure.filters) {
    const value = ctx.request.filters?.[key];
    if (typeof value === "string") addFilter(filterId, value);
  }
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
            { id: dimension.filterId, value: [groupKey] },
            ...(dimensionSubtree
              ? [{ id: dimensionSubtree.key, value: false }]
              : []),
          ]
        : drillFilters,
    supportsPivot: true,
    pivotGroupBy: dimension?.field,
    dateFilterId: date.columnId,
  });

  async function readPeriod(spine: TimeSpine): Promise<BucketedFacts> {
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
    const listContext = await scaffold.context(db, {
      filters: request,
      readIntent: "count",
    });
    const result = await readGroupedQuery({
      db,
      source: table,
      id: sql`${table.id}`,
      code: sql`${table.shortcode}`,
      where: scaffold.where(request, { context: listContext }),
      groups: scaffold.group(request, listContext),
      metrics: [],
      order: [sql`${table.id}`],
      limit: 0,
      offset: 0,
    });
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

  const current = await readPeriod(ctx.spine);
  const previous = ctx.compareSpine ? await readPeriod(ctx.compareSpine) : null;
  return {
    series: foldSeries(ctx, current, { previous, emitRollup: true }),
    warnings: [],
  };
}
