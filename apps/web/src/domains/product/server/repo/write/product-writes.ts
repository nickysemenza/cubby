import type { ActorContext } from "@cubby/schemas/context";
import {
  type ProductCreateInput,
  type ProductUpdateInput,
} from "@cubby/schemas/entities/product";
import type { ImageRawOut as RawImageOutput } from "@cubby/schemas/entity-contracts/image";
import {
  ingredientShortcode,
  productShortcode,
} from "@cubby/schemas/identifiers";
import {
  type ProductId,
  type ProductShortcode,
  parseEntityId,
} from "@cubby/schemas/identifiers";
import type {
  ProductSummariesInput,
  ProductSummariesOut,
} from "@cubby/schemas/product";
import type {
  RawProductDetail,
  RawProductOutput,
} from "@cubby/schemas/product-raw-read";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { eq, and } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { uniq } from "es-toolkit";

import { foodLookupParamFromProduct } from "~/domains/product/server/repo/helpers";
import { productUnitPriceDetailFields } from "~/domains/product/server/repo/list-enrichment";
import { buildNutritionDisplay } from "~/domains/product/server/repo/nutrition-display";
import {
  batchEnrichWithFood,
  type UsdaFoodBatchPort,
} from "~/domains/usda-food/server/repo/usda-helpers";
import { operationDefinition } from "~/lib/operation-observability";
import { deleteStoredObjects } from "~/server/clients/s3";
import type { UsdaFoodLookupPort } from "~/server/clients/usda";
import type { Database } from "~/server/db";
import {
  runAfterCommit,
  databaseForTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { getRelationalDb } from "~/server/db/relational";
import { product as productTable } from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import {
  resolveAllOrThrow,
  resolveOrThrow,
} from "~/server/generic/shortcode/repo/shortcode-resolver";
import { observeOperationPhase } from "~/server/observability/observed-request";

import {
  createProductRecord,
  readProductById,
  getProductImagesByProductIds,
  getProductsForFoodLookup,
  updateProduct as updateProductRepo,
} from "../crud";
import { getProductUnitMappingsByProductIds } from "../unit-mappings";

export type ProductMutationSnapshot = Pick<RawProductDetail, "id"> & {
  ingredient: Pick<NonNullable<RawProductDetail["ingredient"]>, "id"> | null;
};

type ProductReceiptSnapshot = ProductMutationSnapshot &
  Pick<RawProductDetail, "name">;

export type ProductWriteResult<TOutput = RawProductDetail> = {
  output: TOutput;
  entityId: ProductId;
};

/** Only ingredient identity is needed to recompute recipes before or after a write. */
const readProductMutationSnapshot = async (
  db: Database,
  id: ProductId,
): Promise<ProductReceiptSnapshot> => {
  const current = await getRelationalDb(db).query.product.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          and(eq(productTable.id, id), notDeleted(productTable)),
        ),
    },
    columns: { shortcode: true, name: true },
    with: { ingredient: { columns: { shortcode: true, deletedAt: true } } },
  });
  if (!current)
    throw createAppError("PRODUCT_NOT_FOUND", `Product ${id} not found`);
  return {
    id: productShortcode.parse(current.shortcode),
    name: current.name,
    ingredient:
      current.ingredient && !current.ingredient.deletedAt
        ? { id: ingredientShortcode.parse(current.ingredient.shortcode) }
        : null,
  };
};

export type ProductWriteActions<
  TOutput extends ProductMutationSnapshot = RawProductDetail,
> = {
  getProductByID(id: ProductId): Promise<RawProductDetail>;
  getProductMutationSnapshot(id: ProductId): Promise<ProductMutationSnapshot>;
  createProduct(
    data: ProductCreateInput,
    actor: ActorContext,
  ): Promise<ProductWriteResult<TOutput>>;
  updateProduct(
    id: ProductId,
    data: ProductUpdateInput["data"],
    actor: ActorContext,
  ): Promise<ProductWriteResult<TOutput>>;
};

export const getProductWithFood = async (
  db: Database,
  usdaClient: UsdaFoodLookupPort,
  id: ProductId,
): Promise<RawProductDetail> => {
  const product = await readProductById(db, id);

  // Writers hold a single-food lookup port rather than the kernel's batch
  // client, so food and the values derived from it are overlaid here.
  const lookupParam = foodLookupParamFromProduct(product);
  const food = await observeOperationPhase(
    operationDefinition("entity.detail"),
    "food",
    () =>
      lookupParam ? usdaClient.findFood(lookupParam) : Promise.resolve(null),
  );

  return {
    ...product,
    ...productUnitPriceDetailFields({ ...product, food }),
    nutritionDisplay: buildNutritionDisplay({
      labelNutrition: product.labelNutrition,
      food,
    }),
    food,
  };
};

