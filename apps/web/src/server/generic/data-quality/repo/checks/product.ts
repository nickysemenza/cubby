import {
  entityQualityCheckState,
  type EntityQualityCheckState,
} from "@cubby/schemas/data-quality-shape";
import { externalIdKind } from "@cubby/schemas/external-id";
import {
  type ProductCategoryFeature,
  productCategoryFeatureValues,
  SERVICE_PRODUCT_FEATURES,
} from "@cubby/schemas/product-category-fields";
import { productKindSchema } from "@cubby/schemas/product-fields";
import { type InventoryPlacement } from "@cubby/schemas/values/category-theme";
import { and, type SQL, sql } from "drizzle-orm";

import type { Database, DrizzleTransaction } from "~/server/db";
import { effectiveFieldInSql } from "~/server/db/computed/effective-field";
import { expenseAcquisitionSql } from "~/server/db/computed/expense-aggregate-sql";
import { isRecurringProduct } from "~/server/db/computed/product-recurrence";
import { hasTextSql } from "~/server/db/computed/text-whitespace";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { imageDerivative } from "~/server/db/retained-tables";
import { product } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { loadProductQualityCheckHooks } from "~/server/entity-kernel/plugins";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import {
  compatibleSubjectLiftOutputs,
  productHasDisplayableImageSql,
  readyCutoutWhere,
} from "~/server/entity-kernel/repo/image-media-sql";
import { hasOpenNeedsYouQuestionSql } from "~/server/generic/data-quality/repo/builders";
import {
  type Condition,
  filled,
  not,
  present,
} from "~/server/generic/data-quality/repo/rules";
import {
  defineStoredEntityChecks,
  type PurchaseVisibility,
} from "~/server/generic/data-quality/repo/stored-registry";

import { isEnergyMapping, wholeMappingVerdict } from "./food-mapping-signals";

const asinKind = sqlEnumConstant(externalIdKind, externalIdKind.enum.asin);
const durableKind = sqlEnumConstant(
  productKindSchema,
  productKindSchema.enum.durable,
);
const consumableKind = sqlEnumConstant(
  productKindSchema,
  productKindSchema.enum.consumable,
);

function categoryFeatureLiteral(feature: ProductCategoryFeature): SQL {
  if (!productCategoryFeatureValues.includes(feature)) {
    throw new Error(`Invalid product category feature: ${String(feature)}`);
  }
  return sql.raw(`'${feature}'`);
}

const categoryFeatureInSql = (
  categoryIdExpr: SQL,
  features: readonly ProductCategoryFeature[],
): SQL<boolean> => {
  if (features.length === 0) return sql<boolean>`false`;
  const matches = effectiveFieldInSql(
    "productCategory",
    "feature",
    categoryIdExpr,
    sql.join(features.map(categoryFeatureLiteral), sql`, `),
  );
  if (matches === null)
    throw new Error("productCategory.feature no longer inherits by hierarchy");
  return matches;
};

const commodityCategorySql = (categoryIdExpr: SQL): SQL<boolean> => {
  const matches = effectiveFieldInSql(
    "productCategory",
    "commodity",
    categoryIdExpr,
    sql.raw("true"),
  );
  if (matches === null)
    throw new Error(
      "productCategory.commodity no longer inherits by hierarchy",
    );
  return matches;
};

const serviceCategorySql = (categoryIdExpr: SQL): SQL<boolean> =>
  categoryFeatureInSql(categoryIdExpr, SERVICE_PRODUCT_FEATURES);

type Product = typeof product;

const AMAZON_SOURCE = "amazon";

// includes-installed: a fixture is in scope for the image and purchase checks
// the same as any other stocked product.
const hasInventory = (t: Product) => sql`EXISTS (
  SELECT 1 FROM "InventoryEntry" dq_inventory
  WHERE dq_inventory."productId" = ${outer(t.id)}
    AND ${notDeleted("dq_inventory")}
)`;

const stockPlacement: InventoryPlacement = "stock";

const hasStock = (t: Product) => sql`EXISTS (
  SELECT 1 FROM "InventoryEntry" dq_stock
  WHERE dq_stock."productId" = ${outer(t.id)}
    AND ${notDeleted("dq_stock")}
    AND dq_stock."placement" = ${stockPlacement}
)`;

