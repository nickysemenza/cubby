import {
  locationId as locationIdSchema,
  type LocationId,
} from "@cubby/schemas/identifiers";
import { inventoryPlacement } from "@cubby/schemas/inventory";
import { type SQL, sql } from "drizzle-orm";
import { uniq } from "es-toolkit";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { inventoryEntry, location, product } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";

/**
 * Canonical live subtree rollup counts for one Location.
 *
 * Every location count surface (`loadLocationTree`, `buildLocationTree`,
 * `getLocationInventoryBreakdown`) reads from this single recursive CTE so
 * direct counts, child counts, and full recursive subtree totals cannot drift.
 */
export interface LocationSubtreeRollup {
  readonly locationId: LocationId;
  readonly directChildCount: number;
  readonly descendantCount: number;
  readonly directItemCount: number;
  readonly totalItemCount: number;
}

/** One live Location node in a subtree walk paired with its canonical rollup. */
export interface LocationSubtreeNode extends LocationSubtreeRollup {
  readonly id: LocationId;
  readonly parentId: LocationId | null;
  readonly shortcode: string;
  readonly name: string;
  readonly depth: number;
}

const stockPlacement = sqlEnumConstant(
  inventoryPlacement,
  inventoryPlacement.enum.stock,
);

const subtreeRollupRowSchema = z.object({
  locationId: locationIdSchema,
  directChildCount: z.coerce.number().int().nonnegative(),
  descendantCount: z.coerce.number().int().nonnegative(),
  directItemCount: z.coerce.number().int().nonnegative(),
  totalItemCount: z.coerce.number().int().nonnegative(),
});

export const subtreeNodeRowSchema = subtreeRollupRowSchema.extend({
  id: locationIdSchema,
  parentId: locationIdSchema.nullable(),
  shortcode: z.string(),
  name: z.string(),
  depth: z.coerce.number().int().nonnegative(),
});

/**
 * Canonical live-location recursive CTE.
 *
 * Walks the full live descendant subtree with no depth cap, excludes
 * soft-deleted locations at every step, and guards against malformed parent
 * cycles via `NOT (child."id" = ANY(s.path))`.
 */
const liveLocationSubtreeCte = (baseCondition: SQL): SQL => sql`
  location_subtree AS (
    SELECT
      l."id" AS "rootId",
      l."id" AS "nodeId",
      l."parentId" AS "parentId",
      l."shortcode" AS "shortcode",
      l."name" AS "name",
      0 AS depth,
      ARRAY[l."id"] AS path
    FROM ${location} l
    WHERE ${baseCondition}
      AND ${notDeleted("l")}

    UNION ALL

    SELECT
      s."rootId",
      child."id" AS "nodeId",
      child."parentId" AS "parentId",
      child."shortcode" AS "shortcode",
      child."name" AS "name",
      s.depth + 1 AS depth,
      s.path || child."id" AS path
    FROM location_subtree s
    INNER JOIN ${location} child ON child."parentId" = s."nodeId"
    WHERE ${notDeleted("child")}
      AND NOT (child."id" = ANY(s.path))
  )
`;

/**
 * Direct countable stock per visited location.
 * Excludes soft-deleted inventory entries, soft-deleted products, and
 * `installed` fixtures — matching `stockOnly()` and `loadStockItemsByLocation`.
 */
const directStockCte = (): SQL => sql`
  direct_stock AS (
    SELECT
      ie."locationId",
      COUNT(*)::int AS "directItemCount"
    FROM ${inventoryEntry} ie
    INNER JOIN ${product} p
      ON p."id" = ie."productId"
      AND ${notDeleted("p")}
    WHERE ${notDeleted("ie")}
      AND ie."placement" = ${stockPlacement}
      AND ie."locationId" IN (SELECT DISTINCT "nodeId" FROM location_subtree)
    GROUP BY ie."locationId"
  )
`;

/**
 * Load canonical subtree rollups (`directChildCount`, `descendantCount`,
 * `directItemCount`, `totalItemCount`) for each requested live location id.
 * Soft-deleted or nonexistent ids are omitted from the returned map.
 */
