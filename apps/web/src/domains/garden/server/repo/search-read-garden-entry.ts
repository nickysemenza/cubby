import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { alias } from "drizzle-orm/pg-core";

import { loadEntryPlantings } from "~/domains/garden/server/repo/entry-plantings";
import { gardenEntryTitleSql } from "~/domains/garden/server/repo/garden-entry-title";
import { plantingDisplayName } from "~/domains/plant/server/repo/windows";
import type { Database, DrizzleTransaction } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import {
  entityLink,
  gardenEntry,
  location,
  plant,
  planting,
} from "~/server/db/schema";
import { withOptionalLimit } from "~/server/generic/embedding/repo/embedding-load-options";
import { buildGardenEntryEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";

const GARDEN_ENTRY_KIND_LABEL = {
  note: "Note",
  harvest: "Harvest",
} satisfies Record<string, string>;
function isGardenEntryKindLabel(
  kind: string,
): kind is keyof typeof GARDEN_ENTRY_KIND_LABEL {
  return kind in GARDEN_ENTRY_KIND_LABEL;
}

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
              notDeleted(gardenEntry),
              options.ids?.length
                ? inArray(
                    gardenEntry.id,
                    options.ids.map((id) => parseEntityId("gardenEntry", id)),
                  )
                : undefined,
            ),
          ),
      },
      columns: {
        id: true,
        kind: true,
        observedOn: true,
        notes: true,
        harvestAmount: true,
      },
      with: {
        location: { columns: { name: true } },
      },
    },
    options.limit,
  );
  const rows =
    await getRelationalDb(db).query.gardenEntry.findMany(queryConfig);
  const plantingsByEntry = await loadEntryPlantings(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => ({
    entityKind: "gardenEntry",
    entityId: row.id,
    embeddingText: buildGardenEntryEmbeddingText({
      kindLabel: isGardenEntryKindLabel(row.kind)
        ? GARDEN_ENTRY_KIND_LABEL[row.kind]
        : "Move",
      observedOn: row.observedOn,
      locationName: row.location.name,
      plantingName:
        (plantingsByEntry.get(row.id) ?? [])
          .map((link) => plantingDisplayName(link.plant))
          .join(", ") || null,
      note: row.notes,
      harvestAmount: row.harvestAmount,
    }),
  }));
}
export const gardenEntrySearch = {
  document: ({ types, requested, bounded }) => sql`
      SELECT 'gardenEntry', ge."id"::text, ge."shortcode",
        ${gardenEntryTitleSql(alias(gardenEntry, "ge"))},
        (SELECT string_agg(COALESCE(p."name", 'Unknown plant'), ', ' ORDER BY pl."shortcode")
         FROM "EntityLink" gep
         JOIN "Planting" pl ON pl."id" = gep."toEntityId" AND ${notDeleted(alias(planting, "pl"))}
         LEFT JOIN "Plant" p ON p."id" = pl."plantId" AND ${notDeleted(alias(plant, "p"))}
         WHERE gep."fromEntityId" = ge."id" AND ${notDeleted(alias(entityLink, "gep"))} AND gep."kind" = 'gardenEntryPlanting'),
        ge."kind", ARRAY[]::text[], ARRAY[l."name", ge."harvestAmount", ge."observedOn"::text]::text[]
      FROM "GardenEntry" ge
      JOIN "Location" l ON l."id" = ge."locationId" AND ${notDeleted(alias(location, "l"))}
      WHERE ${notDeleted(alias(gardenEntry, "ge"))} AND 'gardenEntry' IN (${types}) AND ${requested?.match({ entity: "gardenEntry", id: sql`ge."id"` }) ?? sql`TRUE`} AND ${bounded(sql`ge."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
