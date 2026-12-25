import { entityFieldModels } from "@cubby/schemas/entity-fields";
import { FILTER_ANY, FILTER_NONE } from "@cubby/schemas/filter-sentinel-fields";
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
import { and, getTableName, sql } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { type EntityKernelEntity } from "~/server/entity-kernel/contracts";
import {
  loadEmailCoverageWindowHook,
  loadEntityScaffold,
  resolveCurrentMemberLedgerParty,
} from "~/server/entity-kernel/plugins";
import { SHORTCODE_TABLE } from "~/server/generated/shortcode-tables.gen";
import { entitySubtreeToggle } from "~/server/generic/list/repo/declared-filters";
import {
  storedFieldValueSql,
  type ListGroupSql,
} from "~/server/generic/list/repo/field-compiler";
import { readGroupedQuery } from "~/server/generic/list/repo/grouped-query";
import { withListGroupBy } from "~/server/generic/list/repo/list";
import { descriptorsFor } from "~/server/generic/list/repo/predicate-compiler";

import {
  foldEntityPivot,
  indexGroupedQueryPeriod,
  MAX_ENTITY_PIVOT_DRILL_OTHER_KEYS,
  requestedEntityPivotMargins,
  type EntityPivotDimension,
  type EntityPivotDrillBuilder,
  type EntityPivotPathDrillSegment,
  type EntityPivotPeriodSnapshot,
} from "../entity-pivot";
import { OTHER_BUCKET } from "../fold";
import { type TimeSpine } from "../spine";
import {
  memoizePlotQuery,
  type PlotSourceContext,
  type PlotSourceResult,
} from "../types";

type Dimension = CompiledEntityAnalyticsMeasure["dimensions"][number];

interface EntityPlotSegmentFilterContext {
  readonly segment: EntityPivotPathDrillSegment;
  /** Current-period sibling keys under the same parent prefix. */
  readonly siblingKeys: readonly string[];
  readonly maxDrillOtherKeys: number;
}

export interface EntityPlotSourceOptions {
  /** Optional hook to customize compiled group SQL for a measure. */
  readonly customizeGroup?: (group: ListGroupSql) => ListGroupSql;
  /**
   * Optional hook to override a drill segment's list filter.
   * Return `undefined` to fall back to the default builder, `null` when the
   * segment cannot be expressed cleanly via list filters, or a filter to emit.
   */
  readonly resolveSegmentFilter?: (
    context: EntityPlotSegmentFilterContext,
  ) => PlotDrillFilter | null | undefined;
}

function resolveRequestedDimensions(
  ctx: PlotSourceContext,
  measure: CompiledEntityAnalyticsMeasure,
  dimensionOverride?: Dimension,
): EntityPivotDimension[] {
  if (dimensionOverride) return [dimensionOverride];
  const requested = ctx.request.dimensions?.length
    ? ctx.request.dimensions
    : ctx.request.groupBy
      ? [ctx.request.groupBy]
      : [];
  const byGroupBy = new Map(measure.dimensions.map((d) => [d.groupBy, d]));
  return requested.map((groupBy) => {
    const resolved = byGroupBy.get(groupBy);
    if (!resolved) {
      throw new Error(
        `Measure ${measure.id} does not support dimension ${groupBy}`,
      );
    }
    return resolved;
  });
}

/** The stored number a summed measure adds up. */
function storedNumberSql(entity: EntityKernelEntity, key: string) {
  const { storage } = entityFieldModels[entity];
  const stored = storage.find((column) => column.key === key);
  if (!stored) throw new Error(`${entity}.${key} is not a stored number`);
  return storedFieldValueSql(
    entity,
    `"${getTableName(SHORTCODE_TABLE[entity])}"`,
    stored.column,
  );
}

