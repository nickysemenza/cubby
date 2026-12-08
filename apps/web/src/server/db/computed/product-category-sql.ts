import { entitySchema } from "@cubby/schemas/entity";
import { fieldResolutionEvaluationSchema } from "@cubby/schemas/field-resolution";
import {
  PRODUCT_CATEGORY_MAX_DEPTH,
  type RawProductCategorySummary,
} from "@cubby/schemas/product-category-fields";
import { type SQL, sql } from "drizzle-orm";
import { z } from "zod";

import {
  effectiveFieldSql,
  effectiveSourceSql,
  inheritanceLadderSql,
  inheritedFieldSql,
  inheritedSourceSql,
} from "~/server/db/computed/effective-field";
import { notDeleted } from "~/server/db/helpers/predicates";

/** Constants below are inlined with `sql.raw` (not `.inlineParams()`): under the
 * relational `extras` API (`db.query.product.findFirst({ extras: {...} })`),
 * drizzle's `mapColumnsInSQLToAlias` (alias.js) rebuilds nested SQL via
 * `sql.join(...)`, which silently drops `.inlineParams()`'s inline flag and binds
 * the value as a parameter instead — breaking the requirement below that repeated
 * SELECT/GROUP BY expressions stay textually identical. Both values are
 * compile-time literals: the depth is a module constant. */
const MAX_ANCESTOR_DEPTH = sql.raw(String(PRODUCT_CATEGORY_MAX_DEPTH - 1));

/** A nullable JSON summary expression for product and relation projections. */
export const categorySummarySql = (categoryIdExpr: SQL) =>
  sql<RawProductCategorySummary | null>`(
    WITH RECURSIVE ancestors AS (
      SELECT c."id", c."parentId", c."shortcode", c."name", c."feature", 0 AS depth,
             ARRAY[c."id"] AS visited
      FROM "ProductCategory" c
      WHERE c."id" = ${categoryIdExpr} AND ${notDeleted("c")}
      UNION ALL
      SELECT parent."id", parent."parentId", parent."shortcode", parent."name", parent."feature", a.depth + 1,
             a.visited || parent."id"
      FROM ancestors a
      JOIN "ProductCategory" parent ON parent."id" = a."parentId"
      WHERE ${notDeleted("parent")} AND a.depth < ${MAX_ANCESTOR_DEPTH}
        AND NOT parent."id" = ANY(a.visited)
    )
    SELECT json_build_object(
      'id', (SELECT "shortcode" FROM ancestors ORDER BY depth LIMIT 1),
      ${"name"}::text, (SELECT "name" FROM ancestors ORDER BY depth LIMIT 1),
      'path', json_agg(json_build_object('id', "shortcode", ${"name"}::text, "name") ORDER BY depth DESC),
      'feature', ${effectiveFieldSql("productCategory", "feature", { id: categoryIdExpr })}
    ) FROM ancestors
    HAVING count(*) > 0
  )`;

/** The category that supplies an effective inherited boolean decision. */
const categoryDecisionSchema = z.object({
  value: z.boolean().nullable(),
  id: z.string().nullable(),
  name: z.string().nullable(),
  evaluation: z.array(fieldResolutionEvaluationSchema).optional(),
});
export type CategoryDecision = z.infer<typeof categoryDecisionSchema>;

/** The hierarchy-inherited boolean decisions a category declares. */
type CategoryDecisionField = "stockTracked" | "commodity";

/** The effective decision at or above a category, the category that made
 * it, and every category the chain reads, for page-bounded reads that
 * explain the value. `inherited` reads what the category would inherit
 * instead (its own decision ignored, the ladder from its parent), along the
 * category's own capped chain, so a category's provenance agrees with its
 * value. Inner aliases are `ih_`-prefixed so a caller's correlated
 * `categoryIdExpr` is never shadowed. */
export const categoryDecisionSql = (
  field: CategoryDecisionField,
  categoryIdExpr: SQL,
  { inherited = false }: { inherited?: boolean } = {},
) => {
  const row = { id: categoryIdExpr };
  const source = inherited
    ? inheritedSourceSql("productCategory", field, row)
    : effectiveSourceSql("productCategory", field, row);
  const value = inherited
    ? inheritedFieldSql("productCategory", field, row)
    : effectiveFieldSql("productCategory", field, row);
  const minDepth = sql.raw(inherited ? "1" : "0");
  const ladder = inheritanceLadderSql("productCategory", field, categoryIdExpr);
  // Keep the deciding source and evaluated ladder from being repeated per JSON field.
  return sql<CategoryDecision | null>`(
    WITH ih_decision_facts AS MATERIALIZED (
      SELECT ${value} AS value, ${source} AS source
    ), ih_decision_ladder AS MATERIALIZED (
      SELECT * FROM ${ladder} ih_l
    )
    SELECT jsonb_build_object(
      'value', ih_facts.value,
      'id', ih_pd."shortcode",
      ${"name"}::text, ih_pd."name",
      ${"evaluation"}::text, (SELECT jsonb_agg(jsonb_build_object('entityKind', ${entitySchema.enum.productCategory}::text, 'entityId', ih_pc."shortcode", ${"name"}::text, ih_pc."name", 'value', ih_l."value", ${"assigned"}::text, ih_l."decides") ORDER BY ih_l."depth")
        FROM ih_decision_ladder ih_l JOIN "ProductCategory" ih_pc ON ih_pc."id" = ih_l."id" WHERE ih_l."depth" >= ${minDepth})
    )
    FROM ih_decision_facts ih_facts
    LEFT JOIN "ProductCategory" ih_pd ON ih_pd."id" = (ih_facts.source->>'id')::uuid
    WHERE EXISTS (SELECT 1 FROM ih_decision_ladder ih_pe WHERE ih_pe."depth" >= ${minDepth})
  )`;
};
