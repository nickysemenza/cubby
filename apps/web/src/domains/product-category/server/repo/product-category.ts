import type { ActorContext } from "@cubby/schemas/context";
import {
  type ProductCategoryCreateInput,
  type ProductCategoryUpdateData,
} from "@cubby/schemas/entities/productCategory";
import { productCategoryRawOut as rawProductCategoryOut } from "@cubby/schemas/entity-contracts/productCategory";
import { normalizeAliases } from "@cubby/schemas/entity-definitions/field-policy";
import type { DetailBreadcrumb } from "@cubby/schemas/entity-detail-summary";
import type {
  FieldResolution,
  FieldResolutions,
} from "@cubby/schemas/field-resolution";
import {
  type ProductCategoryId,
  type ProductCategoryShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  type ProductCategoryFeature,
  type RawProductCategorySummary,
} from "@cubby/schemas/product-category";
import {
  inventoryTagPresetList,
  PRODUCT_CATEGORY_MAX_DEPTH as MAX_PRODUCT_CATEGORY_DEPTH,
  productCategoryFeature,
  rawProductCategorySummary,
} from "@cubby/schemas/product-category-fields";
import type { ProductRatingProfileKey } from "@cubby/schemas/product-rating-profiles";
import { categoryMappingSchema } from "@cubby/schemas/spending-classification";
import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  sql,
} from "drizzle-orm";
import type { z } from "zod";

