import type { DerivedNutritionMode, DerivedPart } from "@cubby/schemas/codec";
import {
  type IngredientId,
  type IngredientShortcode,
  type ProductShortcode,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import {
  rawIngredientOutput,
  type RawIngredientWithFoodLean as IngredientWithFoodLeanOut,
} from "@cubby/schemas/ingredient-raw-read";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import type { ProductPackageForm } from "@cubby/schemas/product-fields";
import type {
  RawProductWithMappings as ProductWithMappings,
  RawProductWithMappingsAndFood,
} from "@cubby/schemas/product-raw-read";
import type { FoodSummary } from "@cubby/schemas/usda-food";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { groupBy, uniq } from "es-toolkit";
import type { z } from "zod";

import { loadPrimaryGtins } from "~/domains/product/server/repo/gtin";
import { foodLookupParamFromProduct } from "~/domains/product/server/repo/helpers";
import { mapProductUnitMappings } from "~/domains/product/server/repo/mappers";
import { storedProductPrice } from "~/domains/product/server/repo/pricing";
import { serviceCategorySql } from "~/domains/product/server/repo/service-category";
import {
  batchEnrichNestedItems,
  batchEnrichWithFood,
} from "~/domains/usda-food/server/repo/usda-helpers";
import type { UsdaFoodBatchPort } from "~/domains/usda-food/server/repo/usda-helpers";
import type { Database } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  ingredient,
  product,
  productCategory,
  productUnitMappings,
} from "~/server/db/schema";
import { loadStoredDerived } from "~/server/generic/derived/repo/read";
import { TraceNames, withTrace } from "~/server/observability/tracing";

import { getIngredientsByIDsLean as getIngredientsByIDsLeanRepo } from "./search";

const enrichProductsWithFood = async (
  usdaClient: UsdaFoodBatchPort,
  products: ProductWithMappings[],
): Promise<RawProductWithMappingsAndFood[]> => {
  return batchEnrichWithFood(products, foodLookupParamFromProduct, usdaClient);
};

/**
 * Batched scaffold records with one cross-ingredient USDA enrichment pass.
 * Used for public entity-envelope reads (`ingredient.getManyByIDs`).
 * Costing and availability use {@link getCostingIngredientsByIDs} and
 * {@link getIngredientAvailabilityInputs} instead to avoid live data-quality,
 * stock-facts, attachment, and display-image hydration.
 */
export const getIngredientsByIDs = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  ids: IngredientId[],
): Promise<IngredientWithFoodLeanOut[]> => {
  return withTrace(
    TraceNames.service("ingredient", "getIngredientsByIDs"),
    async (span) => {
      span.setAttribute("ingredient.requested_count", ids.length);
      const ingredients = await getIngredientsByIDsLeanRepo(db, ids);
      return enrichPreparedIngredients(usdaClient, ingredients);
    },
  );
};

/** Enrich an already captured full ingredient snapshot without reading mutable inputs again. */
const enrichPreparedIngredients = (
  usdaClient: UsdaFoodBatchPort,
  ingredients: Awaited<ReturnType<typeof getIngredientsByIDsLeanRepo>>,
): Promise<IngredientWithFoodLeanOut[]> =>
  batchEnrichNestedItems(
    ingredients,
    (ingredient) => ingredient.product,
    (products) => enrichProductsWithFood(usdaClient, products),
    (ingredient, product) => ({ ...ingredient, product }),
  );

/** Costing-only product projection: conversion, pricing, and USDA lookup inputs without quality or media. */
type CostingProductLean = {
  id: ProductShortcode;
  name: string;
  packageForm: ProductPackageForm | null;
  categoryName: string | null;
  price: number | null;
  pricing: { effectivePrice: number | null };
  unitMappings: ProductWithMappings["unitMappings"];
  labelNutrition: ProductLabelNutrition | null;
  fdc_id: number | null;
  primaryGtin: string | null;
};

type CostingProduct = CostingProductLean & {
  food: FoodSummary | null;
};

export type CostingIngredientLean = {
  id: IngredientShortcode;
  name: string;
  naKinds: z.output<typeof rawIngredientOutput.shape.naKinds>;
  derivedFromIngredientId: IngredientShortcode | null;
  yieldFactor: number | null;
  nutritionMode: DerivedNutritionMode | null;
  product: CostingProductLean[];
};

export type CostingIngredient = Omit<CostingIngredientLean, "product"> & {
  product: CostingProduct[];
};

type AvailabilityProduct = Omit<CostingProduct, "pricing"> & {
  pricing?: { effectivePrice: number | null };
};

export type AvailabilityIngredient = {
  id: IngredientShortcode;
  internalId: IngredientId;
  name: string;
  usuallyOnHand: boolean;
  derivedFromIngredientInternalId: IngredientId | null;
  yieldFactor: number | null;
  nutritionMode: DerivedNutritionMode | null;
  derivedPart: DerivedPart | null;
  product: AvailabilityProduct[];
};