// The shared definition (live attachment, live Image, not a `label`, not a PDF
// manual) also drives the image presence filter, the backfill selections and
// the UPC-gap detector.
const hasDisplayableImage = (t: Product) => productHasDisplayableImageSql(t.id);

// The same cutout `representations.transparent` serves.
const hasCutout = (t: Product) =>
  productHasDisplayableImageSql(
    t.id,
    (source) => sql`EXISTS (
      SELECT 1 FROM ${imageDerivative}
      WHERE ${readyCutoutWhere(source, compatibleSubjectLiftOutputs)}
    )`,
  );

const hasAmazonPurchase = (
  t: Product,
  visible?: PurchaseVisibility,
) => sql`EXISTS (
  SELECT 1
  FROM "Expense" dq_ae
  JOIN "Purchase" dq_ap ON dq_ap."id" = dq_ae."purchaseId" AND ${notDeleted("dq_ap")}
  JOIN "Vendor" dq_av ON dq_av."id" = dq_ap."vendorId" AND ${notDeleted("dq_av")}
  WHERE dq_ae."productId" = ${outer(t.id)}
    AND ${notDeleted("dq_ae")} ${visible ? sql`AND ${visible.expense(sql`dq_ae."purchaseId"`, sql`dq_ae."bookingTransactionCode"`)}` : sql``}
    AND lower(dq_av."name") LIKE 'amazon%'
)`;

const hasAmazonId = (t: Product) => sql`EXISTS (
  SELECT 1 FROM "EntityExternalId" dq_asin
  WHERE dq_asin."entityId" = ${outer(t.id)}
    AND ${notDeleted("dq_asin")}
    AND dq_asin."source" = ${AMAZON_SOURCE}
    AND dq_asin."kind" = ${asinKind}
)`;

// Only a line that brought the Product in counts as purchase evidence: an
// eBay sale or a discard is a product-linked Expense too
// (`expenseAcquisitionSql`).
const hasAcquiringExpense = (t: Product) => sql`EXISTS (
  SELECT 1 FROM "Expense" dq_acq
  WHERE dq_acq."productId" = ${outer(t.id)} AND ${notDeleted("dq_acq")}
    AND ${sql.raw(actualExpenseSql("dq_acq"))}
    AND ${sql.raw(expenseAcquisitionSql("dq_acq"))}
)`;

// Identity links alone do not prove that the household acquired a Product.
// Confirmation requires a live order; it carries no item cost or quantity.
const hasPurchaseProductLink = (t: Product) => sql`EXISTS (
  SELECT 1 FROM "EntityLink" dq_pp
  JOIN "Purchase" dq_purchase ON dq_purchase."id" = dq_pp."fromEntityId" AND ${notDeleted("dq_purchase")}
  WHERE dq_pp."toEntityId" = ${outer(t.id)} AND ${notDeleted("dq_pp")} AND dq_pp."kind" = 'purchaseProduct'
    AND dq_pp."acquisitionConfirmed" = true
)`;

const hasExternalId = (t: Product) => sql`EXISTS (
  SELECT 1 FROM "EntityExternalId" dq_xid
  WHERE dq_xid."entityId" = ${outer(t.id)} AND ${notDeleted("dq_xid")}
    AND ${hasTextSql(sql`dq_xid."externalId"`)}
)`;

// A soft-deleted category still sits in `categoryId`; it classifies nothing.
const hasLiveCategory = (t: Product) => sql`EXISTS (
  SELECT 1 FROM "ProductCategory" dq_cat
  WHERE dq_cat."id" = ${outer(t.categoryId)} AND ${notDeleted("dq_cat")}
)`;

const hasLiveIngredient = (t: Product) => sql`EXISTS (
  SELECT 1 FROM "Ingredient" dq_ing
  WHERE dq_ing."id" = ${outer(t.ingredientId)} AND ${notDeleted("dq_ing")}
)`;

const hasSavedPrice = (id: SQL) => sql`EXISTS (
  SELECT 1 FROM "Price" dq_pr
  WHERE dq_pr."productId" = ${id} AND ${notDeleted("dq_pr")} AND dq_pr."amountUnit" = 'each'
)`;

const hasUnitMapping = (t: Product) => sql`EXISTS (
  SELECT 1 FROM "ProductUnitMapping" dq_um
  WHERE dq_um."productId" = ${outer(t.id)} AND ${notDeleted("dq_um")}
)`;

