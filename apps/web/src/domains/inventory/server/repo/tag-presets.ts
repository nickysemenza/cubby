import {
  parseEntityId,
  type ProductCategoryId,
} from "@cubby/schemas/identifiers";
import {
  PRODUCT_CATEGORY_MAX_DEPTH,
  type ProductCategoryFeature,
} from "@cubby/schemas/product-category-fields";
import { sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";

const starterTags: Partial<Record<ProductCategoryFeature, readonly string[]>> =
  {
    apparel: ["Needs tailoring", "Needs cleaning", "To discard"],
    books: ["To read", "To lend", "To discard"],
    music: ["To discard"],
    tools: ["Needs repair", "To discard"],
  };

type CategoryTagDecisions = {
  feature: ProductCategoryFeature | null;
  pinned: string[];
  hidden: string[];
};

type TagPresets = {
  tagPresets: string[];
  hiddenTagPresets: string[];
};

function resolveTagPresets(ancestry: CategoryTagDecisions[]): TagPresets {
  const decisions = new Map<string, "pinned" | "hidden">();
  let feature: ProductCategoryFeature | null = null;
  for (const category of ancestry) {
    feature ??= category.feature;
    for (const tag of category.hidden) {
      if (!decisions.has(tag)) decisions.set(tag, "hidden");
    }
    for (const tag of category.pinned) {
      if (!decisions.has(tag)) decisions.set(tag, "pinned");
    }
  }
  if (feature !== null) {
    for (const tag of starterTags[feature] ?? []) {
      if (!decisions.has(tag)) decisions.set(tag, "pinned");
    }
  }
  const tagPresets: string[] = [];
  const hiddenTagPresets: string[] = [];
  for (const [tag, decision] of decisions) {
    (decision === "pinned" ? tagPresets : hiddenTagPresets).push(tag);
  }
  return { tagPresets, hiddenTagPresets };
}

/** Resolves suggestions in one snapshot. The nearest decision for each tag wins. */
export async function effectiveInventoryTagPresets(
  db: Database | DrizzleTransaction,
  categoryIds: readonly ProductCategoryId[],
): Promise<Map<ProductCategoryId, TagPresets>> {
  if (categoryIds.length === 0) return new Map();
  const { rows } = await unwrapDb(db).execute<{
    root: string;
    ancestry: CategoryTagDecisions[];
  }>(sql`
    WITH RECURSIVE ancestors AS (
      SELECT c."id" AS root, c."parentId", c."feature",
             c."inventoryTagPresets" AS pinned, c."hiddenInventoryTagPresets" AS hidden,
             ARRAY[c."id"] AS visited
      FROM "ProductCategory" c
      WHERE c."id" = ANY(${uuidArrayParam(categoryIds)}) AND ${notDeleted("c")}
      UNION ALL
      SELECT a.root, p."parentId", p."feature",
             p."inventoryTagPresets", p."hiddenInventoryTagPresets", a.visited || p."id"
      FROM ancestors a JOIN "ProductCategory" p ON p."id" = a."parentId"
      WHERE ${notDeleted("p")}
        AND array_length(a.visited, 1) < ${PRODUCT_CATEGORY_MAX_DEPTH}
        AND NOT p."id" = ANY(a.visited)
    )
    SELECT root, json_agg(
      json_build_object('feature', feature, 'pinned', pinned, 'hidden', hidden)
      ORDER BY array_length(visited, 1)
    ) AS ancestry
    FROM ancestors
    GROUP BY root
  `);
  return new Map(
    rows.map(({ root, ancestry }) => [
      parseEntityId("productCategory", root),
      resolveTagPresets(ancestry),
    ]),
  );
}