/**
 * Direct flat SQL loader for each ingredient's live products' costing and
 * conversion inputs. Skips `productScaffold.get` entirely so costing and
 * availability never pay for live data-quality evaluation (and its 3s
 * `statement_timeout`), stock-facts queries, attachments, image analyses,
 * display-image resolution, or field envelopes.
 */
const loadCostingProductsForIngredients = async (
  db: Database,
  ids: readonly IngredientId[],
  { pricing }: { pricing: boolean },
): Promise<
  Map<
    IngredientId,
    (Omit<CostingProductLean, "pricing"> & {
      pricing?: { effectivePrice: number | null };
    })[]
  >
> => {
  const uniqueIds = uniq([...ids]);
  const empty = () =>
    new Map<
      IngredientId,
      (Omit<CostingProductLean, "pricing"> & {
        pricing?: { effectivePrice: number | null };
      })[]
    >(uniqueIds.map((id) => [id, []]));
  if (uniqueIds.length === 0) return empty();

  const rows = await unwrapDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      packageForm: product.packageForm,
      categoryId: product.categoryId,
      ingredientId: product.ingredientId,
      price: product.price,
      fdc_id: product.fdc_id,
      labelNutrition: product.labelNutrition,
      service: serviceCategorySql(sql`${product.categoryId}`),
    })
    .from(product)
    .where(and(inArray(product.ingredientId, uniqueIds), notDeleted(product)))
    .orderBy(asc(product.createdAt), asc(product.id));

  if (rows.length === 0) return empty();

  const productIds = rows.map((row) => row.id);
  const categoryIds = uniq(
    rows.flatMap((row) => (row.categoryId ? [row.categoryId] : [])),
  );
  const priceNeededIds = pricing
    ? rows
        .filter((row) => !row.service && row.price === null)
        .map((row) => row.id)
    : [];

  const [mappingRows, gtins, storedPrices, categoryRows] = await Promise.all([
    unwrapDb(db)
      .select()
      .from(productUnitMappings)
      .where(
        and(
          inArray(productUnitMappings.productId, productIds),
          notDeleted(productUnitMappings),
        ),
      ),
    loadPrimaryGtins(db, productIds),
    priceNeededIds.length > 0
      ? loadStoredDerived(db, "product", priceNeededIds, ["price"])
      : Promise.resolve(new Map()),
    categoryIds.length > 0
      ? unwrapDb(db)
          .select({ id: productCategory.id, name: productCategory.name })
          .from(productCategory)
          .where(
            and(
              inArray(productCategory.id, categoryIds),
              notDeleted(productCategory),
            ),
          )
      : Promise.resolve([]),
  ]);

  const categoryNameById = new Map(
    categoryRows.map((row) => [row.id, row.name] as const),
  );
  const mappingsByProduct = groupBy(mappingRows, (row) => row.productId);
  const byIngredient = empty();
  for (const row of rows) {
    if (!row.ingredientId) continue;
    const shortcode = parseShortcodeFor("product", row.shortcode);
    const entry: Omit<CostingProductLean, "pricing"> & {
      pricing?: { effectivePrice: number | null };
    } = {
      id: shortcode,
      name: row.name,
      packageForm: row.packageForm,
      categoryName: row.categoryId
        ? (categoryNameById.get(row.categoryId) ?? null)
        : null,
      price: row.price,
      unitMappings: mapProductUnitMappings(
        shortcode,
        mappingsByProduct[row.id] ?? [],
      ),
      labelNutrition: row.labelNutrition,
      fdc_id: row.fdc_id,
      primaryGtin: gtins.get(row.id) ?? null,
      ...(pricing
        ? {
            pricing: {
              effectivePrice: storedProductPrice(storedPrices, {
                id: row.id,
                price: row.price,
                service: Boolean(row.service),
              }),
            },
          }
        : {}),
    };
    byIngredient.get(row.ingredientId)?.push(entry);
  }
  return byIngredient;
};

/**
 * Lean costing-only ingredient read without USDA enrichment. Used by
 * `RecipeCostingService.prepareRefresh` for deterministic fingerprinting
 * without hitting `ingredientScaffold` or `productScaffold`.
 */
