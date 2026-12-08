import type { Entity } from "@cubby/schemas/entity";
import {
  IMAGE_IDENTIFICATION_MODEL,
  IMAGE_IDENTIFICATION_PROMPT_REVISION,
  IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
} from "@cubby/schemas/image-identification";
import {
  type ImageProcessingJobKind,
  IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION,
  IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
  IMAGE_DESCRIPTION_PROMPT_REVISION,
  IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
} from "@cubby/schemas/image-processing";
import { providerFor } from "@cubby/shared/ai/models";
import { parseJsonAs } from "@cubby/shared/parse-json-as";
import { z } from "zod";

import { IMAGE_DESCRIPTION_IDENTITY } from "~/server/ai/policy/feature-identity";

/** Changing this requires a fresh cloud-description job and analysis cache key. */
export const IMAGE_ANALYSIS_NORMALIZATION_REVISION = 1;

/** Keep the stored key order stable: retained analyses match this exact string. */
export function imageDescriptionInputFingerprint(input: {
  sourceContentHash: string;
  contentType: string;
  model: string;
  provider: string;
  renditionHash?: string;
  promptRevision?: number;
  resultSchemaRevision?: number;
}): string {
  return JSON.stringify({
    renditionHash: input.renditionHash,
    feature: IMAGE_DESCRIPTION_IDENTITY.feature,
    sourceContentHash: input.sourceContentHash,
    contentType: input.contentType,
    provider: input.provider,
    model: input.model,
    promptRevision:
      input.promptRevision ?? IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION,
    resultSchemaRevision:
      input.resultSchemaRevision ??
      IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
    normalizationRevision: IMAGE_ANALYSIS_NORMALIZATION_REVISION,
  });
}

export const preferredImageDescriptionPolicy = {
  provider: providerFor(IMAGE_DESCRIPTION_IDENTITY.model),
  model: IMAGE_DESCRIPTION_IDENTITY.model,
  promptRevision: IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION,
  resultSchemaRevision: IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION,
  normalizationRevision: IMAGE_ANALYSIS_NORMALIZATION_REVISION,
} as const;

const imageDescriptionInputFingerprintSchema = z
  .object({
    feature: z.literal(IMAGE_DESCRIPTION_IDENTITY.feature),
    renditionHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    sourceContentHash: z.string().min(1),
    contentType: z.string().min(1),
    provider: z.string().min(1),
    model: z.string().min(1),
    promptRevision: z.number().int().positive(),
    resultSchemaRevision: z.number().int().positive(),
    normalizationRevision: z.number().int().positive(),
  })
  .strict();

type ImageDescriptionInputFingerprint = z.infer<
  typeof imageDescriptionInputFingerprintSchema
>;

export function parseImageDescriptionInputFingerprint(
  value: string,
): ImageDescriptionInputFingerprint | null {
  return parseJsonAs(imageDescriptionInputFingerprintSchema, value) ?? null;
}

export function isCurrentPreferredImageDescription(
  fingerprint: ImageDescriptionInputFingerprint,
  input: {
    sourceContentHash: string | null;
    provider: string | null;
    model: string | null;
    promptRevision: number;
    resultSchemaRevision: number | null;
  },
): boolean {
  const matchesPolicy = (candidate: Omit<typeof input, "sourceContentHash">) =>
    candidate.provider === preferredImageDescriptionPolicy.provider &&
    candidate.model === preferredImageDescriptionPolicy.model &&
    candidate.promptRevision ===
      preferredImageDescriptionPolicy.promptRevision &&
    candidate.resultSchemaRevision ===
      preferredImageDescriptionPolicy.resultSchemaRevision;
  return (
    fingerprint.sourceContentHash === input.sourceContentHash &&
    matchesPolicy(input) &&
    matchesPolicy(fingerprint) &&
    fingerprint.normalizationRevision ===
      preferredImageDescriptionPolicy.normalizationRevision
  );
}

export const IMAGE_DEVICE_ASK_FEATURE = "image.device";
export const IMAGE_CLOUD_ASK_FEATURE = "image.cloud";
export const IMAGE_PROCESS_ASK_FEATURE = "image.process";

