import { openFixtureDb } from "./core";

/** Synthetic provider output for a verified, servable label; review/save remain real. */
export async function seedDetectedLabelNutrition(productName: string) {
  const [
    db,
    { parseEntityId },
    { and, eq },
    { entityAttachment, image, product },
    { getDb },
    { saveImageDescriptionAnalysis },
    { normalizeImageDescriptionResult },
    { imageDescriptionInputFingerprint, preferredImageDescriptionPolicy },
  ] = await Promise.all([
    openFixtureDb(),
    import("@cubby/schemas/identifiers"),
    import("drizzle-orm"),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
    import("~/domains/image-processing/server/repo/image-processing"),
    import("~/domains/image/server/service/image-description.service"),
    import("~/domains/image-processing/server/repo/processor-policy"),
  ]);
  const [source] = await getDb(db)
    .select({
      id: image.id,
      shortcode: image.shortcode,
      hash: image.sha256,
      contentType: image.contentType,
    })
    .from(product)
    .innerJoin(
      entityAttachment,
      and(
        eq(entityAttachment.entityId, product.id),
        eq(entityAttachment.purpose, "label"),
      ),
    )
    .innerJoin(image, eq(image.id, entityAttachment.imageId))
    .where(eq(product.name, productName));
  if (!source?.hash)
    throw new Error("Uploaded synthetic label needs its verified hash");
  const policy = preferredImageDescriptionPolicy;
  await saveImageDescriptionAnalysis(db, {
    imageId: parseEntityId("image", source.id),
    provider: policy.provider,
    model: policy.model,
    promptRevision: policy.promptRevision,
    resultSchemaRevision: policy.resultSchemaRevision,
    inputFingerprint: imageDescriptionInputFingerprint({
      sourceContentHash: source.hash,
      contentType: source.contentType,
      provider: policy.provider,
      model: policy.model,
    }),
    result: normalizeImageDescriptionResult(
      {
        description: "A synthetic package Nutrition Facts panel",
        cutoutEligibility: "ineligible",
        claims: [
          {
            text: "Not a significant source of total fat.",
            evidenceKind: "ocr",
          },
        ],
        nutritionFacts: {
          servingGrams: 40,
          nutrients: { kcal: 120, protein: 4, sodium: 0 },
          inferredZeroNutrients: ["fat"],
          inferenceEvidence: "Not a significant source of total fat.",
        },
      },
      source.shortcode,
    ),
  });
  return source.shortcode;
}

export async function readStoredLabelNutrition(productName: string) {
  const [db, { eq }, { product }, { getDb }] = await Promise.all([
    openFixtureDb(),
    import("drizzle-orm"),
    import("~/server/db/schema"),
    import("~/server/db/helpers/core"),
  ]);
  const [row] = await getDb(db)
    .select({ value: product.labelNutrition })
    .from(product)
    .where(eq(product.name, productName));
  return row?.value;
}