import { validateLiveInheritedPolicies } from "~/domains/expense/server/repo/inheritance-validation";
import { resolveCategoryDecisionField } from "~/domains/inventory/server/repo/stock-tracking";
import { categoryMappingSql } from "~/domains/product-category/server/repo/category-connections";
import { loadCategoryConnections } from "~/domains/product-category/server/repo/category-connections";
import { assertProductCategoryChange } from "~/domains/product/server/repo/classification";
import { assertAssignableSpendingCategory } from "~/domains/spending-category/server/repo/assignable";
import { assertReviewedSpendingClassification } from "~/domains/spending-category/server/repo/spending-classification-review-authorization";
import {
  productCategoryRepositoryReadSchema,
  productCategorySchemaBindings,
} from "~/entity/generated/entity-schema-bindings.productCategory.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import {
  effectiveFieldSql,
  inheritedFieldSql,
  inheritedSourceSql,
} from "~/server/db/computed/effective-field";
import {
  type CategoryDecision,
  categoryDecisionSql,
} from "~/server/db/computed/product-category-sql";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { product, productCategory } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { categoryPathLabel } from "~/server/entity-kernel/repo/detail-display-labels";
import {
  type MutationReceipt,
  readMutationById,
} from "~/server/entity-kernel/repo/mutation-writer";
import { defineMutationWriter } from "~/server/entity-kernel/repo/repository";
import {
  asActor,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { createEntityCrud } from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { hierarchyDescendantsSql } from "~/server/generic/list/repo/hierarchy";
import { listScaffold } from "~/server/generic/list/repo/list";
import { type ListReadOptions } from "~/server/generic/list/repo/list-projection";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

const unmappedState = sqlEnumConstant(
  categoryMappingSchema.shape.state,
  categoryMappingSchema.shape.state.enum.unmapped,
);

type CategoryRow = typeof productCategory.$inferSelect;

type CategoryFacts = {
  feature: string | null;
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

const parseFeature = (feature: string | null): ProductCategoryFeature | null =>
  productCategoryFeature.nullable().parse(feature);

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
      ${effectiveFieldSql("productCategory", "feature", "c")} AS feature,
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

const pathsFor = async (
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

/** Keep stored decisions separate from the live ancestor fallback. */
/** The nearest mapped ancestor (or this category) supplies the spending
 * category; a direct mapping or a block is this category's own decision. */
const spendingCategoryResolution = (
  mapping: z.infer<typeof categoryMappingSchema> | undefined,
): FieldResolution => {
  const value = mapping?.category?.id ?? null;
  const own = mapping?.state === "direct" || mapping?.state === "blocked";
  return {
    mode:
      mapping?.state === "blocked"
        ? "none"
        : mapping?.state === "direct"
          ? "explicit"
          : "inherit",
    storedValue: own ? value : null,
    value,
    fallbackValue: mapping?.state === "inherited" ? value : null,
    source:
      mapping?.state === "inherited" && mapping.source
        ? mapping.source.name
        : own
          ? "Set on this category"
          : "No mapped ancestor",
    sourceEntity:
      mapping?.state === "inherited" && mapping.source
        ? {
            entityKind: "productCategory",
            entityId: mapping.source.id,
            name: mapping.source.name,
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

const crud = createEntityCrud({
  table: productCategory,
  entity: "productCategory",
  scaffold: productCategoryScaffold,
  output: rawProductCategoryOut,
  toUpdate: (values: Partial<typeof productCategory.$inferInsert>) => values,
});

/** One live product category by public code, or null. */
export const readProductCategory = crud.getByShortcode;

export const assertValidParent = async (
  db: Database | DrizzleTransaction,
  id: ProductCategoryId | null,
  parentId: ProductCategoryId | null,
) => {
  if (!parentId) return;
  if (id === parentId)
    throw new Error("A product category cannot be its own parent");

  let subtreeDepth = 1;
  if (id) {
    const descendants = await unwrapDb(db).execute<{
      id: ProductCategoryId;
      depth: number;
    }>(sql`
      WITH RECURSIVE descendants AS (
        SELECT c."id", ARRAY[c."id"] AS visited FROM "ProductCategory" c WHERE c."id" = ${id}::uuid
        UNION ALL
        SELECT child."id", d.visited || child."id"
        FROM descendants d JOIN "ProductCategory" child ON child."parentId" = d."id"
        WHERE ${notDeleted("child")} AND array_length(d.visited, 1) < ${MAX_PRODUCT_CATEGORY_DEPTH}
          AND NOT child."id" = ANY(d.visited)
      ) SELECT "id", array_length(visited, 1) AS depth FROM descendants
    `);
    if (descendants.rows.some((row) => row.id === parentId)) {
      throw new Error(
        "A product category cannot move below one of its descendants",
      );
    }
    subtreeDepth = Math.max(...descendants.rows.map((row) => row.depth));
  }

  const ancestors = await unwrapDb(db).execute<{ id: ProductCategoryId }>(sql`
    WITH RECURSIVE ancestors AS (
      SELECT c."id", c."parentId", ARRAY[c."id"] AS visited FROM "ProductCategory" c WHERE c."id" = ${parentId}::uuid
      UNION ALL
      SELECT parent."id", parent."parentId", a.visited || parent."id"
      FROM ancestors a JOIN "ProductCategory" parent ON parent."id" = a."parentId"
      WHERE ${notDeleted("parent")} AND array_length(a.visited, 1) < ${MAX_PRODUCT_CATEGORY_DEPTH}
        AND NOT parent."id" = ANY(a.visited)
    ) SELECT "id" FROM ancestors
  `);
  if (ancestors.rows.length + subtreeDepth > MAX_PRODUCT_CATEGORY_DEPTH) {
    throw new Error(
      `Product categories allow at most ${MAX_PRODUCT_CATEGORY_DEPTH} levels`,
    );
  }
};

/**
 * A hierarchy change is transactional: it must leave every assigned Product
 * admissible in its existing category and retain every effective trade. Product
 * classification and inheritance own the cross-domain checks; late imports
 * avoid their category-resolution cycles.
 */
const assertAffectedProductsRemainAdmissible = async (
  tx: DrizzleTransaction,
  categoryId: ProductCategoryId,
) => {
  const products = await unwrapDb(tx)
    .select({ id: product.id, categoryId: product.categoryId })
    .from(product)
    .where(
      and(
        notDeleted(product),
        sql`${product.categoryId} IN ${hierarchyDescendantsSql("productCategory", [categoryId])}`,
      ),
    );
  for (const item of products) {
    if (!item.categoryId) continue;
    const resolved = await assertProductCategoryChange(
      tx,
      parseEntityId("product", item.id),
      parseEntityId("productCategory", item.categoryId),
    );
    if (resolved !== item.categoryId) {
      throw createAppError(
        "CONSTRAINT_VIOLATION",
        "This category change would invalidate an assigned Product. Move those Products to another category first.",
      );
    }
  }
  await validateLiveInheritedPolicies(tx, {
    kind: "productCategory",
    ids: [categoryId],
  });
};

type DefaultedProductCategoryFields =
  | "groupOnly"
  | "inventoryTagPresets"
  | "hiddenInventoryTagPresets";

type CreateProductCategoryInput = Omit<
  ProductCategoryCreateInput,
  DefaultedProductCategoryFields
> &
  Partial<Pick<ProductCategoryCreateInput, DefaultedProductCategoryFields>>;

export const createProductCategory = defineMutationWriter({
  entity: "productCategory",
  read: async (
    receipt: MutationReceipt<"productCategory">,
    db: Database,
    _data: CreateProductCategoryInput,
    _actor: ActorContext,
  ) => readMutationById(crud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    data: CreateProductCategoryInput,
    actor: ActorContext,
  ) => {
    const id = await withTransaction(db, async (tx) => {
      const parentId = data.parentId
        ? await resolveOrThrow(tx, "productCategory", data.parentId)
        : null;
      await assertValidParent(tx, null, parentId);
      const spendingCategoryId = data.spendingCategoryId
        ? await resolveOrThrow(tx, "spendingCategory", data.spendingCategoryId)
        : null;
      await assertAssignableSpendingCategory(tx, spendingCategoryId);
      if (
        (data.spendingCategoryMode === "mapped") !==
        (spendingCategoryId !== null)
      )
        throw new Error(
          "Mapped requires a spending category; inherit and blocked require none",
        );
      const row = await insertWithShortcode(tx, "productCategory", {
        name: data.name.trim(),
        aliases: normalizeAliases(data.aliases),
        inventoryTagPresets: inventoryTagPresetList.parse(
          data.inventoryTagPresets ?? [],
        ),
        hiddenInventoryTagPresets: inventoryTagPresetList.parse(
          data.hiddenInventoryTagPresets ?? [],
        ),
        description: data.description,
        parentId,
        sortOrder: data.sortOrder,
        feature: data.feature,
        stockTracked: data.stockTracked,
        commodity: data.commodity,
        ratingProfile: data.ratingProfile,
        groupOnly: data.groupOnly ?? false,
        spendingCategoryMode: data.spendingCategoryMode,
        spendingCategoryId,
      });
      await logAuditEntry(tx, actor, {
        entityKind: "productCategory",
        entityId: row.id,
        action: "create",
      });
      return parseEntityId("productCategory", row.id);
    });
    return readOutput({ entityId: id });
  },
});

type ProductCategoryWriterData = ProductCategoryUpdateData &
  Partial<
    Pick<
      ProductCategoryCreateInput,
      "parentId" | "spendingCategoryMode" | "spendingCategoryId"
    >
  >;

export const updateProductCategory = defineMutationWriter({
  entity: "productCategory",
  read: async (
    receipt: MutationReceipt<"productCategory">,
    db: Database,
    _shortcode: ProductCategoryShortcode,
    _data: ProductCategoryWriterData,
    _actor: ActorContext,
  ) => readMutationById(crud.getByID, db, receipt.entityId),
  write: async (
    readOutput,
    db: Database,
    shortcode: ProductCategoryShortcode,
    data: ProductCategoryWriterData,
    actor: ActorContext,
  ) => {
    const id = await resolveOrThrow(db, "productCategory", shortcode);
    await withTransaction(db, async (tx) => {
      const parentId =
        data.parentId === undefined
          ? undefined
          : data.parentId === null
            ? null
            : await resolveOrThrow(tx, "productCategory", data.parentId);
      if (parentId !== undefined) await assertValidParent(tx, id, parentId);
      const [before] = await unwrapDb(tx)
        .select()
        .from(productCategory)
        .where(and(eq(productCategory.id, id), notDeleted(productCategory)))
        .limit(1);
      if (!before) throw new Error("Product category not found");
      // A bound category may move anywhere in the tree — its own binding still
      // wins over any ancestor's — but the binding itself is permanent.
      if (
        before.feature !== null &&
        data.feature !== undefined &&
        data.feature !== before.feature
      ) {
        throw new Error(
          "A category behavior binding cannot be cleared or replaced",
        );
      }
      const spendingCategoryId =
        data.spendingCategoryId === undefined
          ? undefined
          : data.spendingCategoryId === null
            ? null
            : await resolveOrThrow(
                tx,
                "spendingCategory",
                data.spendingCategoryId,
              );
      await assertAssignableSpendingCategory(tx, spendingCategoryId);
      if (data.groupOnly === true) {
        const [directProducts] = await unwrapDb(tx)
          .select({ total: count() })
          .from(product)
          .where(and(eq(product.categoryId, id), notDeleted(product)));
        const directCount = Number(directProducts?.total ?? 0);
        if (directCount > 0) {
          throw createAppError(
            "CONSTRAINT_VIOLATION",
            `Cannot mark item category ${before.name} (${before.shortcode}) as group-only while ${directCount} product${directCount === 1 ? "" : "s"} ${directCount === 1 ? "is" : "are"} assigned directly to it. Reassign them to child categories first.`,
          );
        }
      }
      const spendingCategoryMode =
        data.spendingCategoryMode ?? before.spendingCategoryMode;
      if (
        (parentId !== undefined && parentId !== before.parentId) ||
        spendingCategoryMode !== before.spendingCategoryMode ||
        (spendingCategoryId !== undefined &&
          spendingCategoryId !== before.spendingCategoryId)
      ) {
        const affected = await unwrapDb(tx).execute(
          sql`SELECT 1 FROM "Expense" e JOIN "Product" p ON p.id=e."productId"
          WHERE ${notDeleted("e")} AND ${notDeleted("p")} AND p."categoryId" IN ${hierarchyDescendantsSql("productCategory", [id])} LIMIT 1`,
          "objects",
        );
        if (affected.length)
          assertReviewedSpendingClassification(tx, "productCategory");
      }
      if (
        (spendingCategoryMode === "mapped") !==
        ((spendingCategoryId === undefined
          ? before.spendingCategoryId
          : spendingCategoryId) !==
          null)
      )
        throw new Error(
          "Mapped requires a spending category; inherit and blocked require none",
        );
      const patch = {
        spendingCategoryMode: data.spendingCategoryMode,
        spendingCategoryId,
        name: data.name?.trim(),
        aliases: data.aliases ? normalizeAliases(data.aliases) : undefined,
        inventoryTagPresets: inventoryTagPresetList
          .optional()
          .parse(data.inventoryTagPresets),
        hiddenInventoryTagPresets: inventoryTagPresetList
          .optional()
          .parse(data.hiddenInventoryTagPresets),
        description: data.description,
        parentId,
        sortOrder: data.sortOrder,
        feature: data.feature,
        stockTracked: data.stockTracked,
        commodity: data.commodity,
        ratingProfile: data.ratingProfile,
        groupOnly: data.groupOnly,
      };
      const values = buildPartialUpdateValues(patch);
      if (Object.keys(values).length === 0) return;
      await crud.update(tx, id, values, actor, async () => undefined);
      if (
        parentId !== undefined ||
        data.feature !== undefined ||
        data.spendingCategoryId !== undefined ||
        data.spendingCategoryMode !== undefined
      ) {
        await assertAffectedProductsRemainAdmissible(tx, id);
      }
    });
    return readOutput({ entityId: id });
  },
});

/** A category bound to a behavior feature is structural; it cannot go. */
export const refuseBoundCategories = async (
  tx: DrizzleTransaction,
  ids: ProductCategoryId[],
) => {
  const bound = await tx
    .select({ feature: productCategory.feature })
    .from(productCategory)
    .where(inArray(productCategory.id, ids));
  if (bound.some((row) => row.feature !== null))
    throw new Error("A category with a behavior binding cannot be deleted");
};

// A category's effective feature (`resolution.inherit`), read wherever the
// list SELECTs categories.
import { effectiveFeature } from "./category-feature-read";

export {
  assertAssignableProductCategories,
  assertAssignableProductCategory,
  getCategoryFeature,
  getCategoryFeaturesByShortcode,
  resolveProductCategory,
} from "./category-feature-read";

export async function listProductCategoryTreeOptions(db: Database) {
  const rows = await unwrapDb(db)
    .select({
      id: productCategory.id,
      shortcode: productCategory.shortcode,
      name: productCategory.name,
      aliases: productCategory.aliases,
      description: productCategory.description,
      groupOnly: productCategory.groupOnly,
      effectiveFeature,
    })
    .from(productCategory)
    .where(notDeleted(productCategory))
    .orderBy(
      asc(productCategory.sortOrder),
      asc(productCategory.name),
      asc(productCategory.shortcode),
    );
  const paths = await pathsFor(
    db,
    rows.map((row) => row.id),
  );
  return rows.map((row) => {
    const path = paths.get(row.id) ?? [];
    return {
      id: parseShortcodeFor("productCategory", row.shortcode),
      name: row.name,
      path: path.map(({ id, name }) => ({
        id: parseShortcodeFor("productCategory", id),
        name,
      })),
      aliases: row.aliases,
      description: row.description,
      groupOnly: row.groupOnly,
      ancestorIds: path
        .slice(0, -1)
        .map(({ id }) => parseShortcodeFor("productCategory", id)),
      feature: parseFeature(row.effectiveFeature),
    };
  });
}

/** Features already bound to a live category; each binds at most one. */
export async function listBoundCategoryFeatures(
  db: Database,
): Promise<ProductCategoryFeature[]> {
  const rows = await unwrapDb(db)
    .select({ feature: productCategory.feature })
    .from(productCategory)
    .where(
      and(isNotNull(productCategory.feature), notDeleted(productCategory)),
    );
  return rows.flatMap(({ feature }) => parseFeature(feature) ?? []);
}

/** One batched summary map for callers that already have category ids in rows. */
export async function loadCategorySummaries(
  db: Database | DrizzleTransaction,
  ids?: readonly ProductCategoryId[],
): Promise<Map<ProductCategoryId, RawProductCategorySummary>> {
  if (ids?.length === 0) return new Map();
  const rows = await unwrapDb(db)
    .select({ ...getTableColumns(productCategory), effectiveFeature })
    .from(productCategory)
    .where(
      and(
        notDeleted(productCategory),
        ids ? inArray(productCategory.id, [...ids]) : undefined,
      ),
    );
  const paths = await pathsFor(
    db,
    rows.map((row) => row.id),
  );
  return new Map(
    rows.map((row) => {
      const path = paths.get(row.id) ?? [];
      const summary = rawProductCategorySummary.parse({
        id: parseShortcodeFor("productCategory", row.shortcode),
        name: row.name,
        path: path.map(({ id, name }) => ({
          id: parseShortcodeFor("productCategory", id),
          name,
        })),
        feature: parseFeature(row.effectiveFeature),
      });
      return [parseEntityId("productCategory", row.id), summary] as const;
    }),
  );
}

export const productCategoryRepository = defineRepository("productCategory", {
  schemas: productCategorySchemaBindings,
  scaffold: productCategoryScaffold,
  create: asActor(createProductCategory.read),
  update: asActor(updateProductCategory.read),
});
