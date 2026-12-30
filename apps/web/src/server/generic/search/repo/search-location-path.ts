import { sql, type SQL } from "drizzle-orm";

import { liveAliasSql } from "~/server/lib/live-row";

/** Resolve each requested live location's path once, omitting retired ancestors. */
export const searchLocationPathCtes = (locationIds: SQL) => sql`
  location_tree AS (
    SELECT l.id AS "leafId", l."parentId", l.name, 0 AS depth
    FROM (${locationIds}) leaves
    JOIN "Location" l ON l.id = leaves."locationId" AND ${liveAliasSql("l")}
    UNION ALL
    SELECT child."leafId", parent."parentId", parent.name, child.depth + 1
    FROM "Location" parent
    JOIN location_tree child ON child."parentId" = parent.id
    WHERE ${liveAliasSql("parent")}
  ),
  location_paths AS (
    SELECT "leafId" AS "locationId", string_agg(name, ' › ' ORDER BY depth DESC) AS path
    FROM location_tree
    GROUP BY "leafId"
  )
`;