async function prepareEntityMeasure(
  ctx: PlotSourceContext,
  measure: CompiledEntityAnalyticsMeasure,
  dimensionOverride?: Dimension,
  options?: EntityPlotSourceOptions,
) {
  // The generator requires every measure to name a bound kernel repository.
  const entity = measure.entity as EntityKernelEntity;
  const { dateField } = measure;
  const scaffold = await loadEntityScaffold(entity);
  const table = SHORTCODE_TABLE[entity];
  const { db, actorContext, usdaClient } = ctx.operationContext;
  const dimensions = resolveRequestedDimensions(
    ctx,
    measure,
    dimensionOverride,
  );
  const descriptors = descriptorsFor(entity);
  const descriptorById = new Map(descriptors.map((d) => [d.columnId, d]));
  const date = descriptorById.get(measure.dateFilterId);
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
    const descriptor = descriptorById.get(filterId);
    if (descriptor?.wire.kind !== "param") {
      throw new Error(`Missing filter ${filterId} for ${measure.id}`);
    }
    // A list reads "Any value" from the filter's presence field, not its values.
    if (Array.isArray(value) && value[0] === FILTER_ANY && descriptor.nullable)
      filters[descriptor.nullable.field] = "has";
    else filters[descriptor.wire.name] = value;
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
  for (const { filterId, values } of measure.population)
    if (!drillFilters.some(({ id }) => id === filterId))
      addFilter(filterId, [...values]);
  // An explicit purpose selects operational history in the Run repository.
  // Carry the same population through rollup and drill readers.
  if (entity === "run" && ctx.request.filters?.purpose === undefined)
    addFilter("purpose", [...runPurpose.options]);

  const subtreeToggle = entitySubtreeToggle(entity);
  const createBuildDrill =
    (current?: EntityPivotPeriodSnapshot): EntityPivotDrillBuilder =>
    (segments, nextDimension): PlotDrillTarget | null => {
      let combined = [...drillFilters];
      for (let index = 0; index < segments.length; index++) {
        const segment = segments[index]!;
        const dimDescriptor = descriptorById.get(segment.dimension.filterId);
        const dimSubtree = subtreeToggle(segment.dimension.filterId);
        combined = combined.filter(
          ({ id }) =>
            id !== segment.dimension.filterId && id !== dimSubtree?.key,
        );

        if (options?.resolveSegmentFilter) {
          const parentKey = JSON.stringify(
            segments.slice(0, index).map((parent) => parent.key),
          );
          const siblingKeys = current
            ? (current.childrenByParent.get(parentKey) ?? [])
                .map((id) => current.nodes.get(id)?.key)
                .filter((key): key is string => key !== undefined)
            : [];
          const custom = options.resolveSegmentFilter({
            segment,
            siblingKeys,
            maxDrillOtherKeys: MAX_ENTITY_PIVOT_DRILL_OTHER_KEYS,
          });
          if (custom === null) return null;
          if (custom !== undefined) {
            combined.push(custom);
            if (dimSubtree) {
              combined.push({ id: dimSubtree.key, value: false });
            }
            continue;
          }
        }

        if (segment.key === OTHER_BUCKET) {
          if (
            !segment.otherKeys?.length ||
            segment.otherKeys.length > MAX_ENTITY_PIVOT_DRILL_OTHER_KEYS ||
            dimDescriptor?.kind === "boolean"
          ) {
            return null;
          }
          combined.push({
            id: segment.dimension.filterId,
            value: [...segment.otherKeys],
          });
        } else if (segment.key === FILTER_NONE) {
          if (dimDescriptor?.kind === "boolean") return null;
          combined.push({
            id: segment.dimension.filterId,
            value: [FILTER_NONE],
          });
        } else {
          combined.push({
            id: segment.dimension.filterId,
            value:
              dimDescriptor?.kind === "boolean"
                ? segment.key === "true"
                : [segment.key],
          });
        }

        if (dimSubtree) {
          combined.push({ id: dimSubtree.key, value: false });
        }
      }

      return {
        entity,
        filters: combined,
        supportsPivot: true,
        pivotGroupBy: nextDimension?.field ?? segments.at(-1)?.dimension.field,
        dateFilterId: date.columnId,
      };
    };

  const queryGroupBy = [
    ...dimensions.map(({ field }) => ({ key: field })),
    { key: dateField, bucket: ctx.granularity },
  ];
  const queryDimensionKeys = queryGroupBy.map(({ key }) => key);

  async function readPeriod(spine: TimeSpine, keys?: readonly string[]) {
    const cacheKey = JSON.stringify([
      "entity-measure",
      entity,
      measure.id,
      ctx.granularity,
      spine.effectiveDateFrom,
      spine.effectiveDateTo,
      queryDimensionKeys,
      filters,
      keys ?? null,
    ]);
    return memoizePlotQuery(ctx, cacheKey, async () => {
      const request = withListGroupBy(
        {
          ...filters,
          [from]: spine.effectiveDateFrom,
          [to]: spine.effectiveDateTo,
        },
        queryGroupBy,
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
      const compiledGroups = scaffold.group(request, listContext);
      const groups = options?.customizeGroup
        ? compiledGroups.map(options.customizeGroup)
        : compiledGroups;
      const groupKey = groups[0]?.key;
      const margins = keys
        ? []
        : requestedEntityPivotMargins(dimensions, dateField);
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
        margins,
        metrics:
          measure.value === "count"
            ? []
            : [
                {
                  key: measure.value.sum,
                  value: storedNumberSql(entity, measure.value.sum),
                },
              ],
        order: [sql`${table.id}`],
        limit: 0,
        offset: 0,
      });
    });
  }

  return { dimensions, queryDimensionKeys, createBuildDrill, readPeriod };
}

export async function runEntityPlotSource(
  ctx: PlotSourceContext,
  measure = ENTITY_ANALYTICS_MEASURE_BY_ID.get(ctx.request.metric),
  options?: EntityPlotSourceOptions,
): Promise<PlotSourceResult> {
  if (!measure)
    throw new Error(`No list scaffold for plot measure ${ctx.request.metric}`);
  const { dimensions, queryDimensionKeys, createBuildDrill, readPeriod } =
    await prepareEntityMeasure(ctx, measure, undefined, options);

  const loadSnapshot = async (spine: TimeSpine) =>
    indexGroupedQueryPeriod({
      result: await readPeriod(spine),
      spine,
      granularity: ctx.granularity,
      dimensions,
      dateField: measure.dateField,
      queryDimensionKeys,
      sumKey: measure.value === "count" ? null : measure.value.sum,
    });

  const current = await loadSnapshot(ctx.spine);
  const previous = ctx.compareSpine
    ? await loadSnapshot(ctx.compareSpine)
    : null;
  return foldEntityPivot({
    ctx,
    dimensions,
    current,
    previous,
    buildDrill: createBuildDrill(current),
  });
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
  const { readPeriod } = await prepareEntityMeasure(
    ctx,
    measure,
    coverageVendor,
  );
  const { groups } = await readPeriod(ctx.spine, keys);
  return groups.flatMap(({ path: [key, day], count }) =>
    key !== undefined && day !== undefined ? [{ key, day, value: count }] : [],
  );
}
