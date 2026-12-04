import {
  entityQualityCheckState,
  type EntityQualityCheckState,
} from "@cubby/schemas/data-quality-shape";
import { externalIdKind } from "@cubby/schemas/external-id";
import { type InventoryPlacement } from "@cubby/shared";
import { and, sql } from "drizzle-orm";

import { hasText } from "~/lib/text-whitespace";
import type { Database, DrizzleTransaction } from "~/server/db";
import { expenseAcquisitionSql } from "~/server/db/computed/expense-aggregate-sql";
import { hasTextSql } from "~/server/db/computed/text-whitespace";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted, actualExpenseSql } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { outer } from "~/server/db/helpers/related";
import { imageDerivative } from "~/server/db/retained-tables";
import { product } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { readyCutoutWhere } from "~/server/domains/image-processing/repo/image-representations";
import { compatibleSubjectLiftOutputs } from "~/server/domains/image-processing/repo/processor-policy";
import { productHasDisplayableImageSql } from "~/server/domains/image/repo/image-displayability";
import { categoryFeatureSql } from "~/server/domains/product-category/repo/category-feature";
import { orphanedProductCondition } from "~/server/domains/product/repo/orphan-condition";
import { loadProductPricing } from "~/server/domains/product/repo/pricing";
import { serviceCategorySql } from "~/server/domains/product/repo/service-category";
import { entityDisplayImagePresenceSql } from "~/server/entity-kernel/repo/entity-display-image";
import { qualityCheck } from "~/server/generic/data-quality/repo/builders";
import { defineStoredEntityChecks } from "~/server/generic/data-quality/repo/stored-registry";

const asinKind = sqlEnumConstant(externalIdKind, externalIdKind.enum.asin);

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

const hasAmazonPurchase = (t: Product) => sql`EXISTS (
  SELECT 1
  FROM "Expense" dq_ae
  JOIN "Purchase" dq_ap ON dq_ap."id" = dq_ae."purchaseId" AND ${notDeleted("dq_ap")}
  JOIN "Vendor" dq_av ON dq_av."id" = dq_ap."vendorId" AND ${notDeleted("dq_av")}
  WHERE dq_ae."productId" = ${outer(t.id)}
    AND ${notDeleted("dq_ae")}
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

const isMiscCollection = (t: Product) =>
  sql<boolean>`lower(${t.name}) LIKE 'misc:%'`;
const isService = (t: Product) => serviceCategorySql(outer(t.categoryId));
const catalogResearchDoesNotApply = (t: Product) =>
  sql`${t.commodity} OR ${isMiscCollection(t)} OR ${isService(t)}`;

const liveChecks = (t: Product) => ({
  product_brand: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN ${catalogResearchDoesNotApply(t)} THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${t.brandId} IS NOT NULL THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  product_external_id: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN ${catalogResearchDoesNotApply(t)} THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${hasTextSql(sql`${t.model}`)} OR ${hasExternalId(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  product_category: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN ${hasLiveCategory(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
  product_image: sql<
    Exclude<EntityQualityCheckState, "waived">
  >`CASE WHEN NOT ${hasInventory(t)} OR ${catalogResearchDoesNotApply(t)} THEN ${entityQualityCheckState.enum.not_applicable}::text
    WHEN ${hasDisplayableImage(t)} THEN ${entityQualityCheckState.enum.pass}::text ELSE ${entityQualityCheckState.enum.gap}::text END`,
});

const PRODUCT_QUALITY_RULES_VERSION = 3;

type ProductQualityRecord = Awaited<
  ReturnType<typeof loadProductQualityRecords>
>[number];
const observed = qualityCheck.observed<ProductQualityRecord>;
const when = qualityCheck.when<ProductQualityRecord>;
export const productChecks = defineStoredEntityChecks({
  entity: "product",
  table: product,
  rulesVersion: PRODUCT_QUALITY_RULES_VERSION,
  load: loadProductQualityRecords,
  liveChecks,
  checks: {
    product_orphaned: observed((r) => !r.orphaned),
    product_name: observed((r) => hasText(r.name)),
    product_brand: (r) => r.product_brand,
    product_external_id: (r) => r.product_external_id,
    product_category: (r) => r.product_category,
    // Zero is known. Unstocked historical Products are never charged a price gap;
    // heterogeneous misc: buckets deliberately carry no valuation expectation.
    product_price: when(
      (r) => !r.service && !r.miscCollection && (r.hasStock || r.hasPrice),
      observed((r) => r.hasPrice),
    ),
    // Installed fixtures count as inventory for image and purchase evidence.
    product_image: (r) => r.product_image,
    // Wardrobe cards compose apparel cutouts; with no photo at all there is
    // nothing to cut out, and `product_image` owns that gap.
    product_cutout: when(
      (r) => r.apparel && r.hasInventory && r.hasProductImage,
      observed((r) => r.hasCutout),
    ),
    product_display_image: observed((r) => r.hasDisplayImage),
    amazon_asin: when(
      (r) =>
        !r.commodity && !r.service && !r.miscCollection && r.hasAmazonPurchase,
      observed((r) => r.hasAmazonId),
    ),
    product_unpurchased: when(
      (r) =>
        r.hasInventory &&
        !["gift", "previously_owned"].includes(r.acquisitionOrigin),
      observed((r) => r.hasAcquiringExpense || r.hasPurchaseProductLink),
    ),
  },
});

async function loadProductQualityRecords(
  db: Database | DrizzleTransaction,
  ids: readonly string[],
) {
  if (!ids.length) return [];
  // One source page and one batched pricing read. Domain SQL owners preserve
  // attachment liveness, acquisition policy, orphan retention and kit pricing.
  const rows = await unwrapDb(db)
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      commodity: product.commodity,
      acquisitionOrigin: product.acquisitionOrigin,
      price: product.price,
      service: isService(product),
      miscCollection: isMiscCollection(product),
      orphaned: sql<boolean>`${orphanedProductCondition(product)}`,
      hasInventory: sql<boolean>`${hasInventory(product)}`,
      hasStock: sql<boolean>`${hasStock(product)}`,
      ...liveChecks(product),
      hasProductImage: sql<boolean>`${hasDisplayableImage(product)}`,
      hasCutout: sql<boolean>`${hasCutout(product)}`,
      apparel: sql<boolean>`${categoryFeatureSql(sql`${product.categoryId}`, "apparel")}`,
      hasDisplayImage: sql<boolean>`${entityDisplayImagePresenceSql("product", sql`${product.id}`)}`,
      hasAmazonPurchase: sql<boolean>`${hasAmazonPurchase(product)}`,
      hasAmazonId: sql<boolean>`${hasAmazonId(product)}`,
      hasAcquiringExpense: sql<boolean>`${hasAcquiringExpense(product)}`,
      hasPurchaseProductLink: sql<boolean>`${hasPurchaseProductLink(product)}`,
    })
    .from(product)
    .where(
      and(
        notDeleted(product),
        sql`${product.id} = ANY(${uuidArrayParam(ids)})`,
      ),
    );
  const pricing = await loadProductPricing(db, rows);
  return rows.map((row) => ({
    ...row,
    hasPrice: pricing.get(row.id)?.effectivePrice != null,
  }));
}
