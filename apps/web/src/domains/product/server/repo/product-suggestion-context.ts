import { basisValueOf } from "@cubby/schemas/field-suggestion";
import type { ProductId } from "@cubby/schemas/identifiers";
import { and, eq, sql } from "drizzle-orm";

import { listProductCategoryTreeOptions } from "~/domains/product-category/server/repo/product-category";
import type { Database } from "~/server/db";
import { productClassificationEvidenceSql } from "~/server/db/computed/product-classification-evidence";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { product, vendor } from "~/server/db/schema";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

type ProductCategorySuggestionOption = Awaited<
  ReturnType<typeof listProductCategoryTreeOptions>
>[number];

const TAXONOMY_BASIS_PREFIX = /^Taxonomy basis: [0-9a-f]+\r?\n?/iu;

/**
 * Strip the synthetic taxonomy-hash prefix from `classificationEvidence` so
 * model prompts and lexical candidate ranking see only retained image evidence.
 */
export function productImageClassificationEvidence(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const trimmed = raw.replace(TAXONOMY_BASIS_PREFIX, "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Selectable taxonomy facts that affect `product.categoryId` prompts, choices
 * and candidate ranking. Non-taxonomy metadata (`emoji`, `feature`, stock and
 * spending-mapping fields) is excluded so unrelated edits never invalidate
 * product category predictions.
 */
function productCategoryTaxonomySnapshot(
  options: readonly ProductCategorySuggestionOption[],
) {
  return options
    .filter((option) => !option.groupOnly)
    .map((option) => ({
      id: option.id,
      name: option.name,
      path: option.path.map((node) => node.name),
      aliases: option.aliases,
      description: option.description,
    }));
}

/** Load independent product facts, image evidence and live taxonomy once. */
export async function loadProductSuggestionContextById(
  db: Database,
  id: ProductId,
) {
  const database = unwrapDb(db);
  const [row] = await database
    .select({
      id: product.id,
      shortcode: product.shortcode,
      name: product.name,
      brandShortcode: vendor.shortcode,
      brandName: vendor.name,
      model: product.model,
      notes: product.notes,
      classificationEvidence: productClassificationEvidenceSql(
        sql`${product.id}`,
      ),
    })
    .from(product)
    .leftJoin(vendor, and(eq(vendor.id, product.brandId), notDeleted(vendor)))
    .where(and(eq(product.id, id), notDeleted(product)))
    .limit(1);
  if (!row) throw new Error(`Product ${id} was not found`);
  const productCategories = await listProductCategoryTreeOptions(db);
  const basis = {
    name: basisValueOf(row.name),
    brandId: basisValueOf(row.brandShortcode),
    model: basisValueOf(row.model),
    notes: basisValueOf(row.notes),
    classificationEvidence: productImageClassificationEvidence(
      row.classificationEvidence,
    ),
  };
  return {
    kind: "product" as const,
    recordId: row.id,
    publicId: row.shortcode,
    basis,
    brandName: basisValueOf(row.brandName),
    productCategories,
    taxonomy: productCategoryTaxonomySnapshot(productCategories),
  };
}

export async function loadProductSuggestionContext(db: Database, code: string) {
  const id = await resolveOrThrow(db, "product", code);
  return loadProductSuggestionContextById(db, id);
}
