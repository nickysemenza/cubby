import type { IngredientId } from "@cubby/schemas/identifiers";
import { and, eq, desc, sql } from "drizzle-orm";

import { referenceName } from "~/lib/produce-reference";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { ingredient, product } from "~/server/db/schema";
import { needsYouQuestion } from "~/server/db/tables/needs-you";

// Only deliberate approvals with a still-linked source qualify. Older Work
// answers do not say which products were selected, so never infer from them.
export async function approvedRawReference(
  db: Database,
  id: IngredientId,
  name: string,
) {
  const q = needsYouQuestion;
  const rows = await getDb(db)
    .select({
      description: ingredient.name,
      source: product.name,
      fdc: product.fdc_id,
      answeredAt: q.answeredAt,
    })
    .from(q)
    .innerJoin(ingredient, eq(ingredient.id, q.primaryEntityId))
    .innerJoin(
      product,
      and(
        eq(product.ingredientId, ingredient.id),
        notDeleted(product),
        sql`${q.metadata}->'approvedRawReferences' @> jsonb_build_array(jsonb_build_object('source',${product.shortcode},'fdcId',${product.fdc_id},'description',${referenceName(name, name)}::text))`,
      ),
    )
    .where(
      and(
        eq(q.primaryEntity, "ingredient"),
        eq(q.primaryEntityId, id),
        eq(q.answeredActionId, "apply_nutrition"),
        notDeleted(ingredient),
      ),
    )
    .orderBy(desc(q.answeredAt));
  const first = rows[0];
  if (!first || !referenceName(name, first.description)) return;
  const ids = new Set(
    rows
      .filter(
        (r) =>
          r.answeredAt?.getTime() === first.answeredAt?.getTime() &&
          referenceName(r.source, r.description),
      )
      .map((r) => r.fdc),
  );
  return ids.size === 1 ? [...ids][0] : undefined;
}
