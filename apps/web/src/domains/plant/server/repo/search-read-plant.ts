import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import {
  gardenCropLabelSql,
  plantDisplayName,
} from "~/domains/plant/server/repo/windows";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { plant as searchTableplant } from "~/server/db/schema";
import { plant } from "~/server/db/schema";
import { buildPlantEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import { storedKeywords } from "~/server/generic/search/repo/search-read-port";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  const query = unwrapDb(db)
    .select({
      id: plant.id,
      name: plant.name,
      gardenGuideKey: plant.gardenGuideKey,
      latinName: plant.latinName,
      verdict: plant.verdict,
      notes: plant.notes,
    })
    .from(plant)
    .where(
      and(
        notDeleted(plant),
        options.ids?.length
          ? inArray(
              plant.id,
              options.ids.map((id) => parseEntityId("plant", id)),
            )
          : undefined,
      ),
    );
  const rows =
    options.limit === undefined
      ? await query
      : await query.limit(options.limit);
  return rows.map((row) => ({
    entityKind: "plant",
    entityId: row.id,
    embeddingText: buildPlantEmbeddingText({
      displayName: plantDisplayName(row.name, row.gardenGuideKey),
      latinName: row.latinName,
      verdict: row.verdict,
      notes: row.notes,
    }),
  }));
}
export const plantSearch = {
  document: ({ types, requested, bounded }) => sql`
      SELECT 'plant', p."id"::text, p."shortcode", p."name",
        concat_ws(' · ', ${gardenCropLabelSql(sql`p."gardenGuideKey"`)}, p."verdict"), p."verdict",
        ARRAY[]::text[], ${storedKeywords("plant", "p")}
      FROM "Plant" p
      WHERE ${notDeleted(alias(searchTableplant, "p"))} AND 'plant' IN (${types}) AND ${requested?.match({ entity: "plant", id: sql`p."id"` }) ?? sql`TRUE`} AND ${bounded(sql`p."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