export const loadLocationSubtreeRollups = async (
  db: Database | DrizzleTransaction,
  locationIds: readonly LocationId[],
): Promise<Map<LocationId, LocationSubtreeRollup>> => {
  const uniqueIds = uniq(locationIds);
  const byId = new Map<LocationId, LocationSubtreeRollup>();
  if (uniqueIds.length === 0) return byId;

  const rows = z.array(subtreeRollupRowSchema).parse(
    await unwrapDb(db).execute(
      sql`
        WITH RECURSIVE
          ${liveLocationSubtreeCte(sql`l."id" = ANY(${uuidArrayParam(uniqueIds)})`)},
          ${directStockCte()}
        SELECT
          s."rootId" AS "locationId",
          COUNT(*) FILTER (WHERE s.depth = 1)::int AS "directChildCount",
          COUNT(*) FILTER (WHERE s.depth > 0)::int AS "descendantCount",
          COALESCE(MAX(CASE WHEN s.depth = 0 THEN ds."directItemCount" END), 0)::int AS "directItemCount",
          COALESCE(SUM(ds."directItemCount"), 0)::int AS "totalItemCount"
        FROM location_subtree s
        LEFT JOIN direct_stock ds ON ds."locationId" = s."nodeId"
        GROUP BY s."rootId"
      `,
      "objects",
    ),
  );

  for (const row of rows) {
    byId.set(row.locationId, row);
  }
  return byId;
};

/**
 * Load the full live location subtree under `rootId` (or the whole live forest
 * starting from parentless roots when `rootId` is omitted), ordered by
 * `(depth, name)`, with canonical subtree rollups computed for every node in
 * one recursive CTE pass.
 */
export const loadLocationSubtreeWithRollups = async (
  db: Database | DrizzleTransaction,
  rootId?: LocationId,
): Promise<LocationSubtreeNode[]> =>
  z
    .array(subtreeNodeRowSchema)
    .parse(await loadLocationSubtreeRows(db, rootId));

/**
 * {@link loadLocationSubtreeWithRollups}'s rows, unparsed, with `columns`
 * (expressions over the visited node's own row, aliased `loc`) selected in the
 * same pass, so a caller that also wants node columns needs no second
 * round trip keyed by the ids this pass found.
 */
export const loadLocationSubtreeRows = async (
  db: Database | DrizzleTransaction,
  rootId?: LocationId,
  columns?: SQL,
): Promise<unknown[]> => {
  const baseCondition = rootId
    ? sql`l."id" = ${rootId}`
    : sql`l."parentId" IS NULL`;

  return unwrapDb(db).execute(
    sql`
        WITH RECURSIVE
          ${liveLocationSubtreeCte(baseCondition)},
          ${directStockCte()},
          node_rollups AS (
            SELECT
              ancestor_id AS "locationId",
              COUNT(*) FILTER (
                WHERE s."parentId" = ancestor_id AND s."nodeId" <> ancestor_id
              )::int AS "directChildCount",
              COUNT(*) FILTER (WHERE s."nodeId" <> ancestor_id)::int AS "descendantCount",
              COALESCE(SUM(ds."directItemCount"), 0)::int AS "totalItemCount"
            FROM location_subtree s
            LEFT JOIN direct_stock ds ON ds."locationId" = s."nodeId"
            CROSS JOIN LATERAL unnest(s.path) AS ancestor_id
            GROUP BY ancestor_id
          )
        SELECT
          s."nodeId" AS "id",
          s."nodeId" AS "locationId",
          s."parentId" AS "parentId",
          s."shortcode" AS "shortcode",
          s."name" AS "name",
          s.depth AS "depth",
          COALESCE(nr."directChildCount", 0)::int AS "directChildCount",
          COALESCE(nr."descendantCount", 0)::int AS "descendantCount",
          COALESCE(ds."directItemCount", 0)::int AS "directItemCount",
          COALESCE(nr."totalItemCount", 0)::int AS "totalItemCount"
          ${columns ? sql`, ${columns}` : sql``}
        FROM location_subtree s
        ${columns ? sql`INNER JOIN ${location} loc ON loc."id" = s."nodeId"` : sql``}
        LEFT JOIN direct_stock ds ON ds."locationId" = s."nodeId"
        LEFT JOIN node_rollups nr ON nr."locationId" = s."nodeId"
        ORDER BY s.depth, s."name"
      `,
    "objects",
  );
};
