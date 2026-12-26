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
import {
  providerFor,
  type SupportedChatModel,
} from "@cubby/schemas/values/ai/models";

import {
  findCachedImageDescriptionAnalysis,
  getUploadedImageProcessingSource,
} from "~/domains/image-processing/server/repo/image-processing";
import {
  IMAGE_ANALYSIS_NORMALIZATION_REVISION,
  imageDescriptionInputFingerprint,
} from "~/domains/image-processing/server/repo/processor-policy";
import {
  DESCRIPTION_RENDITION_EDGE,
  MAX_DESCRIPTION_RENDITION_BYTES,
} from "~/domains/image-processing/server/service/cloud-limits";
import { fetchAnalysisRendition } from "~/domains/image/server/repo/analysis-rendition";
import { readImageIdentification } from "~/domains/image/server/repo/image-identification";
import { inspectImageFile } from "~/domains/image/server/repo/image-integrity";
import { transformedImageUrl } from "~/lib/image-url";
import { runDecisionChoice } from "~/server/ai/decision-model";
import type { InferenceFunding } from "~/server/ai/gateway-request";
import { mediaBase64, withResolvedImage } from "~/server/ai/model-media";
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
import { readResponseWithLimit } from "~/server/external-fetch";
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
 * Read, verify and store one attempt's JPEG. A suspended async frame retains
 * its locals, so the raw bytes stay in this one: only their base64 survives
 * into the caller's model calls.
 */
async function storeDescriptionInput(input: {
  key: string;
  sourceUrl: string;
  sourceKey: string;
  rendition?: { key: string; sha256: string } | null;
}) {
  const bytes = input.rendition
    ? await readResponseWithLimit(
        await getS3Object(input.rendition.key),
        MAX_DESCRIPTION_RENDITION_BYTES,
      )
    : await fetchAnalysisRendition({
        sourceUrl: input.sourceUrl,
        renditionUrl: imageAnalysisRenditionUrl(input.sourceUrl),
        sourceKey: input.sourceKey,
        maxEdge: DESCRIPTION_RENDITION_EDGE,
        maxBytes: MAX_DESCRIPTION_RENDITION_BYTES,
      });
  const inspected = await inspectImageFile(bytes, "image/jpeg");
  if (
    inspected.detectedContentType !== "image/jpeg" ||
    (input.rendition && inspected.sha256 !== input.rendition.sha256)
  )
    throw new Error("Analysis rendition must match the verified JPEG");
  await uploadToS3({ key: input.key, body: bytes, contentType: "image/jpeg" });
  return { inspected, base64: mediaBase64(bytes) };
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
  const key = imageAnalysisKey("input", input.attemptId);
  if (!(await reserveImageAnalysisInput(db, input.attemptId, key)))
    throw new Error("Image analysis attempt is no longer current");
  const { inspected, base64 } = await storeDescriptionInput({
    key,
    sourceUrl,
    sourceKey: source.key,
    rendition: input.rendition,
  });
  if (!(await retainImageAnalysisInput(db, input.attemptId, key)))
    throw new Error("Image was removed during analysis input upload");
  const analysisUrl = getR2PublicUrl(key);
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
    withResolvedImage(IMAGE_DESCRIPTION_FEATURE.request(analysisUrl), {
      content: { type: "image", data: base64, mimeType: "image/jpeg" },
      sha256: inspected.sha256,
    }),
    {
      db,
      runId: input.runId,
      operation: "imageDescription",
      ownAsk: true,
      funding: input.funding ?? "openai_credit",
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
    base64,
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
