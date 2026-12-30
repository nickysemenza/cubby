import type { ActorContext } from "@cubby/schemas/context";
import type {
  ProductCategoryCreateInput,
  ProductCategoryUpdateData,
} from "@cubby/schemas/entities/productCategory";
import { productCategoryRawOut as rawProductCategoryOut } from "@cubby/schemas/entity-contracts/productCategory";
import { normalizeAliases } from "@cubby/schemas/entity-definitions/field-policy";
import {
  type ProductCategoryId,
  type ProductCategoryShortcode,
  parseEntityId,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import type {
  ProductCategoryFeature,
  RawProductCategorySummary,
} from "@cubby/schemas/product-category-fields";
import {
  inventoryTagPresetList,
  PRODUCT_CATEGORY_MAX_DEPTH as MAX_PRODUCT_CATEGORY_DEPTH,
  rawProductCategorySummary,
} from "@cubby/schemas/product-category-fields";
import { and, asc, count, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { validateLiveInheritedPolicies } from "~/domains/expense/server/repo/inheritance-validation";
import { assertProductCategoryChange } from "~/domains/product/server/repo/classification";
import { assertAssignableSpendingCategory } from "~/domains/spending-category/server/repo/assignable";
import { assertReviewedSpendingClassification } from "~/domains/spending-category/server/repo/spending-classification-review-authorization";
import { productCategorySchemaBindings } from "~/entity/generated/entity-schema-bindings.productCategory.gen";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { buildPartialUpdateValues } from "~/server/db/helpers/transform";
import { product, productCategory } from "~/server/db/schema";
import {
  type MutationReceipt,
  readMutationById,
} from "~/server/entity-kernel/repo/mutation-writer";
import {
  asActor,
  createEntityCrud,
  defineMutationWriter,
  defineRepository,
} from "~/server/entity-kernel/repo/repository";
import { createAppError } from "~/server/errors/app-error";
import { logAuditEntry } from "~/server/generic/audit-log/repo/audit-log";
import { hierarchyDescendantsSql } from "~/server/generic/list/repo/hierarchy";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";

import { effectiveFeature, parseFeature } from "./category-feature-read";
import { pathsFor, productCategoryScaffold } from "./list-scaffold";

const assertSpendingMappingConsistent = (
  mode: string,
  spendingCategoryId: string | null,
) => {
  if ((mode === "mapped") !== (spendingCategoryId !== null))
    throw new Error(
      "Mapped requires a spending category; inherit and blocked require none",
    );
};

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
 * classification and inheritance own the cross-domain checks.
 */
const assertAffectedProductsRemainAdmissible = async (
  tx: DrizzleTransaction,
  categoryId: ProductCategoryId,
) => {
  const products = await unwrapDb(tx)
    .select({
      id: product.id,
      categoryId: sql<string>`${product.categoryId}`,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        sql`${product.categoryId} IN ${hierarchyDescendantsSql("productCategory", [categoryId])}`,
      ),
    );
  for (const item of products) {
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
      assertSpendingMappingConsistent(
        data.spendingCategoryMode,
        spendingCategoryId,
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
      assertSpendingMappingConsistent(
        spendingCategoryMode,
        spendingCategoryId === undefined
          ? before.spendingCategoryId
          : spendingCategoryId,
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
    const path = (paths.get(row.id) ?? []).map(({ id, name }) => ({
      id: parseShortcodeFor("productCategory", id),
      name,
    }));
    return {
      id: parseShortcodeFor("productCategory", row.shortcode),
      name: row.name,
      path,
      aliases: row.aliases,
      description: row.description,
      groupOnly: row.groupOnly,
      ancestorIds: path.slice(0, -1).map(({ id }) => id),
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
    .select({
      id: productCategory.id,
      shortcode: productCategory.shortcode,
      name: productCategory.name,
      effectiveFeature,
    })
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
