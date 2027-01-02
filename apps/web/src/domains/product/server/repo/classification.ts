import type {
  IngredientId,
  ProductCategoryId,
  ProductId,
} from "@cubby/schemas/identifiers";
import { impliedProductFeature } from "@cubby/schemas/product";
import {
  isPlantingSourceFeature,
  isProjectResourceFeature,
  projectResourceFeatureLabels,
} from "@cubby/schemas/product-category-relations";
import { and, eq } from "drizzle-orm";

import {
  getCategoryFeature,
  resolveProductCategory,
} from "~/domains/product-category/server/repo/category-feature-read";
import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  entityExternalId,
  entityLink,
  planting,
  product,
} from "~/server/db/schema";
import { createAppError } from "~/server/errors/app-error";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";

import { externalIdsContainIsbn } from "./update-helpers";

/**
 * Resolve one requested category against Product evidence and live dependent
 * edges. Import and direct-update paths share this rather than letting a raw
 * scalar write bypass food, ISBN, or project-resource admission.
 */
export async function assertProductCategoryChange(
  db: Database | DrizzleTransaction,
  productId: ProductId,
  requestedCategoryId: ProductCategoryId | null,
  overrideEvidence?: {
    fdc_id?: number | null;
    ingredientId?: IngredientId | null;
  },
): Promise<ProductCategoryId | null> {
  const tx = unwrapDb(db);
  const [current] = await tx
    .select({ fdc_id: product.fdc_id, ingredientId: product.ingredientId })
    .from(product)
    .where(and(eq(product.id, productId), notDeleted(product)))
    .limit(1);
  if (!current) throw createAppError("PRODUCT_NOT_FOUND", "Product not found");
  const effectiveFdcId =
    overrideEvidence && "fdc_id" in overrideEvidence
      ? (overrideEvidence.fdc_id ?? null)
      : current.fdc_id;
  const effectiveIngredientId =
    overrideEvidence && "ingredientId" in overrideEvidence
      ? (overrideEvidence.ingredientId ?? null)
      : current.ingredientId;
  const externalIds = await tx
    .select()
    .from(entityExternalId)
    .where(
      and(
        eq(entityExternalId.entityId, productId),
        notDeleted(entityExternalId),
      ),
    );
  const requiredFeature = impliedProductFeature({
    fdc_id: effectiveFdcId,
    ingredientId: effectiveIngredientId,
    hasIsbn: externalIdsContainIsbn(externalIds),
  });
  const categoryId = await resolveProductCategory(
    db,
    requestedCategoryId,
    requiredFeature,
  );
  // Resolution returns a live binding for the required feature, or no category.
  const feature = categoryId
    ? (requiredFeature ?? (await getCategoryFeature(db, categoryId)))
    : null;
  const [projectUsage] = await tx
    .select({ id: entityLink.id })
    .from(entityLink)
    .where(and(eq(entityLink.toEntityId, productId), liveLinks("projectTool")))
    .limit(1);
  if (projectUsage && !isProjectResourceFeature(feature)) {
    throw createAppError(
      "PRODUCT_CATEGORY_INELIGIBLE",
      `A Product used as a project resource must be in a category that allows project resources (${projectResourceFeatureLabels}).`,
    );
  }
  const [gardenSource] = await tx
    .select({ id: planting.id })
    .from(planting)
    .where(and(eq(planting.sourceProductId, productId), notDeleted(planting)))
    .limit(1);
  if (gardenSource && !isPlantingSourceFeature(feature)) {
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      "A planting source Product must be a garden product, not a food Product. Choose a garden Product or change the Product category before using it as a planting source.",
    );
  }
  return categoryId;
}
