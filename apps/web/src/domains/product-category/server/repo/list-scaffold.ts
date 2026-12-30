import { productCategoryRawOut as rawProductCategoryOut } from "@cubby/schemas/entity-contracts/productCategory";
import type { DetailBreadcrumb } from "@cubby/schemas/entity-detail-summary";
import type {
  FieldResolution,
  FieldResolutions,
} from "@cubby/schemas/field-resolution";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { PRODUCT_CATEGORY_MAX_DEPTH as MAX_PRODUCT_CATEGORY_DEPTH } from "@cubby/schemas/product-category-fields";
import type { ProductRatingProfileKey } from "@cubby/schemas/product-rating-profiles";
import { categoryMappingSchema } from "@cubby/schemas/spending-classification";
import { inArray, sql } from "drizzle-orm";
import type { z } from "zod";

import { resolveCategoryDecisionField } from "~/domains/inventory/server/repo/stock-tracking";
import {
  categoryMappingSql,
  loadCategoryConnections,
} from "~/domains/product-category/server/repo/category-connections";
import { productCategoryRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.productCategory.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  inheritedFieldSql,
  inheritedSourceSql,
} from "~/server/db/computed/effective-field";
import {
  type CategoryDecision,
  categoryDecisionSql,
} from "~/server/db/computed/product-category-sql";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { productCategory } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { categoryPathLabel } from "~/server/entity-kernel/repo/detail-display-labels";
import { listScaffold } from "~/server/generic/list/repo/list";
import type { ListReadOptions } from "~/server/generic/list/repo/list-projection";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { effectiveFeature, parseFeature } from "./category-feature-read";

const unmappedState = sqlEnumConstant(
  categoryMappingSchema.shape.state,
  categoryMappingSchema.shape.state.enum.unmapped,
);

type CategoryRow = typeof productCategory.$inferSelect;

type CategoryFacts = {
  featureFallback: string | null;
  featureSource: { id: string; title: string } | null;
  stockFallback: CategoryDecision | null;
  commodityFallback: CategoryDecision | null;
  ratingProfileFallback: ProductRatingProfileKey | null;
  ratingProfileSource: { id: string; title: string } | null;
};

type CategoryPathRow = {
  root: string;
  path: Array<{ id: string; name: string }>;
};

// The raw root name: the list's RQB data query and its count read the same
// unaliased table.
const categoryMapping = () =>
  categoryMappingSql(sql.raw('"ProductCategory"."id"'));

/**
 * Each category's inherited facts from the declared chains
 * (`resolution.inherit`): its effective feature, the feature, stock and
 * commodity decisions it would inherit, and the categories that made them.
 */
const inheritedFactsFor = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<string, CategoryFacts>> => {
  if (ids.length === 0) return new Map();
  const sourceOf = (field: "feature" | "ratingProfile") => sql`(
    SELECT json_build_object('id', s."shortcode", ${"title"}::text, s."name") FROM "ProductCategory" s
    WHERE s."id" = (${inheritedSourceSql("productCategory", field, "c")}->>'id')::uuid)`;
  const rows = await unwrapDb(db).execute<CategoryFacts & { id: string }>(sql`
    SELECT c."id",
      ${inheritedFieldSql("productCategory", "feature", "c")} AS "featureFallback",
      ${sourceOf("feature")} AS "featureSource",
      ${inheritedFieldSql("productCategory", "ratingProfile", "c")} AS "ratingProfileFallback",
      ${sourceOf("ratingProfile")} AS "ratingProfileSource",
      ${categoryDecisionSql("stockTracked", sql`c."id"`, { inherited: true })} AS "stockFallback",
      ${categoryDecisionSql("commodity", sql`c."id"`, { inherited: true })} AS "commodityFallback"
    FROM "ProductCategory" c
    WHERE c."id" = ANY(${uuidArrayParam(ids)})
  `);
  return new Map(rows.rows.map(({ id, ...facts }) => [id, facts]));
};

export const pathsFor = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<string, CategoryPathRow["path"]>> => {
  if (ids.length === 0) return new Map();
  const rows = await unwrapDb(db).execute<CategoryPathRow>(sql`
    WITH RECURSIVE ancestors AS (
      SELECT c."id" AS root, c."id", c."parentId", c."shortcode", c."name", 0 AS depth,
             ARRAY[c."id"] AS visited
      FROM "ProductCategory" c
      WHERE c."id" = ANY(${uuidArrayParam(ids)})
        AND ${notDeleted("c")}
      UNION ALL
      SELECT a.root, parent."id", parent."parentId", parent."shortcode", parent."name", a.depth + 1,
             a.visited || parent."id"
      FROM ancestors a
      JOIN "ProductCategory" parent ON parent."id" = a."parentId"
      WHERE ${notDeleted("parent")}
        AND a.depth < ${MAX_PRODUCT_CATEGORY_DEPTH - 1}
        AND NOT parent."id" = ANY(a.visited)
    )
    SELECT root, json_agg(json_build_object('id', shortcode, 'name', name) ORDER BY depth DESC) AS path
    FROM ancestors
    GROUP BY root
  `);
  return new Map(rows.rows.map((row) => [row.root, row.path]));
};