const getProductFoodSummaries = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  ids: ProductId[],
): Promise<Record<string, FoodSummary | null>> => {
  const uniqueIds = uniq(ids);
  const result: Record<string, FoodSummary | null> = Object.fromEntries(
    uniqueIds.map((id) => [id, null]),
  );
  if (uniqueIds.length === 0) return result;

  const products = await getProductsForFoodLookup(db, uniqueIds);
  const productsWithFood = await batchEnrichWithFood(
    products,
    foodLookupParamFromProduct,
    usdaClient,
  );

  for (const product of productsWithFood) {
    result[product.id] = product.food;
  }

  return result;
};

type RawProductSummariesOut = Omit<ProductSummariesOut, "images"> & {
  images?: Record<string, RawImageOutput[]>;
};

export const getProductSummaries = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  shortcodes: ProductShortcode[],
  include: ProductSummariesInput["include"],
): Promise<RawProductSummariesOut> => {
  const ids = await resolveAllOrThrow(db, "product", shortcodes);
  const shortcodeById = new Map(
    shortcodes.map((shortcode, i) => {
      return [ids[i]!, shortcode] as const;
    }),
  );
  const rekey = <T>(record: Record<string, T>): Record<string, T> =>
    Object.fromEntries(
      Object.entries(record).flatMap(([id, value]) => {
        const shortcode = shortcodeById.get(parseEntityId("product", id));
        return shortcode ? [[shortcode, value]] : [];
      }),
    );
  const requested = new Set(include);
  const summaries: RawProductSummariesOut = {};

  await Promise.all([
    requested.has("food")
      ? getProductFoodSummaries(db, usdaClient, ids).then((food) => {
          summaries.food = rekey(food);
        })
      : undefined,
    requested.has("images")
      ? getProductImagesByProductIds(db, ids).then((images) => {
          summaries.images = rekey(images);
        })
      : undefined,
    requested.has("unitMappings")
      ? getProductUnitMappingsByProductIds(db, ids).then((unitMappings) => {
          summaries.unitMappings = Object.fromEntries(
            Object.entries(unitMappings).flatMap(([id, mappings]) => {
              const shortcode = shortcodeById.get(parseEntityId("product", id));
              return shortcode
                ? [
                    [
                      shortcode,
                      mappings.map((mapping) => ({
                        ...mapping,
                        sourceMetadata: {
                          type: "product" as const,
                          productId: shortcode,
                        },
                      })),
                    ],
                  ]
                : [];
            }),
          );
        })
      : undefined,
  ]);

  return summaries;
};

const createProductWithOutput = async <TOutput>(
  db: Database,
  data: ProductCreateInput,
  actor: ActorContext,
  readOutput: (product: RawProductOutput, id: ProductId) => Promise<TOutput>,
): Promise<ProductWriteResult<TOutput>> => {
  const ingredientEntityId = data.ingredientId
    ? await resolveOrThrow(db, "ingredient", data.ingredientId)
    : null;
  const growsPlantEntityId = data.growsPlantId
    ? await resolveOrThrow(db, "plant", data.growsPlantId)
    : null;
  const { output: product, entityId: productId } = await createProductRecord(
    db,
    {
      ...data,
      categoryId:
        data.categoryId == null
          ? data.categoryId
          : await resolveOrThrow(db, "productCategory", data.categoryId),
      ingredientId: ingredientEntityId,
      growsPlantId: growsPlantEntityId,
    },
    actor,
  );
  try {
    return {
      output: await readOutput(product, productId),
      entityId: productId,
    };
  } catch (error) {
    // The row is committed at this point. A bare rethrow reads as "the create
    // failed" and gets retried into a duplicate; say what actually happened.
    throw createAppError(
      "WRITE_COMMITTED_READBACK_FAILED",
      `Product ${product.id} was created, but reading it back failed. Do not create it again; fetch it by id.`,
      error,
    );
  }
};

