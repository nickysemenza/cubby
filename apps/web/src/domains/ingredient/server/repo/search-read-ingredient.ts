import { entitySchema } from "@cubby/schemas/entity";
import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { loadIngredientFacts } from "~/domains/ingredient/server/repo/search-facts";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ingredient } from "~/server/db/schema";
import { buildIngredientEmbeddingText } from "~/server/generic/embedding/repo/semantic/text";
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
    entity: "ingredient",
    table: ingredient,
    options,
    query: unwrapDb(db)
      .select({
        id: ingredient.id,
        name: ingredient.name,
        aliases: ingredient.aliases,
      })
      .from(ingredient),
    toEmbeddingText: buildIngredientEmbeddingText,
  });
}
export const ingredientSearch = {
  facts: loadIngredientFacts,
  document: ({ types, requested, bounded }) => sql`
      SELECT ${entitySchema.enum.ingredient}, i."id"::text, i."shortcode", i."name", NULL, NULL, i."aliases", ARRAY[]::text[]
      FROM "Ingredient" i WHERE ${notDeleted(alias(ingredient, "i"))} AND ${entitySchema.enum.ingredient} IN (${types}) AND ${requested?.match({ entity: "ingredient", id: sql`i."id"` }) ?? sql`TRUE`} AND ${bounded(sql`i."createdAt"`)}`,
  embedding: loadEmbeddingText,
} satisfies SearchReadPort;