/**
 * Live products in each category's subtree. One recursive walk seeded by
 * every requested id, bounded by the category depth writes enforce and by
 * the visited-array guard `hierarchyDescendantsSql` also uses, so a stored
 * cycle cannot make a read loop.
 */
const productCountsFor = async (
  db: Database | DrizzleTransaction,
  ids: readonly string[],
): Promise<Map<string, number>> => {
  if (ids.length === 0) return new Map();
  const rows = await unwrapDb(db).execute<{ root: string; count: number }>(sql`
    WITH RECURSIVE descendants AS (
      SELECT c."id" AS root, c."id", ARRAY[c."id"] AS visited
      FROM "ProductCategory" c
      WHERE c."id" = ANY(${uuidArrayParam(ids)})
        AND ${notDeleted("c")}
      UNION ALL
      SELECT d.root, child."id", d.visited || child."id"
      FROM descendants d
      JOIN "ProductCategory" child ON child."parentId" = d."id"
      WHERE ${notDeleted("child")}
        AND array_length(d.visited, 1) < ${MAX_PRODUCT_CATEGORY_DEPTH}
        AND NOT child."id" = ANY(d.visited)
    )
    SELECT d.root, count(p."id")::int AS count
    FROM descendants d
    JOIN "Product" p ON p."categoryId" = d."id" AND ${notDeleted("p")}
    GROUP BY d.root
  `);
  return new Map(rows.rows.map((row) => [row.root, row.count]));
};

/** The nearest decision supplies an effective spending category or blocks inheritance. */
const spendingCategoryResolution = (
  mapping: z.infer<typeof categoryMappingSchema> | undefined,
  categoryShortcode: string,
): FieldResolution => {
  const value = mapping?.category?.id ?? null;
  const blocked = mapping?.state === "blocked";
  const source = mapping?.source;
  const ownBlock = blocked && source?.id === categoryShortcode;
  const inheritedSource =
    mapping?.state === "inherited" || (blocked && !ownBlock) ? source : null;
  const own = mapping?.state === "direct" || ownBlock;
  return {
    mode: ownBlock
      ? "none"
      : mapping?.state === "direct"
        ? "explicit"
        : "inherit",
    storedValue: own ? value : null,
    value,
    fallbackValue: mapping?.state === "inherited" ? value : null,
    source:
      inheritedSource?.name ??
      (own ? "Set on this category" : "No mapped ancestor"),
    sourceEntity: inheritedSource
      ? {
          entityKind: "productCategory",
          entityId: inheritedSource.id,
          name: inheritedSource.name,
        }
      : null,
    matchesFallback: false,
    canReset: false,
  };
};

const categoryResolutions = (
  row: CategoryRow,
  facts: CategoryFacts | undefined,
): FieldResolutions => {
  const storedValue = parseFeature(row.feature);
  const fallbackValue = parseFeature(facts?.featureFallback ?? null);
  const source = facts?.featureSource ?? null;
  const value = storedValue ?? fallbackValue;
  const ratingFallback = facts?.ratingProfileFallback ?? null;
  const ratingSource = facts?.ratingProfileSource;
  const ratingSourceEntity = ratingSource
    ? {
        entityKind: "productCategory" as const,
        entityId: ratingSource.id,
        name: ratingSource.title,
      }
    : null;
  return {
    feature: {
      mode: storedValue === null ? "inherit" : "explicit",
      storedValue,
      value,
      fallbackValue,
      source:
        storedValue !== null
          ? "Permanent feature binding"
          : (source?.title ?? "No ancestor feature"),
      sourceEntity:
        storedValue === null && source
          ? {
              entityKind: "productCategory",
              entityId: source.id,
              name: source.title,
            }
          : null,
      matchesFallback: value === fallbackValue,
      canReset: false,
    },
    stockTracked: resolveCategoryDecisionField(
      row.stockTracked,
      facts?.stockFallback ?? null,
      "category decision",
    ),
    commodity: resolveCategoryDecisionField(
      row.commodity,
      facts?.commodityFallback ?? null,
      "category decision",
    ),
    ratingProfile: {
      mode: row.ratingProfile === null ? "inherit" : "explicit",
      storedValue: row.ratingProfile,
      value: row.ratingProfile ?? ratingFallback,
      fallbackValue: ratingFallback,
      source:
        row.ratingProfile !== null
          ? "Set on this category"
          : (ratingSource?.title ?? "Each product has its own rank"),
      sourceEntity: row.ratingProfile === null ? ratingSourceEntity : null,
      fallbackSource: ratingSourceEntity,
      matchesFallback: row.ratingProfile === ratingFallback,
      canReset: row.ratingProfile !== null,
    },
  };
};