export const getCostingIngredientsByIDsLean = async (
  db: Database,
  ids: readonly IngredientId[],
): Promise<CostingIngredientLean[]> =>
  withTrace(
    TraceNames.service("ingredient", "getCostingIngredientsByIDsLean"),
    async (span) => {
      span.setAttribute("ingredient.requested_count", ids.length);
      if (ids.length === 0) return [];
      const uniqueIds = uniq([...ids]);
      const derivedParent = alias(ingredient, "derivedFromIngredient");
      const [rows, productsById] = await Promise.all([
        unwrapDb(db)
          .select({
            id: ingredient.id,
            shortcode: ingredient.shortcode,
            name: ingredient.name,
            naKinds: ingredient.naKinds,
            yieldFactor: ingredient.yieldFactor,
            nutritionMode: ingredient.nutritionMode,
            derivedFromShortcode: derivedParent.shortcode,
          })
          .from(ingredient)
          .leftJoin(
            derivedParent,
            and(
              eq(derivedParent.id, ingredient.derivedFromIngredientId),
              notDeleted(derivedParent),
            ),
          )
          .where(
            and(inArray(ingredient.id, uniqueIds), notDeleted(ingredient)),
          ),
        loadCostingProductsForIngredients(db, uniqueIds, { pricing: true }),
      ]);
      const byId = new Map(rows.map((row) => [row.id, row]));
      return ids.flatMap((id) => {
        const row = byId.get(id);
        if (!row) return [];
        const products = (productsById.get(id) ?? []).map((p) => ({
          ...p,
          pricing: p.pricing ?? { effectivePrice: p.price },
        }));
        return [
          {
            id: parseShortcodeFor("ingredient", row.shortcode),
            name: row.name,
            naKinds: rawIngredientOutput.shape.naKinds.parse(row.naKinds ?? []),
            derivedFromIngredientId: row.derivedFromShortcode
              ? parseShortcodeFor("ingredient", row.derivedFromShortcode)
              : null,
            yieldFactor: row.yieldFactor,
            nutritionMode: row.nutritionMode,
            product: products,
          },
        ];
      });
    },
  );

/** Enrich a captured lean costing snapshot with USDA foods in one batch pass. */
export const enrichCostingIngredients = (
  usdaClient: UsdaFoodBatchPort,
  ingredients: readonly CostingIngredientLean[],
): Promise<CostingIngredient[]> =>
  batchEnrichNestedItems(
    [...ingredients],
    (entry) => entry.product,
    (products) =>
      batchEnrichWithFood(products, foodLookupParamFromProduct, usdaClient),
    (entry, product) => ({ ...entry, product }),
  );

/**
 * Lean costing-only ingredient read with one cross-ingredient USDA enrichment
 * pass. Skips live data-quality evaluation, stock facts, media, and envelopes.
 */
export const getCostingIngredientsByIDs = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  ids: readonly IngredientId[],
): Promise<CostingIngredient[]> =>
  withTrace(
    TraceNames.service("ingredient", "getCostingIngredientsByIDs"),
    async (span) => {
      span.setAttribute("ingredient.requested_count", ids.length);
      const ingredients = await getCostingIngredientsByIDsLean(db, ids);
      return enrichCostingIngredients(usdaClient, ingredients);
    },
  );

/**
 * Only what availability reads: the ingredient's name and on-hand assumption
 * plus each live product's conversion inputs and USDA food. Shares the flat
 * costing product loader so availability never pays for scaffold quality,
 * stock-facts, media, or field-envelope hydration.
 */
export const getIngredientAvailabilityInputs = async (
  db: Database,
  usdaClient: UsdaFoodBatchPort,
  ids: readonly IngredientId[],
  { pricing }: { pricing: boolean },
): Promise<AvailabilityIngredient[]> =>
  withTrace(
    TraceNames.service("ingredient", "getIngredientAvailabilityInputs"),
    async (span) => {
      span.setAttribute("ingredient.requested_count", ids.length);
      if (ids.length === 0) return [];
      const [rows, productsById] = await Promise.all([
        unwrapDb(db)
          .select({
            id: ingredient.id,
            shortcode: ingredient.shortcode,
            name: ingredient.name,
            usuallyOnHand: ingredient.usuallyOnHand,
            derivedFromIngredientId: ingredient.derivedFromIngredientId,
            yieldFactor: ingredient.yieldFactor,
            nutritionMode: ingredient.nutritionMode,
            derivedPart: ingredient.derivedPart,
          })
          .from(ingredient)
          .where(and(inArray(ingredient.id, [...ids]), notDeleted(ingredient))),
        loadCostingProductsForIngredients(db, ids, { pricing }),
      ]);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const ingredients = ids.flatMap((id) => {
        const row = byId.get(id);
        return row
          ? [
              {
                id: parseShortcodeFor("ingredient", row.shortcode),
                internalId: row.id,
                name: row.name,
                usuallyOnHand: row.usuallyOnHand,
                derivedFromIngredientInternalId: row.derivedFromIngredientId,
                yieldFactor: row.yieldFactor,
                nutritionMode: row.nutritionMode,
                derivedPart: row.derivedPart,
                product: productsById.get(id) ?? [],
              },
            ]
          : [];
      });
      return batchEnrichNestedItems(
        ingredients,
        (entry) => entry.product,
        (products) =>
          batchEnrichWithFood(products, foodLookupParamFromProduct, usdaClient),
        (entry, product) => ({ ...entry, product }),
      );
    },
  );