// The category's own name and its ancestors' names (max depth 3), lowercased,
// for the fresh-produce versus packaged-goods reading of a `whole` mapping.
const categoryPath = (t: Product) => sql<string | null>`(
  SELECT lower(concat_ws(' / ', dq_cp0."name", dq_cp1."name", dq_cp2."name"))
  FROM "ProductCategory" dq_cp0
  LEFT JOIN "ProductCategory" dq_cp1 ON dq_cp1."id" = dq_cp0."parentId" AND ${notDeleted("dq_cp1")}
  LEFT JOIN "ProductCategory" dq_cp2 ON dq_cp2."id" = dq_cp1."parentId" AND ${notDeleted("dq_cp2")}
  WHERE dq_cp0."id" = ${outer(t.categoryId)} AND ${notDeleted("dq_cp0")}
)`;

const hasNutrition = (t: Product) =>
  sql<boolean>`(${t.fdc_id} IS NOT NULL OR ${t.labelNutrition} IS NOT NULL OR ${t.usdaUnavailable} IS TRUE)`;

const DURABLE_PRODUCT_FEATURES: readonly ProductCategoryFeature[] = [
  "tools",
  "tool-accessories",
  "storage",
  "hardware",
  "electronics",
  "books",
  "music",
  "apparel",
];

const CONSUMABLE_PRODUCT_FEATURES: readonly ProductCategoryFeature[] = [
  "food",
  "tool-consumables",
  "supplies",
  "planting",
];

const isMiscCollection = (t: Product) =>
  sql<boolean>`lower(${t.name}) LIKE 'misc:%'`;
const isService = (t: Product) => serviceCategorySql(outer(t.categoryId));
// The Product's own flag, or a commodity category at or above its category.
const isCommodity = (t: Product) =>
  sql<boolean>`(${t.commodity} OR ${commodityCategorySql(outer(t.categoryId))})`;
export const catalogResearchDoesNotApply = (t: Product) =>
  sql`${isCommodity(t)} OR ${isMiscCollection(t)} OR ${isService(t)}`;

const isStockedOrTracked = (t: Product) =>
  sql<boolean>`(${hasInventory(t)} OR ${t.stockTracked} IS TRUE)`;

const isDurableProduct = (t: Product) =>
  sql<boolean>`(${t.kind} IS NOT DISTINCT FROM ${durableKind} OR (${t.kind} IS DISTINCT FROM ${consumableKind} AND coalesce(${categoryFeatureInSql(outer(t.categoryId), DURABLE_PRODUCT_FEATURES)}, false)))`;

const isConsumableProduct = (t: Product) =>
  sql<boolean>`(${t.kind} IS NOT DISTINCT FROM ${consumableKind} OR (${t.kind} IS DISTINCT FROM ${durableKind} AND coalesce(${categoryFeatureInSql(outer(t.categoryId), CONSUMABLE_PRODUCT_FEATURES)}, false)))`;

// Active within 1 year: judged by latest acquiring Expense/Purchase date when
// dated acquisition evidence exists, falling back to Product updatedAt/createdAt
// for newly created records without dated acquisitions yet.
const isActiveWithinYear = (
  t: Product,
  visible?: PurchaseVisibility,
) => sql<boolean>`coalesce(
  (
    SELECT max(dq_act_d.acq_date) >= (CURRENT_DATE - INTERVAL '1 year')
    FROM (
      SELECT coalesce(dq_act_e."date", dq_act_p."date") AS acq_date
      FROM "Expense" dq_act_e
      LEFT JOIN "Purchase" dq_act_p ON dq_act_p."id" = dq_act_e."purchaseId" AND ${notDeleted("dq_act_p")}
      WHERE dq_act_e."productId" = ${outer(t.id)}
        AND ${notDeleted("dq_act_e")} ${visible ? sql`AND ${visible.expense(sql`dq_act_e."purchaseId"`, sql`dq_act_e."bookingTransactionCode"`)}` : sql``}
        AND ${sql.raw(actualExpenseSql("dq_act_e"))}
        AND ${sql.raw(expenseAcquisitionSql("dq_act_e"))}
        AND coalesce(dq_act_e."date", dq_act_p."date") IS NOT NULL
      UNION ALL
      SELECT dq_act_lp."date" AS acq_date
      FROM "EntityLink" dq_act_l
      JOIN "Purchase" dq_act_lp ON dq_act_lp."id" = dq_act_l."fromEntityId" AND ${notDeleted("dq_act_lp")}
      WHERE dq_act_l."toEntityId" = ${outer(t.id)}
        AND ${notDeleted("dq_act_l")} ${visible ? sql`AND ${visible.includes(sql`dq_act_l."fromEntityId"`)}` : sql``}
        AND dq_act_l."kind" = 'purchaseProduct'
        AND dq_act_l."acquisitionConfirmed" = true
        AND dq_act_lp."date" IS NOT NULL
    ) dq_act_d
  ),
  coalesce(${t.updatedAt}, ${t.createdAt}) >= (now() - INTERVAL '1 year'),
  false
)`;

