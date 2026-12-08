import {
  parseShortcodeFor,
  type ImageId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION,
  IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
  imageDescriptionClaim,
  type ImageDescriptionResult,
  imageDescriptionResult,
} from "@cubby/schemas/image-processing";
import type { InferenceFunding } from "@cubby/shared/ai/gateway-request";
import { providerFor, type SupportedChatModel } from "@cubby/shared/ai/models";
import { encodeBase64 } from "@cubby/shared/base64";
import { readResponseWithLimit } from "@cubby/shared/external-fetch";

import { transformedImageUrl } from "~/lib/image-url";
import { runDecisionChoice } from "~/server/ai/decision-model";
import type { DecisionImage } from "~/server/ai/policy/decision-choice";
import {
  IMAGE_DESCRIPTION_FEATURE,
  IMAGE_IDENTIFICATION_FEATURE,
} from "~/server/ai/policy/features";
import { imageIdentificationNutritionFactsPrompt } from "~/server/ai/policy/prompts/image-identification";
import { runStructuredFeature } from "~/server/ai/run-feature";
import { getR2PublicUrl } from "~/server/clients/r2-public-url";
import { getS3Object, imageAnalysisKey, uploadToS3 } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import {
  findCachedImageDescriptionAnalysis,
  getUploadedImageProcessingSource,
} from "~/server/domains/image-processing/repo/image-processing";
import {
  IMAGE_ANALYSIS_NORMALIZATION_REVISION,
  imageDescriptionInputFingerprint,
} from "~/server/domains/image-processing/repo/processor-policy";
import {
  DESCRIPTION_RENDITION_EDGE,
  MAX_DESCRIPTION_RENDITION_BYTES,
} from "~/server/domains/image-processing/service/cloud-limits";
import { fetchAnalysisRendition } from "~/server/domains/image/repo/analysis-rendition";
import { readImageIdentification } from "~/server/domains/image/repo/image-identification";
import { inspectImageFile } from "~/server/domains/image/repo/image-integrity";
import {
  recordImageDescriptionInput,
  reserveImageAnalysisInput,
  retainImageAnalysisInput,
} from "~/server/generic/activity/repo/activity-input";

import {
  extractNutritionFactsWithClairic,
  parseInferredZeroNutrientsFromFootnote,
} from "./nutrition-facts-clairic";

/**
 * The edge rendition normalizes EXIF/HEIF orientation and requests a provider-
 * compatible JPEG without mutating or replacing the original attachment.
 */
function imageAnalysisRenditionUrl(originalUrl: string): string {
  // An unbounded rendered width snaps to the largest rung.
  return transformedImageUrl(originalUrl, Number.POSITIVE_INFINITY, {
    format: "jpeg",
    anyOrigin: true,
  });
}

/**
 * Preferred cloud analysis through the mandatory AI Gateway. A matching
 * immutable AiAnalysis result is returned before any model request is placed.
 */