/**
 * Cloud image Ask features eligible for provably-unsent claim release (#4275).
 * Device image features (`image.device`, `image.process.lift`) are explicitly
 * excluded; the companion AVIF normalization path no longer invokes the cloud helper.
 */
export const CLOUD_IMAGE_UNSENT_RELEASE_FEATURES = [
  IMAGE_PROCESS_ASK_FEATURE,
  IMAGE_CLOUD_ASK_FEATURE,
] as const;

/** Positive per-attempt-token evidence written durably with a cloud image claim. */
export const CLOUD_IMAGE_ATTEMPT_STARTED_EVENT = "cloud.attempt.started";
/** Positive per-attempt-token evidence written before any provider call leaves. */
export const CLOUD_IMAGE_PROVIDER_REQUESTED_EVENT = "cloud.provider.requested";

export const cloudImageAttemptStartedKey = (attemptId: string) =>
  `${attemptId}:cloud-attempt-started`;

export const cloudImageProviderRequestedKey = (attemptId: string) =>
  `${attemptId}:cloud-provider-requested`;

// Cloud eligibility no longer gates Apple subject lifting; prior skipped work can be rescheduled.
export const IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION = 2;
// Revision 2 changes eligibility, not the cutout format or algorithm.
export const compatibleSubjectLiftOutputs = [
  1,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
];

/** Catalog item entity kinds eligible for automatic subject lifting. */
const AUTOMATIC_SUBJECT_LIFT_ENTITIES: ReadonlySet<Entity> = new Set([
  "product",
  "ingredient",
  "device",
  "cookbook",
]);

/** Only catalog item attachments (never labels, documents, scenes, or unattached files) qualify for automatic lift. */
export function isAttachmentEligibleForAutomaticSubjectLift(attachment: {
  entityKind: Entity;
  purpose: string | null;
}): boolean {
  if (attachment.entityKind === "product") {
    return attachment.purpose === "item";
  }
  return AUTOMATIC_SUBJECT_LIFT_ENTITIES.has(attachment.entityKind);
}

/** Source-level guard: screenshots, non-raster files, and original-pinned images never auto-lift. */
export function isImageSourceEligibleForAutomaticSubjectLift(source: {
  source: string;
  useOriginal: boolean;
  contentType: string;
}): boolean {
  if (source.useOriginal) return false;
  if (source.source === "screenshot") return false;
  return (
    source.contentType.startsWith("image/") &&
    source.contentType !== "image/svg+xml"
  );
}

/**
 * The revision records the model, provider, prompt, schema and rendition
 * contract that produced an analysis. Current jobs retain their accepted result.
 */
function stableProcessorRevision(identity: string): number {
  let hash = 0x811c9dc5;
  for (const character of identity) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 2_000_000_000 || 1;
}

export const IMAGE_DESCRIPTION_PROCESSOR_REVISION = stableProcessorRevision(
  [
    "cloud",
    preferredImageDescriptionPolicy.provider,
    preferredImageDescriptionPolicy.model,
    preferredImageDescriptionPolicy.promptRevision,
    preferredImageDescriptionPolicy.resultSchemaRevision,
    `orientation-rendition-v${preferredImageDescriptionPolicy.normalizationRevision}`,
  ].join("/"),
);
/** Separate identity keeps opt-in Apple evaluations from replacing cloud work. */
export const IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION =
  stableProcessorRevision(
    [
      "apple",
      IMAGE_DESCRIPTION_PROMPT_REVISION,
      IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
      "actual-image-description-v1",
    ].join("/"),
  );

export const IMAGE_IDENTIFICATION_PROCESSOR_REVISION = stableProcessorRevision(
  [
    "cloud",
    IMAGE_IDENTIFICATION_MODEL,
    IMAGE_IDENTIFICATION_PROMPT_REVISION,
    IMAGE_IDENTIFICATION_RESULT_SCHEMA_REVISION,
  ].join("/"),
);

/**
 * Companions take subject lifts and explicit Apple comparisons. The server
 * runs identification and the default description.
 */
export function imageProcessingLane(job: {
  kind: ImageProcessingJobKind;
  processorRevision: number;
}): "cloud" | "device" {
  if (job.kind === "subject_lift") return "device";
  if (
    job.kind === "describe_image" &&
    job.processorRevision === IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION
  )
    return "device";
  return "cloud";
}
