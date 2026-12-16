import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { searchableEntitySchema } from "@cubby/schemas/search";
import { sql, and, inArray, isNull } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";

import { loadLocationAncestors } from "~/domains/location/server/repo/tree";
import type { Database, DrizzleTransaction } from "~/server/db";
import { locationAiDescriptionExtras } from "~/server/db/computed/location-ai-description";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { location as searchTablelocation } from "~/server/db/schema";
import { location } from "~/server/db/schema";
import { withOptionalLimit } from "~/server/generic/embedding/repo/embedding-load-options";
import { buildLocationEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import { executeSearchDocumentSql } from "~/server/generic/search/repo/search-document";
import { storedKeywords } from "~/server/generic/search/repo/search-read-port";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
  SearchFactLoader,
} from "~/server/generic/search/repo/search-read-port";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  const queryConfig = withOptionalLimit(
    {
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              notDeleted(location),
              options.ids?.length
                ? inArray(
                    location.id,
                    options.ids.map((id) => parseEntityId("location", id)),
                  )
                : undefined,
            ),
          ),
      },
      columns: {
        id: true,
        name: true,
        type: true,
        aliases: true,
      },
      extras: locationAiDescriptionExtras,
    },
    options.limit,
  );
  const rows = await getRelationalDb(db).query.location.findMany(queryConfig);
  return rows.map((row) => ({
    entityKind: "location",
    entityId: row.id,
    embeddingText: buildLocationEmbeddingText(row),
  }));
}
const searchLocationSchema = z.object({
  entityId: z.string(),
  locationId: z.string(),
  name: z.string(),
});

/** Location and inventory hits share one bounded location read and ancestor batch. */
export const loadLocationSearchFacts: SearchFactLoader = async (db, refs) => {
  if (!refs.length) return new Map();
  const values = sql.join(
    refs.map((hit) => sql`(${hit.entityKind}::text, ${hit.entityId}::uuid)`),
    sql`, `,
  );
  const locations = await executeSearchDocumentSql(
    db,
    searchLocationSchema,
    sql`
    WITH refs(kind, id) AS (VALUES ${values})
    SELECT refs.id::text AS "entityId", l.id::text AS "locationId", l.name
    FROM refs
    LEFT JOIN "InventoryEntry" i ON refs.kind = ${searchableEntitySchema.enum.inventory} AND i.id = refs.id AND ${isNull(sql`i."deletedAt"`)}
    JOIN "Location" l ON l.id = CASE WHEN refs.kind = ${searchableEntitySchema.enum.location} THEN refs.id ELSE i."locationId" END
      AND ${isNull(sql`l."deletedAt"`)}
  `,
  );
  const paths = await loadLocationAncestors(
    db,
    locations.map((row) => parseEntityId("location", row.locationId)),
  );
  return new Map(
    locations.map((row) => [
      row.entityId,
      [
        [
          ...(paths.get(parseEntityId("location", row.locationId)) ?? []).map(
            (rung) => rung.name,
          ),
          row.name,
        ].join(" › "),
      ],
    ]),
  );
};

export const locationSearch = {
  placeIntent: true,
  facts: loadLocationSearchFacts,
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.location}, l."id"::text, l."shortcode", l."name",
        (SELECT string_agg(path.name, ' › ' ORDER BY path.depth DESC) FROM location_path path WHERE path."rootId" = l.id AND path.depth > 0),
        l."type", l."aliases", ${storedKeywords("location", "l")}
      FROM "Location" l WHERE ${notDeleted(alias(searchTablelocation, "l"))} AND ${entitySchema.enum.location} IN (${types}) AND ${requested?.match({ entity: "location", id: sql`l."id"` }) ?? sql`TRUE`} AND ${bounded(sql`l."createdAt"`)}`,
  prefix: ({ types, requested }) => sql`WITH RECURSIVE location_path AS (
 SELECT l.id AS "rootId", l.id, l."parentId", l.name, 0 AS depth, ARRAY[l.id] AS path FROM "Location" l
 WHERE ${entitySchema.enum.location} IN (${types}) AND ${requested?.match({ entity: "location", id: sql`l."id"` }) ?? sql`TRUE`} AND ${notDeleted(alias(searchTablelocation, "l"))}
 UNION ALL SELECT child."rootId", parent.id, parent."parentId", parent.name, child.depth + 1, child.path || parent.id FROM "Location" parent JOIN location_path child ON child."parentId" = parent.id WHERE ${notDeleted(alias(searchTablelocation, "parent"))} AND NOT (parent.id = ANY(child.path))
 )`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