export async function describeOriginalImage(
  db: Database,
  input: {
    imageId: ImageId;
    attemptId: string;
    runId?: RunId;
    funding?: InferenceFunding;
    rendition?: { key: string; sha256: string } | null;
    /** Called as soon as a provider call returns a result (even before later calls or adoption). */
    onProviderResult?: () => void;
  },
): Promise<{
  result: ImageDescriptionResult;
  cached: boolean;
  fingerprint: string;
  /** The model that produced the description; the declared one on a stored-analysis hit. */
  model: SupportedChatModel;
}> {
  const source = await getUploadedImageProcessingSource(db, input.imageId);
  if (!source) {
    throw new Error("Image must be uploaded and integrity-verified first");
  }
  const provider = providerFor(IMAGE_DESCRIPTION_FEATURE.model);
  let fingerprint = imageDescriptionInputFingerprint({
    sourceContentHash: source.sha256,
    contentType: source.contentType,
    provider,
    model: IMAGE_DESCRIPTION_FEATURE.model,
  });
  await recordImageDescriptionInput(db, {
    attemptId: input.attemptId,
    sourceHash: source.sha256,
    sourceKey: source.key,
    fingerprint,
    provider,
    model: IMAGE_DESCRIPTION_FEATURE.model,
    promptRevision: IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION,
    schemaRevision: IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
    normalizationRevision: IMAGE_ANALYSIS_NORMALIZATION_REVISION,
    request: IMAGE_DESCRIPTION_FEATURE.request(
      imageAnalysisRenditionUrl(getR2PublicUrl(source.key)),
    ),
    cached: false,
  });
  const sourceUrl = getR2PublicUrl(source.key);
  let analysisUrl = imageAnalysisRenditionUrl(sourceUrl);
  const key = imageAnalysisKey("input", input.attemptId);
  if (!(await reserveImageAnalysisInput(db, input.attemptId, key)))
    throw new Error("Image analysis attempt is no longer current");
  const bytes = input.rendition
    ? await readResponseWithLimit(
        await getS3Object(input.rendition.key),
        MAX_DESCRIPTION_RENDITION_BYTES,
      )
    : await fetchAnalysisRendition({
        sourceUrl,
        renditionUrl: analysisUrl,
        sourceKey: source.key,
        maxEdge: DESCRIPTION_RENDITION_EDGE,
        maxBytes: MAX_DESCRIPTION_RENDITION_BYTES,
      });
  const inspected = await inspectImageFile(bytes, "image/jpeg");
  if (
    inspected.detectedContentType !== "image/jpeg" ||
    (input.rendition && inspected.sha256 !== input.rendition.sha256)
  )
    throw new Error("Analysis rendition must match the verified JPEG");
  await uploadToS3({
    key,
    body: Buffer.from(bytes),
    contentType: "image/jpeg",
  });
  if (!(await retainImageAnalysisInput(db, input.attemptId, key)))
    throw new Error("Image was removed during analysis input upload");
  analysisUrl = getR2PublicUrl(key);
  fingerprint = imageDescriptionInputFingerprint({
    sourceContentHash: source.sha256,
    contentType: source.contentType,
    provider,
    model: IMAGE_DESCRIPTION_FEATURE.model,
    renditionHash: inspected.sha256,
  });
  const exactCached = await findCachedImageDescriptionAnalysis(db, {
    imageId: source.id,
    provider,
    model: IMAGE_DESCRIPTION_FEATURE.model,
    promptVersion: String(IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION),
    resultSchemaRevision: IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
    inputFingerprint: fingerprint,
  });
  await recordImageDescriptionInput(db, {
    attemptId: input.attemptId,
    sourceHash: source.sha256,
    sourceKey: source.key,
    fingerprint,
    provider,
    model: IMAGE_DESCRIPTION_FEATURE.model,
    promptRevision: IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION,
    schemaRevision: IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
    normalizationRevision: IMAGE_ANALYSIS_NORMALIZATION_REVISION,
    request: IMAGE_DESCRIPTION_FEATURE.request(analysisUrl),
    cached: Boolean(exactCached),
    renditionKey: key,
    renditionHash: inspected.sha256,
  });
  if (exactCached)
    return {
      result: imageDescriptionResult.parse(exactCached),
      cached: true,
      fingerprint,
      model: IMAGE_DESCRIPTION_FEATURE.model,
    };
  let model: SupportedChatModel = IMAGE_DESCRIPTION_FEATURE.model;
  const raw = await runStructuredFeature(
    IMAGE_DESCRIPTION_FEATURE,
    IMAGE_DESCRIPTION_FEATURE.request(analysisUrl),
    {
      db,
      runId: input.runId,
      operation: "imageDescription",
      ownAsk: true,
      funding: input.funding ?? "openai_credit",
      subscriptionRequired: input.funding !== "paid",
      job: { kind: "image_processing_attempt", id: input.attemptId },
      cacheStatus: "miss",
      entity: { entityKind: "image", entityId: source.id },
      onAnswered: (answered) => {
        model = answered;
      },
    },
  );
  input.onProviderResult?.();
  const embeddedImage: DecisionImage = {
    content_type: "image/jpeg",
    base64: encodeBase64(bytes),
    ...(inspected.width !== null && inspected.height !== null
      ? { width: inspected.width, height: inspected.height }
      : {}),
  };
  const retainedIdentification = await readImageIdentification(db, source.id);
  const hasLegibleNutritionFactsPanel =
    retainedIdentification !== null
      ? retainedIdentification.result.hasLegibleNutritionFactsPanel
      : (
          await runDecisionChoice({
            ...imageIdentificationNutritionFactsPrompt(embeddedImage),
            feature: IMAGE_IDENTIFICATION_FEATURE,
            usage: {
              db,
              runId: input.runId,
              ownAsk: true,
              operation: "imageDescription.nutritionFactsCheck",
              job: { kind: "image_processing_attempt", id: input.attemptId },
              entity: { entityKind: "image", entityId: source.id },
            },
          })
        ).selectedIndex === 0;
  const extractedNutritionFacts = hasLegibleNutritionFactsPanel
    ? (
        await extractNutritionFactsWithClairic({
          image: embeddedImage,
          usage: {
            db,
            runId: input.runId,
            ownAsk: true,
            operation: "imageDescription.nutritionFacts",
            job: { kind: "image_processing_attempt", id: input.attemptId },
            entity: { entityKind: "image", entityId: source.id },
          },
        })
      ).nutritionFacts
    : null;
  const result = normalizeImageDescriptionResult(raw, source.shortcode, {
    nutritionFacts: extractedNutritionFacts,
  });
  return { result, cached: false, fingerprint, model };
}

