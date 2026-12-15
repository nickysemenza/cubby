import { entitySchema } from "@cubby/schemas/entity";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql, and, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ingredient as searchTableingredient } from "~/server/db/schema";
import { ingredient } from "~/server/db/schema";
import { loadIngredientFacts } from "~/server/domains/ingredient/repo/search-facts";
import { buildIngredientEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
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
      id: ingredient.id,
      name: ingredient.name,
      aliases: ingredient.aliases,
    })
    .from(ingredient)
    .where(
      and(
        notDeleted(ingredient),
        options.ids?.length
          ? inArray(
              ingredient.id,
              options.ids.map((id) => parseEntityId("ingredient", id)),
            )
          : undefined,
      ),
    )
    .$dynamic();
  const rows = await (options.limit === undefined
    ? query
    : query.limit(options.limit));
  return rows.map((row) => ({
    entityKind: "ingredient",
    entityId: row.id,
    embeddingText: buildIngredientEmbeddingText(row),
  }));
}
export const ingredientSearch = {
  facts: loadIngredientFacts,
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.ingredient}, i."id"::text, i."shortcode", i."name", NULL, NULL, i."aliases", ARRAY[]::text[]
      FROM "Ingredient" i WHERE ${notDeleted(alias(searchTableingredient, "i"))} AND ${entitySchema.enum.ingredient} IN (${types}) AND ${requested?.match({ entity: "ingredient", id: sql`i."id"` }) ?? sql`TRUE`} AND ${bounded(sql`i."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
