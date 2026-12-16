import { labelNutritionSource } from "@cubby/schemas/entity-report";
import type { ProductId } from "@cubby/schemas/identifiers";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import { and, eq, inArray } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, image } from "~/server/db/schema";
import { getPreferredImageDescriptions } from "~/server/domains/image-processing/repo/image-processing";

// Only reuse an existing analysis. Never order a new image analysis during maintenance.
export async function labelEvidence(db: Database, ids: ProductId[]) {
  const byProduct = new Map<string, ProductLabelNutrition>();
  if (!ids.length) return byProduct;
  const rows = await getDb(db)
    .select({
      owner: entityAttachment.entityId,
      id: image.id,
      code: image.shortcode,
    })
    .from(entityAttachment)
    .innerJoin(image, eq(entityAttachment.imageId, image.id))
    .where(
      and(
        inArray(entityAttachment.entityId, ids),
        eq(entityAttachment.purpose, "label"),
        notDeleted(entityAttachment),
        notDeleted(image),
      ),
    );
  const preferred = await getPreferredImageDescriptions(
    db,
    rows.map((r) => r.id),
  );
  const ambiguous = new Set<string>();
  for (const row of rows) {
    const analysis = preferred.get(row.id);
    const facts = analysis?.result.nutritionFacts;
    if (!analysis || !facts || !Object.keys(facts.nutrients).length) continue;
    if (byProduct.has(row.owner)) ambiguous.add(row.owner);
    byProduct.set(row.owner, {
      servingGrams: facts.servingGrams,
      nutrients: facts.nutrients,
      source: labelNutritionSource(row.code, String(analysis.createdAt)),
    });
  }
  for (const id of ambiguous) byProduct.delete(id);
  return byProduct;
}