/** Flag only active, stocked, recurring, or durable goods (skip one-off consumables and historical non-stocked items >1 year old). */
const productResearchApplies = (t: Product, visible?: PurchaseVisibility) =>
  sql<boolean>`coalesce(${isStockedOrTracked(t)} OR ${isRecurringProduct(outer(t.id), visible)} OR ${isDurableProduct(t)} OR (${isActiveWithinYear(t, visible)} AND NOT ${isConsumableProduct(t)}), false)`;

const catalogChecks = (t: Product, applies: SQL) => ({
  product_brand: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN ${catalogResearchDoesNotApply(t)} OR NOT ${applies} THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${t.brandId} IS NOT NULL THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  product_external_id: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN ${catalogResearchDoesNotApply(t)} OR NOT ${applies} THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${hasTextSql(sql`${t.model}`)} OR ${hasExternalId(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  product_category: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN NOT ${applies} THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${hasLiveCategory(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  product_image: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN NOT ${hasInventory(t)} OR ${catalogResearchDoesNotApply(t)} THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${hasDisplayableImage(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
});

const nutritionCheck = (t: Product) => sql<
  Exclude<EntityQualityCheckState, "waived">
>`CASE
    WHEN ${catalogResearchDoesNotApply(t)} OR NOT ${hasLiveIngredient(t)} THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${hasNutrition(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`;
const memberChecks = (t: Product, visible: PurchaseVisibility) => {
  // Prices are household facts, so a saved one counts beside visible purchases.
  const priced = sql`(${t.price} IS NOT NULL OR ${hasSavedPrice(outer(t.id))} OR ${visible.hasPrice(outer(t.id))})`;
  // A member projection cannot prove household-wide absence of acquisition
  // or retaining edges. The household evaluator still checks both.
  const unavailable = sql<EntityQualityCheckState>`${entityQualityCheckState.enum.not_applicable}::text`;
  return {
    product_nutrition: nutritionCheck(t),
    product_cutout: sql<EntityQualityCheckState>`CASE WHEN ${categoryFeatureInSql(outer(t.categoryId), ["apparel"])} IS NOT TRUE OR NOT ${hasInventory(t)} OR NOT ${hasDisplayableImage(t)} THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${hasCutout(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
    product_orphaned: unavailable,
    product_unpurchased: unavailable,
    product_price: sql<EntityQualityCheckState>`CASE WHEN ${isService(t)} OR ${isMiscCollection(t)} OR NOT ${hasStock(t)} THEN ${entityQualityCheckState.enum.not_applicable}::text
      WHEN ${priced} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
    product_package_size: sql<EntityQualityCheckState>`CASE WHEN ${catalogResearchDoesNotApply(t)} OR NOT ${hasLiveIngredient(t)} OR NOT ${priced} THEN ${entityQualityCheckState.enum.not_applicable}::text
      WHEN ${hasUnitMapping(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  };
};
const liveChecks = (t: Product, visible?: PurchaseVisibility) => ({
  ...catalogChecks(t, productResearchApplies(t, visible)),
  ...(visible && {
    ...memberChecks(t, visible),
    amazon_asin: sql<EntityQualityCheckState>`CASE
      WHEN ${catalogResearchDoesNotApply(t)} OR NOT ${hasAmazonPurchase(t, visible)} THEN ${entityQualityCheckState.enum.not_applicable}::text
      WHEN ${hasAmazonId(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  }),
});

/**
 * Compact snapshot overlay for Product's 4 household `liveChecks`: resolves
 * the 3-level category ancestor chain (`commodity` + `feature`), `hasInventory`,
 * `catalogResearchDoesNotApply`, and `productResearchApplies` once per row
 * instead of repeating 24 recursive `ProductCategory` CTEs and 6 activity scans.
 */
const liveChecksOverlay = (t: Product): SQL => {
  const serviceList = sql.join(
    SERVICE_PRODUCT_FEATURES.map(categoryFeatureLiteral),
    sql`, `,
  );
  const durableList = sql.join(
    DURABLE_PRODUCT_FEATURES.map(categoryFeatureLiteral),
    sql`, `,
  );
  const consumableList = sql.join(
    CONSUMABLE_PRODUCT_FEATURES.map(categoryFeatureLiteral),
    sql`, `,
  );
  const na = sql`${entityQualityCheckState.enum.not_applicable}::text`;
  const pass = sql`${entityQualityCheckState.enum.pass}::text`;
  const gap = sql`${entityQualityCheckState.enum.gap}::text`;
  return sql`(
    SELECT jsonb_build_object(
      'product_brand', CASE WHEN p_ov.skip OR NOT p_ov.applies THEN ${na}
        WHEN ${t.brandId} IS NOT NULL THEN ${pass} ELSE ${gap} END,
      'product_external_id', CASE WHEN p_ov.skip OR NOT p_ov.applies THEN ${na}
        WHEN ${hasTextSql(sql`${t.model}`)} OR ${hasExternalId(t)} THEN ${pass} ELSE ${gap} END,
      'product_category', CASE WHEN NOT p_ov.applies THEN ${na}
        WHEN p_ov.has_cat THEN ${pass} ELSE ${gap} END,
      'product_image', CASE WHEN NOT p_ov.has_inv OR p_ov.skip THEN ${na}
        WHEN ${hasDisplayableImage(t)} THEN ${pass} ELSE ${gap} END
    )
    FROM (
      SELECT
        COALESCE(cat.has_cat, false) AS has_cat,
        inv.has_inv,
        (
          ${t.commodity}
          OR COALESCE(cat.is_commodity, false)
          OR ${isMiscCollection(t)}
          OR COALESCE(cat.eff_feature IN (${serviceList}), false)
        ) AS skip,
        COALESCE(
          inv.has_inv
          OR ${t.stockTracked} IS TRUE
          OR ${isRecurringProduct(outer(t.id))}
          OR (${t.kind} IS NOT DISTINCT FROM ${durableKind} OR (${t.kind} IS DISTINCT FROM ${consumableKind} AND COALESCE(cat.eff_feature IN (${durableList}), false)))
          OR (
            ${isActiveWithinYear(t)}
            AND NOT (${t.kind} IS NOT DISTINCT FROM ${consumableKind} OR (${t.kind} IS DISTINCT FROM ${durableKind} AND COALESCE(cat.eff_feature IN (${consumableList}), false)))
          ),
          false
        ) AS applies
      FROM (SELECT ${hasInventory(t)} AS has_inv) inv
      LEFT JOIN LATERAL (
        SELECT
          true AS has_cat,
          COALESCE(c0."commodity", c1."commodity", c2."commodity", false) AS is_commodity,
          COALESCE(c0."feature", c1."feature", c2."feature") AS eff_feature
        FROM "ProductCategory" c0
        LEFT JOIN "ProductCategory" c1 ON c1."id" = c0."parentId" AND ${notDeleted("c1")}
        LEFT JOIN "ProductCategory" c2 ON c2."id" = c1."parentId" AND ${notDeleted("c2")}
        WHERE c0."id" = ${outer(t.categoryId)} AND ${notDeleted("c0")}
      ) cat ON true
    ) p_ov
  )`;
};

// An explicitly requested Product is relevant to this order. The household
// evaluator also uses other orders, pricing and acquisition history. Those
// checks and their waiver revisions must stay outside a member repair Run.
export const orderCatalogChecks = () => ({
  ...catalogChecks(product, sql`true`),
  product_nutrition: nutritionCheck(product),
});

const PRODUCT_QUALITY_RULES_VERSION = 11;

/**
 * Every physical SQL column of `"Purchase"` that affects stored Product quality
 * checks (`hasAmazonPurchase`, `hasPurchaseProductLink`, and `loadProductPricing`,
 * which excludes cancelled Purchases). `isActiveWithinYear` reads `Purchase.date`
 * inside `liveChecks`, which always overlays live on snapshot reads.
 */
const PRODUCT_QUALITY_WATCHED_PURCHASE_COLUMNS = [
  "vendorId",
  "deletedAt",
  "lifecycleDisposition",
] as const;

type ProductQualityRecord = Awaited<
  ReturnType<typeof loadProductQualityRecords>
>[number];
// Catalog research is owed only to goods, never to a commodity, a misc: bucket
// or a service.
const catalogued = { commodity: false, miscCollection: false, service: false };
// Active, stocked, recurring or durable goods; `productResearchApplies` is the
// same rule in SQL for snapshot reads.
const researched = [
  { hasInventory: true },
  { stockTracked: true },
  { recurring: true },
  { durable: true },
  { activeWithinYear: true, consumable: false },
] satisfies Condition<ProductQualityRecord>[];

export const productChecks = defineStoredEntityChecks({
  entity: "product",
  table: product,
  rulesVersion: PRODUCT_QUALITY_RULES_VERSION,
  load: loadProductQualityRecords,
  liveChecks,
  liveChecksOverlay,
  watchedColumns: {
    Purchase: PRODUCT_QUALITY_WATCHED_PURCHASE_COLUMNS,
  },
  facts: {
    miscCollection: "misc collection",
    brandId: "brand",
    model: "model number",
    hasExternalId: "has external ID",
    hasLiveCategory: "has category",
    recurring: "bought repeatedly",
    activeWithinYear: "active within a year",
    hasProductImage: "has photo",
    hasAmazonPurchase: "has Amazon purchase",
    hasAmazonId: "has ASIN",
    hasAcquiringExpense: "has purchase line",
    hasPurchaseProductLink: "has confirmed purchase",
    cameInKit: "came in a purchased kit",
    hasUnitMapping: "has package size",
    wholeMapping: "whole unit mapping",
    hasEnergyMapping: "has manual calories",
    hasOpenNeedsYou: "has open question",
  },
  checks: {
    product_orphaned: { pass: { orphaned: false } },
    product_name: { pass: { name: filled } },
    product_brand: {
      when: { ...catalogued, any: researched },
      pass: { brandId: present },
    },
    product_external_id: {
      when: { ...catalogued, any: researched },
      pass: { any: [{ model: filled }, { hasExternalId: true }] },
    },
    product_category: {
      when: { any: researched },
      pass: { hasLiveCategory: true },
    },
    // Zero is known. Unstocked historical Products are never charged a price gap;
    // heterogeneous misc: buckets deliberately carry no valuation expectation.
    product_price: {
      when: {
        service: false,
        miscCollection: false,
        any: [{ hasStock: true }, { hasPrice: true }],
      },
      pass: { hasPrice: true },
    },
    // Installed fixtures count as inventory for image and purchase evidence.
    product_image: {
      when: { ...catalogued, hasInventory: true },
      pass: { hasProductImage: true },
    },
    // Wardrobe cards compose apparel cutouts; with no photo at all there is
    // nothing to cut out, and `product_image` owns that gap.
    product_cutout: {
      when: { apparel: true, hasInventory: true, hasProductImage: true },
      pass: { hasCutout: true },
    },
    product_display_image: { pass: { hasDisplayImage: true } },
    amazon_asin: {
      when: { ...catalogued, hasAmazonPurchase: true },
      pass: { hasAmazonId: true },
    },
    product_unpurchased: {
      when: {
        hasInventory: true,
        acquisitionOrigin: not("gift", "previously_owned"),
      },
      pass: {
        any: [
          { hasAcquiringExpense: true },
          { hasPurchaseProductLink: true },
          { cameInKit: true },
        ],
      },
    },
    product_nutrition: {
      when: { ...catalogued, hasIngredient: true },
      pass: { hasNutrition: true },
    },
    product_package_size: {
      when: { ...catalogued, hasIngredient: true, hasPrice: true },
      pass: { hasUnitMapping: true },
    },
    // `whole` is a count unit shared by every sibling Product of an
    // Ingredient; a package mapped as `whole` prices a recipe's "2 bay
    // leaves" as two jars. Fresh countable produce keeps its `whole`.
    product_whole_unit_mapping: {
      when: { wholeMapping: not("none") },
      pass: { wholeMapping: not("package") },
    },
    // A stored kcal edge bypasses USDA and label nutrition resolution, so one
    // typo (`1 g = 0.0001 kcal`) silently rewrites every recipe's energy.
    product_manual_kcal_mapping: {
      when: { hasUnitMapping: true },
      pass: { hasEnergyMapping: false },
    },
    product_food_ingredient: {
      when: { isFood: true, miscCollection: false, service: false },
      pass: { hasIngredient: true },
    },
    product_needs_you: { pass: { hasOpenNeedsYou: false } },
  },
});

async function loadProductQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  const {
    orphanedProductCondition,
    loadProductPricing,
    getProductUnitMappingsByProductIds,
    cameInPurchasedKitSql,
  } = await loadProductQualityCheckHooks();
  // One source page and one batched pricing read. Domain SQL owners preserve
  // attachment liveness, acquisition policy, orphan retention and kit pricing.
  const rows = await unwrapDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      commodity: isCommodity(product),
      acquisitionOrigin: product.acquisitionOrigin,
      price: product.price,
      service: isService(product),
      miscCollection: isMiscCollection(product),
      orphaned: sql<boolean>`${orphanedProductCondition(product)}`,
      hasInventory: sql<boolean>`${hasInventory(product)}`,
      hasStock: sql<boolean>`${hasStock(product)}`,
      stockTracked: product.stockTracked,
      recurring: isRecurringProduct(sql`${product.id}`),
      durable: isDurableProduct(product),
      consumable: isConsumableProduct(product),
      activeWithinYear: isActiveWithinYear(product),
      brandId: product.brandId,
      model: product.model,
      hasExternalId: sql<boolean>`${hasExternalId(product)}`,
      hasLiveCategory: sql<boolean>`${hasLiveCategory(product)}`,
      hasProductImage: sql<boolean>`${hasDisplayableImage(product)}`,
      hasCutout: sql<boolean>`${hasCutout(product)}`,
      apparel: sql<boolean>`${categoryFeatureInSql(sql`${product.categoryId}`, ["apparel"])}`,
      hasDisplayImage: sql<boolean>`${await entityDisplayImagePresenceSql("product", sql`${product.id}`)}`,
      hasAmazonPurchase: sql<boolean>`${hasAmazonPurchase(product)}`,
      hasAmazonId: sql<boolean>`${hasAmazonId(product)}`,
      hasAcquiringExpense: sql<boolean>`${hasAcquiringExpense(product)}`,
      hasPurchaseProductLink: sql<boolean>`${hasPurchaseProductLink(product)}`,
      cameInKit: sql<boolean>`${cameInPurchasedKitSql(outer(product.id))}`,
      hasIngredient: sql<boolean>`${hasLiveIngredient(product)}`,
      isFood: sql<boolean>`coalesce(${categoryFeatureInSql(sql`${product.categoryId}`, ["food"])}, false)`,
      hasOpenNeedsYou: hasOpenNeedsYouQuestionSql(
        "product",
        sql`${product.id}`,
      ),
      hasNutrition: sql<boolean>`${hasNutrition(product)}`,
      hasUnitMapping: sql<boolean>`${hasUnitMapping(product)}`,
      hasLabelNutrition: sql<boolean>`${product.labelNutrition} IS NOT NULL`,
      categoryPath: categoryPath(product),
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        sql`${product.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
  const [pricing, mappingsById] = await Promise.all([
    loadProductPricing(db, rows),
    getProductUnitMappingsByProductIds(
      db,
      rows.filter((row) => row.hasUnitMapping).map((row) => row.id),
    ),
  ]);
  return rows.map(({ hasLabelNutrition, categoryPath: path, ...row }) => {
    const mappings = mappingsById[row.id] ?? [];
    return {
      ...row,
      hasPrice: pricing.get(row.id)?.effectivePrice != null,
      wholeMapping: wholeMappingVerdict({
        mappings,
        categoryPath: path,
        branded: row.brandId !== null,
        hasLabelNutrition,
      }),
      hasEnergyMapping: mappings.some(isEnergyMapping),
    };
  });
}