const imageDescriptionNormalizationSchema = imageDescriptionResult.extend({
  claims: imageDescriptionClaim.omit({ imageId: true }).array().max(40),
});

/** Proposed zeros require a quoted, explicitly named label footnote before human review. */
export function normalizeImageDescriptionResult(
  raw: unknown,
  sourceShortcode: string,
  options?: {
    nutritionFacts?: ImageDescriptionResult["nutritionFacts"];
  },
): ImageDescriptionResult {
  const parsed = imageDescriptionNormalizationSchema.parse(raw);
  const rawNutritionFacts =
    options?.nutritionFacts !== undefined
      ? options.nutritionFacts
      : (parsed.nutritionFacts ?? null);
  const clairicEvidence =
    options?.nutritionFacts?.inferenceEvidence?.trim() || null;
  let claims = parsed.claims;
  if (
    clairicEvidence &&
    clairicEvidence.length <= 1_000 &&
    !claims.some(
      (claim) =>
        claim.evidenceKind !== "visual" && claim.text.includes(clairicEvidence),
    )
  ) {
    const footnoteClaim = {
      text: clairicEvidence,
      evidenceKind: "label" as const,
    };
    claims =
      claims.length >= 40
        ? [...claims.slice(0, 39), footnoteClaim]
        : [...claims, footnoteClaim];
  }
  const evidence = rawNutritionFacts?.inferenceEvidence ?? null;
  const quoted =
    evidence &&
    claims.some(
      (claim) =>
        claim.evidenceKind !== "visual" && claim.text.includes(evidence),
    );
  const inferredZeroNutrients = quoted
    ? parseInferredZeroNutrientsFromFootnote(
        evidence,
        rawNutritionFacts?.inferredZeroNutrients ?? [],
      )
    : [];
  return imageDescriptionResult.parse({
    ...parsed,
    claims: claims.map((claim) => ({
      ...claim,
      imageId: parseShortcodeFor("image", sourceShortcode),
    })),
    nutritionFacts: rawNutritionFacts
      ? {
          ...rawNutritionFacts,
          inferredZeroNutrients,
          inferenceEvidence: inferredZeroNutrients.length ? evidence : null,
        }
      : null,
  });
}