const updateProductWithOutput = async <TOutput>(
  db: Database,
  id: ProductId,
  data: ProductUpdateInput["data"],
  actor: ActorContext,
  readOutput: (product: RawProductOutput, id: ProductId) => Promise<TOutput>,
): Promise<ProductWriteResult<TOutput>> => {
  // Explicit `== null` (not a truthy check): the falsy branch must narrow to
  // `null | undefined` so it matches the branded `IngredientId | null |
  // undefined` the repo expects — a truthy check leaves the branch typed as
  // the unbranded `IngredientShortcode`, since TS can't prove a non-literal
  // string type is never empty.
  const ingredientEntityId =
    data.ingredientId == null
      ? data.ingredientId
      : await resolveOrThrow(db, "ingredient", data.ingredientId);
  const growsPlantEntityId =
    data.growsPlantId == null
      ? data.growsPlantId
      : await resolveOrThrow(db, "plant", data.growsPlantId);
  const { product, detachedImageKeys } = await updateProductRepo(
    db,
    id,
    {
      ...data,
      categoryId:
        data.categoryId == null
          ? data.categoryId
          : await resolveOrThrow(db, "productCategory", data.categoryId),
      ingredientId: ingredientEntityId,
      growsPlantId: growsPlantEntityId,
    },
    actor,
  );
  // After the commit, never inside it: an R2 delete has no rollback. Best-effort
  // by contract — stranded bytes are cheaper than failing a committed update.
  await runAfterCommit(db, () => deleteStoredObjects(detachedImageKeys));
  // Eager recompute of dependent recipes (and inventory valuations) happens at
  // the router layer (covers UI + MCP callers) — see the product router's
  // update proc.
  return {
    output: await readOutput(product, id),
    entityId: id,
  };
};

const createProductWithFood = (
  db: Database,
  usdaClient: UsdaFoodLookupPort,
  data: ProductCreateInput,
  actor: ActorContext,
): Promise<ProductWriteResult> =>
  createProductWithOutput(db, data, actor, (_, id) =>
    getProductWithFood(db, usdaClient, id),
  );

const updateProductWithFood = (
  db: Database,
  usdaClient: UsdaFoodLookupPort,
  id: ProductId,
  data: ProductUpdateInput["data"],
  actor: ActorContext,
): Promise<ProductWriteResult> =>
  updateProductWithOutput(db, id, data, actor, (_, id) =>
    getProductWithFood(db, usdaClient, id),
  );

export const createProductWriteActions = (
  db: Database,
  usdaClient: UsdaFoodLookupPort,
): ProductWriteActions => ({
  getProductByID: (id) => getProductWithFood(db, usdaClient, id),
  getProductMutationSnapshot: (id) => readProductMutationSnapshot(db, id),
  createProduct: (data, actor) =>
    createProductWithFood(db, usdaClient, data, actor),
  updateProduct: (id, data, actor) =>
    updateProductWithFood(db, usdaClient, id, data, actor),
});

/** Kernel receipts need no quality, recipe coverage, gallery or USDA hydration. */
export const createProductReceiptActions = (
  db: Database,
  usdaClient: UsdaFoodLookupPort,
  options?: { ingredientLinkOnly?: boolean },
): ProductWriteActions<ProductReceiptSnapshot> => {
  const references = async (
    data: Pick<
      ProductUpdateInput["data"],
      "categoryId" | "ingredientId" | "growsPlantId"
    >,
  ) => ({
    categoryId:
      data.categoryId == null
        ? data.categoryId
        : await resolveOrThrow(db, "productCategory", data.categoryId),
    ingredientId:
      data.ingredientId == null
        ? data.ingredientId
        : await resolveOrThrow(db, "ingredient", data.ingredientId),
    growsPlantId:
      data.growsPlantId == null
        ? data.growsPlantId
        : await resolveOrThrow(db, "plant", data.growsPlantId),
  });
  return {
    getProductByID: (id) => getProductWithFood(db, usdaClient, id),
    getProductMutationSnapshot: (id) => readProductMutationSnapshot(db, id),
    createProduct: async (data, actor) => {
      const refs = await references(data);
      return createProductRecord(
        db,
        { ...data, ...refs, ingredientId: refs.ingredientId ?? null },
        actor,
        undefined,
        (tx, row) =>
          readProductMutationSnapshot(databaseForTransaction(tx), row.id),
      );
    },
    updateProduct: async (id, data, actor) => {
      const { product, detachedImageKeys } = await updateProductRepo(
        db,
        id,
        { ...data, ...(await references(data)) },
        actor,
        async (tx, row) =>
          row.ingredientId
            ? readProductMutationSnapshot(databaseForTransaction(tx), row.id)
            : {
                id: productShortcode.parse(row.shortcode),
                name: row.name,
                ingredient: null,
              },
        options,
      );
      await runAfterCommit(db, () => deleteStoredObjects(detachedImageKeys));
      return { output: product, entityId: id };
    },
  };
};
