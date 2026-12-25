import { z } from "zod";
import {
  plotDefaultChartSchema,
  plotDomainSchema,
  plotFilterKeySchema,
  plotGroupBySchema,
  plotUnitSchema,
} from "../../plot-primitives";
import type { SchemaPrimitives } from "./primitives";

export const buildAnalyticsSchemas = (p: SchemaPrimitives) => {
  const { nonEmptyString, bool } = p;

  const entityAnalyticsDimensionSchema = z.strictObject({
    groupBy: plotGroupBySchema,
    /** Grouping choice key compiled on the entity's `listFields.grouping`. */
    field: nonEmptyString(),
    /** Declared filter descriptor `columnId` emitted in typed `DrillTarget`s. */
    filterId: nonEmptyString(),
  });

  const entityAnalyticsFilterBindingSchema = z.strictObject({
    key: plotFilterKeySchema,
    /** Declared filter descriptor `columnId` this plot filter compiles through. */
    filterId: nonEmptyString(),
  });

  /**
   * One entity-declared time-series measure compiled into `readGroupedQuery`.
   * Wire id is `${entity}.${id}` (for example `task.completed`, `purchase.count`).
   */
  const entityAnalyticsMeasureSchema = z.strictObject({
    id: nonEmptyString(),
    label: nonEmptyString(),
    shortLabel: nonEmptyString(),
    domain: plotDomainSchema,
    description: nonEmptyString(),
    /** Declared date or timestamp field on the entity (`listFields.grouping`). */
    dateField: nonEmptyString(),
    /** Count the records, or add up one stored number field in its unit. */
    value: z
      .union([
        z.literal("count"),
        z.strictObject({ sum: nonEmptyString(), unit: plotUnitSchema }),
      ])
      .default("count"),
    defaultChart: plotDefaultChartSchema.default("bar"),
    countNoun: z.tuple([nonEmptyString(), nonEmptyString()]),
    dimensions: z.array(entityAnalyticsDimensionSchema).optional().default([]),
    filters: z.array(entityAnalyticsFilterBindingSchema).optional().default([]),
    /**
     * Which records the measure reads, as declared list filters, so a drill
     * opens the same records. A request or drill on the same filter replaces it.
     */
    population: z
      .array(
        z.strictObject({
          filterId: nonEmptyString(),
          values: z.array(nonEmptyString()).min(1),
        }),
      )
      .optional()
      .default([]),
    supportsCompare: bool().optional().default(true),
  });

  const entityAnalyticsMetadataSchema = z.strictObject({
    measures: z.array(entityAnalyticsMeasureSchema).optional().default([]),
  });

  return {
    entityAnalyticsMetadataSchema,
  };
};
