import { labelNutritionSource } from "@cubby/schemas/entity-report";
import type { ProductId } from "@cubby/schemas/identifiers";
import type { ProductLabelNutrition } from "@cubby/schemas/nutrition";
import { and, eq, inArray } from "drizzle-orm";

import { getPreferredImageDescriptions } from "~/domains/image-processing/server/repo/image-processing";
import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { entityAttachment, image } from "~/server/db/schema";

// Never combine partial panels. A printed zero differs from an unknown value.
export function sameLabelFacts(
  a: ProductLabelNutrition,
  b: ProductLabelNutrition,
) {
  const key = (facts: ProductLabelNutrition) =>
    JSON.stringify([
      facts.servingGrams,
      Object.entries(facts.nutrients).sort(([x], [y]) => x.localeCompare(y)),
      facts.formulation,
      facts.inferredZeroNutrients,
      facts.inferenceEvidence,
    ]);
  return key(a) === key(b);
}
export function agreedPackageLabels(
  rows: readonly { owner: string; label: ProductLabelNutrition }[],
) {
  const labels = new Map<string, ProductLabelNutrition>();
  const conflicts = new Set<string>();
  for (const { owner, label } of rows) {
    const prior = labels.get(owner);
    if (prior && !sameLabelFacts(prior, label)) conflicts.add(owner);
    // Stable citation even when attachment order changes.
    if (!prior || (label.source ?? "") < (prior.source ?? ""))
      labels.set(owner, label);
  }
  for (const owner of conflicts) labels.delete(owner);
  // The review writer admits measured fields only.
  for (const [owner, { servingGrams, nutrients, source }] of labels)
    labels.set(owner, { servingGrams, nutrients, source });
  return labels;
}
// Only reuse an existing analysis. Never order a new image analysis during maintenance.
export async function labelEvidence(db: Database, ids: ProductId[]) {
  if (!ids.length) return agreedPackageLabels([]);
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
  return agreedPackageLabels(
    rows.flatMap((row) => {
      const analysis = preferred.get(row.id);
      const facts = analysis?.result.nutritionFacts;
      if (!analysis || !facts || !Object.keys(facts.nutrients).length)
        return [];
      return [
        {
          owner: row.owner,
          label: {
            ...facts,
            source: labelNutritionSource(row.code, String(analysis.createdAt)),
          },
        },
      ];
    }),
  );
}