const categoryRead = {
  references: {
    spendingCategoryId: {
      kind: "lookup",
      emoji: "spendingCategoryEmoji",
      missing: "null",
    },
  },
  bindings: (bind) => {
    const mappings = bind.batch(({ db, rows }) =>
      loadCategoryConnections(
        db,
        rows.map((row) => row.id),
      ),
    );
    const paths = bind.batch(({ db, rows }) =>
      pathsFor(
        db,
        rows.map((row) => row.id),
      ),
    );
    const counts = bind.batch(({ db, rows }) =>
      productCountsFor(
        db,
        rows.map((row) => row.id),
      ),
    );
    return [
      bind(rawProductCategoryOut.pick({ feature: true }), (row) => ({
        feature: parseFeature(row.feature),
      })),
      bind
        .batch(async ({ db, rows }) => {
          const resolved = await unwrapDb(db)
            .select({ id: productCategory.id, effectiveFeature })
            .from(productCategory)
            .where(
              inArray(
                productCategory.id,
                rows.map((row) => row.id),
              ),
            );
          return new Map(
            resolved.map((row) => [row.id, parseFeature(row.effectiveFeature)]),
          );
        })
        .fields(
          rawProductCategoryOut.pick({ effectiveFeature: true }),
          (row, loaded) => ({
            effectiveFeature: loaded.get(row.id) ?? null,
          }),
        ),
      mappings.fields(
        rawProductCategoryOut.pick({
          spendingCategoryMapping: true,
          effectiveSpendingCategory: true,
        }),
        (row, loaded) => ({
          spendingCategoryMapping: loaded.get(row.id),
          effectiveSpendingCategory: mappedCategoryIdentity(loaded.get(row.id)),
        }),
      ),
      paths.fields(
        rawProductCategoryOut.pick({ path: true, pathLabel: true }),
        (row, loaded) => {
          const path = loaded.get(row.id) ?? [];
          return {
            path: path.map((part) => ({
              id: parseShortcodeFor("productCategory", part.id),
              name: part.name,
            })),
            pathLabel: categoryPathLabel(path),
          };
        },
      ),
      // Field resolution depends on the same connection facts as core mappings.
      bind
        .batch(async (page) => ({
          facts: await inheritedFactsFor(
            page.db,
            page.rows.map((row) => row.id),
          ),
          mappings: await mappings.load(page),
        }))
        .fields(
          rawProductCategoryOut.pick({ fieldResolutions: true }),
          (row, loaded) => ({
            fieldResolutions: {
              ...categoryResolutions(row, loaded.facts.get(row.id)),
              effectiveSpendingCategory: spendingCategoryResolution(
                loaded.mappings.get(row.id),
                row.shortcode,
              ),
            },
          }),
        ),
      counts.fields(
        rawProductCategoryOut.pick({ productCount: true }),
        (row, loaded) => ({ productCount: loaded.get(row.id) ?? 0 }),
      ),
    ];
  },
} satisfies ListReadOptions<CategoryRow>;
function mappedCategoryIdentity(
  mapping: z.infer<typeof categoryMappingSchema> | undefined,
) {
  if (!mapping?.category) return null;
  const suffix =
    mapping.state === "inherited"
      ? ` (inherited from ${mapping.source?.name})`
      : "";
  return { ...mapping.category, name: `${mapping.category.name}${suffix}` };
}

/** A category and the categories above it, outermost first. */
async function productCategoryBreadcrumb(
  db: Database,
  shortcode: string,
): Promise<DetailBreadcrumb> {
  const id = await resolveOrThrow(db, "productCategory", shortcode);
  const path = (await pathsFor(db, [id])).get(id) ?? [];
  return path.map((rung) => ({ entity: "productCategory", ...rung }));
}

export const productCategoryScaffold = listScaffold(
  "productCategory",
  productCategory,
  {
    readSchema: productCategoryRepositoryReadSchema,
    derived: {
      needsClassification: sql`(${categoryMapping()}->>'state' = ${unmappedState})`,
    },
    read: {
      ...categoryRead,
      breadcrumb: { reference: productCategoryBreadcrumb },
      monthlySpendScope: (shortcode) => ({
        productCategoryId: parseShortcodeFor("productCategory", shortcode),
        includeSubProductCategories: true,
      }),
    },
  },
);
