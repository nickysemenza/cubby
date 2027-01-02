import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { cookbook } from "~/server/db/schema";
import { buildCookbookEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
import type {
  EmbeddingLoadOptions,
  SearchableEntityText,
  SearchReadPort,
} from "~/server/generic/search/repo/search-read-port";
import { searchReadRows } from "~/server/generic/search/repo/search-read-rows";

async function loadEmbeddingText(
  db: Database | DrizzleTransaction,
  options: EmbeddingLoadOptions = {},
): Promise<SearchableEntityText[]> {
  return searchReadRows({
    entity: "cookbook",
    table: cookbook,
    options,
    query: unwrapDb(db)
      .select({
        id: cookbook.id,
        name: cookbook.name,
        author: cookbook.author,
        subjects: cookbook.subjects,
        sourceLabel: cookbook.sourceLabel,
      })
      .from(cookbook),
    toEmbeddingText: buildCookbookEmbeddingText,
  });
}
export const cookbookSearch = {
  document: ({ types, requested, bounded }) => sql`
      SELECT 'cookbook', c."id"::text, c."shortcode", c."name", NULLIF(array_to_string(c."author", ', '), ''), NULL, ARRAY[]::text[], c."subjects"
      FROM "Cookbook" c WHERE ${notDeleted(alias(cookbook, "c"))} AND 'cookbook' IN (${types}) AND ${requested?.match({ entity: "cookbook", id: sql`c."id"` }) ?? sql`TRUE`} AND ${bounded(sql`c."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
