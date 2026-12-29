import { entityAttachmentRoleValues } from "./entity-attachment";
import { computedFieldEnvelope } from "./field-envelope";
import { imageRepresentations } from "./image-summary";
import {
  entityIdSchema,
  imageShortcode,
  runShortcode,
} from "./identifier-fields";
import { suggestionChildHandle } from "./suggestion-reference";
import { withNativeMeta } from "@cubby/schemas/values/native-schema-meta";
import { z } from "zod";
import { garmentType } from "./garment";
import { productColorFamily } from "./product-color";
import {
  imageProcessingJobKind,
  imageProcessingJobState,
  runTargetState,
} from "./activity-fields";
export { imageProcessingJobKind } from "./activity-fields";
export type { ImageProcessingJobKind } from "./activity-fields";
import { productLabelNutrition } from "./nutrition";
import { deviceInstallBundle, devicePlatform } from "./device-fields";
import { ALLOWED_IMAGE_TYPES } from "./values/image-types";

/**
 * A derivative belongs to an Image; it is never another gallery attachment.
 * The original Image.url deliberately remains the backwards-compatible source.
 */
export const imageDerivativePurpose = z.enum(["transparent"]);
export type ImageDerivativePurpose = z.infer<typeof imageDerivativePurpose>;

/**
 * Uncropped Vision foreground-instance mask quality metrics recorded on lift.
 */
const subjectLiftMaskMetrics = z
  .object({
    foregroundShare: z.number().min(0).max(1),
    dominantInstanceShare: z.number().min(0).max(1),
    edgeContactShare: z.number().min(0).max(1),
    instanceCount: z.number().int().nonnegative(),
    rejectionReason: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .meta({ id: "SubjectLiftMaskMetrics" });
export type SubjectLiftMaskMetrics = z.infer<typeof subjectLiftMaskMetrics>;

export const imageDerivativeStatus = z.enum([
  "pending",
  "ready",
  "skipped",
  "failed",
]);
export type ImageDerivativeStatus = z.infer<typeof imageDerivativeStatus>;

export {
  imageProcessingJobState,
  type ImageProcessingJobState,
} from "./activity-fields";

/** One executor's retained receipt state. */
export const imageProcessingAttemptState = z.enum([
  "leased",
  "running",
  "waiting",
  "expired",
  /** Handed back without a result (device stop, server hand-off); never a failure. */
  "released",
  "ready",
  "skipped",
  "failed",
]);
export type ImageProcessingAttemptState = z.infer<
  typeof imageProcessingAttemptState
>;

export const imageCutoutEligibility = z.enum([
  "eligible",
  "ineligible",
  "review",
]);

export const imageDescriptionClaim = z.object({
  text: z.string().trim().min(1).max(1_000),
  evidenceKind: z.enum(["label", "ocr", "visual"]),
  imageId: imageShortcode.optional(),
});

export const garmentPhotoObservation = z.object({
  view: z.enum(["front", "back", "side", "detail", "unknown"]),
  type: garmentType.nullable(),
  primary: productColorFamily.nullable(),
  secondary: productColorFamily.nullable(),
  /** Whether the garment is obscured, poorly lit, reflective, or its colors are hard to separate from the scene. */
  colorUncertain: z.boolean(),
});
export type GarmentPhotoObservation = z.infer<typeof garmentPhotoObservation>;

/** The portable, provider-neutral analysis result retained for history. */
export const imageDescriptionResult = z.object({
  description: z.string().trim().min(1).max(4_000),
  cutoutEligibility: imageCutoutEligibility,
  /** Printed Nutrition Facts only; absent on legacy/on-device descriptions. */
  nutritionFacts: z
    .object(productLabelNutrition.shape)
    .omit({ source: true })
    .refine(
      (value) =>
        productLabelNutrition.safeParse({ ...value, source: null }).success,
      "Invalid printed nutrition facts",
    )
    .nullable()
    .optional(),
  claims: z.array(imageDescriptionClaim).max(40),
  /** Omitted on older analyses and on-device descriptions. */
  garment: garmentPhotoObservation.nullable().optional(),
});
export type ImageDescriptionResult = z.infer<typeof imageDescriptionResult>;

export const IMAGE_DESCRIPTION_PROMPT_REVISION = 1;
export const IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION = 1;
export const IMAGE_PROCESSING_PROTOCOL_VERSION = 1;

// Cloud extraction evolves independently of the installed companion command protocol.
export const IMAGE_CLOUD_DESCRIPTION_PROMPT_REVISION = 4;
export const IMAGE_CLOUD_DESCRIPTION_RESULT_SCHEMA_REVISION = 3;

const isoDateTime = z.iso.datetime({ offset: true });
const positiveInt = z.int().positive();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/i);

/**
 * Availability and optional installed revision of a native image processor.
 */
const imageProcessorAvailability = z
  .object({
    available: z.boolean(),
    revision: z.int().positive().optional(),
  })
  .meta({ id: "ImageProcessorAvailability" });

const imageProcessingCapabilities = z
  .object({
    /** True only when the native Vision subject-lift runtime can execute now. */
    visionSubjectLift: imageProcessorAvailability,
    /** Actual-image Foundation Models evaluation, never a text-only surrogate. */
    actualImageDescription: imageProcessorAvailability,
    /** Checksum-verified JPEG preparation, independent of a native language model. */
    jpegNormalization: z
      .object({
        available: z.boolean(),
        revision: z.literal(1),
      })
      .optional(),
    /** iOS must accurately report foreground-only availability. */
    foreground: z.boolean(),
  })
  .meta({ id: "ImageProcessingCapabilities" });

/**
 * The device-set half of the master participation switch (PR2 adds the
 * native surface that writes it); `remotePaused` is web-set and lives only on
 * the `Device` row, never on the wire.
 */
const imageProcessingParticipation = z
  .object({
    automaticWork: z.boolean(),
  })
  .meta({ id: "ImageProcessingParticipation" });

export const imageProcessingHello = z.object({
  protocolVersion: z.literal(IMAGE_PROCESSING_PROTOCOL_VERSION),
  type: z.literal("hello"),
  deviceId: entityIdSchema("device"),
  platform: devicePlatform,
  appVersion: z.string().trim().min(1).max(100),
  deviceName: z.string().max(200).optional(),
  osVersion: z.string().max(100).optional(),
  machineKey: z.string().trim().min(1).max(200).nullable().optional(),
  bundle: deviceInstallBundle.nullable().optional(),
  capabilities: imageProcessingCapabilities,
  participation: imageProcessingParticipation,
});

export const imageProcessingSource = z.object({
  url: z.url(),
  sha256,
  // On-device image processing does not accept GIFs; those settle as skipped.
  contentType: z.enum(ALLOWED_IMAGE_TYPES).exclude(["image/gif"]),
});

const commandBase = z.object({
  jobId: entityIdSchema("imageJob"),
  attemptId: z.uuid(),
  deadline: isoDateTime,
  source: imageProcessingSource,
});

export const imageProcessingCommand = z.discriminatedUnion("kind", [
  commandBase.extend({
    kind: z.literal("subject_lift"),
    output: z.object({
      key: z.string().min(1).max(1_000),
      uploadUrl: z.url(),
      contentType: z.literal("image/png"),
    }),
  }),
  commandBase.extend({
    kind: z.literal("describe_image"),
    promptRevision: z.literal(IMAGE_DESCRIPTION_PROMPT_REVISION),
    resultSchemaRevision: z.literal(IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION),
    /** A companion prepares input; the server still runs the cloud description. */
    analysisOutput: z
      .object({
        key: z.string().min(1).max(1_000),
        uploadUrl: z.url(),
        contentType: z.literal("image/jpeg"),
      })
      .optional(),
  }),
]);
export type ImageProcessingCommand = z.infer<typeof imageProcessingCommand>;

const imageProcessingCompletedOutcome = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("subject_lift"),
      status: z.literal("completed"),
      sha256,
      contentType: z.literal("image/png"),
      width: positiveInt,
      height: positiveInt,
      maskMetrics: subjectLiftMaskMetrics.optional(),
    }),
    z.object({
      kind: z.literal("describe_image"),
      status: z.literal("completed"),
      description: imageDescriptionResult,
      runtime: z.object({
        platform: z.enum(["cloud", "macos", "ios"]),
        osVersion: z.string().max(100).optional(),
        model: z.string().max(200).optional(),
      }),
    }),
  ])
  .meta({ id: "ImageProcessingCompletedOutcome" });

const imageProcessingSkippedOutcome = z
  .object({
    kind: imageProcessingJobKind,
    status: z.literal("skipped"),
    reason: z.enum(["no_subject", "not_suitable", "unsupported_format"]),
    maskMetrics: subjectLiftMaskMetrics.optional(),
  })
  .meta({ id: "ImageProcessingSkippedOutcome" });

const imageProcessingFailedOutcome = z
  .object({
    kind: imageProcessingJobKind,
    status: z.literal("failed"),
    retryable: z.boolean(),
    reason: z.string().trim().min(1).max(1_000),
  })
  .meta({ id: "ImageProcessingFailedOutcome" });

/** Transport-only intermediate result; never a persisted job state. */
const imageProcessingNormalizedOutcome = z.object({
  kind: z.literal("describe_image"),
  status: z.literal("normalized"),
  key: z.string().min(1).max(1_000),
  sha256,
  contentType: z.literal("image/jpeg"),
  width: positiveInt.max(2048),
  height: positiveInt.max(2048),
});

const imageProcessingDiagnostics = z
  .object({
    osVersion: z.string().max(100).optional(),
    appVersion: z.string().max(100).optional(),
    processor: z.string().max(200).optional(),
    decodeMs: z.number().nonnegative().optional(),
    processingMs: z.number().nonnegative().optional(),
    uploadMs: z.number().nonnegative().optional(),
    width: z.int().positive().optional(),
    height: z.int().positive().optional(),
    orientation: z.int().optional(),
  })
  .meta({ id: "ImageProcessingDiagnostics" });
const imageProcessingResult = withNativeMeta(
  z
    .object({
      diagnostics: imageProcessingDiagnostics.optional(),
      jobId: entityIdSchema("imageJob"),
      attemptId: z.uuid(),
      completedAt: isoDateTime,
      outcome: z.union([
        imageProcessingCompletedOutcome,
        imageProcessingSkippedOutcome,
        imageProcessingFailedOutcome,
        imageProcessingNormalizedOutcome,
      ]),
    })
    .meta({ id: "ImageProcessingResult" }),
  { nativeCodable: true },
);
export type ImageProcessingResult = z.infer<typeof imageProcessingResult>;

export const imageProcessingTerminalResult = imageProcessingResult.extend({
  outcome: z.union([
    imageProcessingCompletedOutcome,
    imageProcessingSkippedOutcome,
    imageProcessingFailedOutcome,
  ]),
});
export type ImageProcessingTerminalResult = z.infer<
  typeof imageProcessingTerminalResult
>;

/**
 * Read projection shared by galleries, covers, logos, summaries, and MCP.
 */

const imageProcessingStatus = z
  .object({
    cutout: imageDerivativeStatus.nullable(),
    description: imageProcessingJobState.nullable(),
    /** The current identification job's state; the Image page polls while it is active. */
    identification: imageProcessingJobState.nullable(),
  })
  .meta({ id: "ImageProcessingStatus" });

/** Immutable model outputs, newest first. Cloud is preferred until policy changes. */
export const imageDescriptionAnalysis = z.object({
  provider: z.string(),
  model: z.string(),
  promptRevision: z.int().positive(),
  resultSchemaRevision: z.int().positive(),
  inputFingerprint: z.string(),
  result: imageDescriptionResult,
  runtime: z.record(z.string(), z.json()).nullable(),
  createdAt: isoDateTime,
  preferred: z.boolean(),
});
const imageDescriptionCorrectionOwner = z
  .object({
    kind: z.literal("correction"),
    effectId: z.uuid(),
    sourceFeedbackId: suggestionChildHandle,
    sourceApplicationFeedbackId: suggestionChildHandle,
    sourceActorUserId: z.string().min(1),
    targetSuggestionId: suggestionChildHandle,
    originalApplicationFeedbackId: suggestionChildHandle.nullable(),
    priorCorrectionApplicationFeedbackId: suggestionChildHandle.nullable(),
  })
  .meta({ id: "ImageDescriptionCorrectionOwner" });

/** Ownership of one selected text effect; model analyses remain separate evidence. */
export const imageDescriptionConfirmationOwner = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("member"),
    effectId: z.uuid(),
    commandFeedbackId: suggestionChildHandle.optional(),
    actorUserId: z.string().min(1),
  }),
  // Never written now that propagation is gone; the native codec still decodes it.
  imageDescriptionCorrectionOwner,
]);

export type ImageDescriptionConfirmationOwner = z.infer<
  typeof imageDescriptionConfirmationOwner
>;

export const confirmImageDescriptionInput = z.object({
  id: imageShortcode,
  contentHash: z.string().min(1),
  description: z.string().trim().min(1).max(4000),
  operationId: z.uuid(),
  /** Effect of the confirmation the member saw; null when none existed. */
  expectedEffectId: z.uuid().nullable(),
});

export const imageDescriptionCorrection = z.object({
  description: z.string(),
  confirmedAt: isoDateTime,
  owner: imageDescriptionConfirmationOwner.nullable().default(null),
});

export const selectedImageDescriptionEvidence = z.object({
  description: z.string().nullable(),
  authority: z.enum(["model", "member", "correction", "missing"]),
  correction: imageDescriptionCorrectionOwner.nullable().default(null),
  analysis: z
    .object({
      provider: z.string().nullable(),
      model: z.string(),
      createdAt: z.string(),
    })
    .nullable(),
  claims: z.array(imageDescriptionClaim),
  missingReason: z.string().nullable(),
});

/** Claims and provenance always travel with the prose from the same source. */
export function selectImageDescriptionEvidence(
  analyses: readonly {
    analysisId: string;
    provider: string | null;
    model: string;
    createdAt: string;
    inputFingerprint: string;
    preferred: boolean;
    result: ImageDescriptionResult;
  }[],
  correction:
    | (Pick<z.infer<typeof imageDescriptionCorrection>, "description"> &
        Partial<Pick<z.infer<typeof imageDescriptionCorrection>, "owner">>)
    | null,
  sourceContentHash: string | null,
): z.infer<typeof selectedImageDescriptionEvidence> {
  if (correction)
    return {
      description: correction.description,
      authority: "member",
      correction: null,
      analysis: null,
      claims: [],
      missingReason: null,
    };
  const current = analyses.filter((entry) => {
    try {
      return (
        sourceContentHash !== null &&
        z
          .object({ sourceContentHash: z.string() })
          .parse(JSON.parse(entry.inputFingerprint)).sourceContentHash ===
          sourceContentHash
      );
    } catch {
      return false;
    }
  });
  const selected = current.find((entry) => entry.preferred) ?? current[0];
  if (!selected)
    return {
      description: null,
      authority: "missing",
      correction: null,
      analysis: null,
      claims: [],
      missingReason:
        "No retained description analysis for the current image source",
    };
  return {
    description: selected.result.description,
    authority: "model",
    correction: null,
    analysis: {
      provider: selected.provider,
      model: selected.model,
      createdAt: selected.createdAt,
    },
    claims: selected.result.claims,
    missingReason: null,
  };
}

/** Confirmed prose wins; machine observations must match the current source. */
export function selectImageDescription(
  analyses: readonly Pick<
    z.infer<typeof imageDescriptionAnalysis>,
    "result" | "preferred" | "inputFingerprint"
  >[],
  correction: Pick<
    z.infer<typeof imageDescriptionCorrection>,
    "description"
  > | null,
  sourceContentHash: string | null,
) {
  if (correction) return correction.description;
  const current = analyses.filter((entry) => {
    try {
      const fingerprint: unknown = JSON.parse(entry.inputFingerprint);
      return (
        z.object({ sourceContentHash: z.string() }).safeParse(fingerprint).data
          ?.sourceContentHash === sourceContentHash &&
        sourceContentHash !== null
      );
    } catch {
      return false;
    }
  });
  return (
    (current.find((entry) => entry.preferred) ?? current[0])?.result
      .description ?? null
  );
}

export const imageProcessingStatusInput = z.object({ id: imageShortcode });
export const imageProcessingStatusOutput = z.object({
  fields: z.object({
    representations: computedFieldEnvelope(imageRepresentations),
  }),
  status: imageProcessingStatus,
  analyses: z.array(imageDescriptionAnalysis).max(20),
  correction: imageDescriptionCorrection.nullable(),
});

export const scheduleImageProcessingInput = z.object({
  id: imageShortcode,
  kinds: z
    .array(imageProcessingJobKind)
    .min(1)
    .max(3)
    .default(["subject_lift", "describe_image", "identify_image"]),
});
export const scheduleImageProcessingOutput = z.object({
  jobIds: z.array(entityIdSchema("imageJob")),
  submissionId: z.string().optional(),
});

/** Explicit sample evaluation; automatic processing never sends this command. */
export const evaluateAppleImageDescriptionInput = z.object({
  id: imageShortcode,
});
export const evaluateAppleImageDescriptionOutput = z.object({
  jobId: entityIdSchema("imageJob").nullable(),
});

/**
 * The companion claims work with its capabilities. A resident (foreground or
 * macOS) worker leases for the full companion window; a finite background
 * window leases only what it has left.
 */
export const pullCompanionImageProcessingInput = z.object({
  hello: imageProcessingHello,
  maxCommands: z.int().min(1).max(16).optional(),
  /** How many of those may be subject lifts: a phone runs fewer than it has slots. */
  maxSubjectLifts: z.int().min(0).max(16).optional(),
  leaseSeconds: z.int().min(20).max(300).default(60),
});
export const pullCompanionImageProcessingOutput = z.object({
  command: imageProcessingCommand.nullable(),
  commands: z.array(imageProcessingCommand).max(16),
  remotePaused: z.boolean(),
});
export const completeCompanionImageProcessingInput = z.object({
  deviceId: entityIdSchema("device"),
  result: imageProcessingResult,
});
export const completeCompanionImageProcessingOutput = z.object({
  adopted: z.boolean(),
});
export const releaseCompanionImageProcessingInput = z.object({
  deviceId: entityIdSchema("device"),
  jobId: entityIdSchema("imageJob"),
  attemptId: z.uuid(),
});
export const releaseCompanionImageProcessingOutput = z.object({
  released: z.boolean(),
});
/** A heartbeat every 15 s keeps a device attempt's 60 s lease alive. */
export const renewCompanionImageProcessingInput = z.object({
  deviceId: entityIdSchema("device"),
  jobId: entityIdSchema("imageJob"),
  attemptId: z.uuid(),
});
export const renewCompanionImageProcessingOutput = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    /** The renewed lease end; the command's deadline moves with it. */
    leaseExpiresAt: isoDateTime,
  }),
  z.object({
    ok: z.literal(false),
    /** `lease_lost`: another attempt owns the job; `job_obsolete`: the work is settled or moot. Stop either way. */
    reason: z.enum(["lease_lost", "job_obsolete"]),
  }),
]);

import { imageAssociationStorage } from "./entity-definitions/image-association-storage";

import { imageAnalysisSummarySchema } from "./image-identification";
import { imageSuggestionSnapshotSchema } from "./image-suggestion-snapshot";
export const imageProcessingIssue = z.enum(["failed", "review_needed"]);
export const imageAssociationEntity = imageAssociationStorage.keyof();
export const imageAssociationRole = z.enum(entityAttachmentRoleValues);
export const imageAssociationSchema = z.object({
  entityKind: imageAssociationEntity,
  entityId: z.string().min(1),
  entityName: z.string().min(1),
  role: imageAssociationRole,
});
export type ImageAssociation = z.infer<typeof imageAssociationSchema>;

const importTargetSummarySchema = z
  .object({
    runId: runShortcode,
    state: runTargetState,
    position: z.number().int().nullable(),
  })
  .meta({ id: "ImportTargetSummary" });
export type ImportTargetSummary = z.infer<typeof importTargetSummarySchema>;

export function imageReadSchemas<
  S extends z.ZodRawShape & { dataQuality: z.ZodType },
>(base: z.ZodObject<S>) {
  const field = <K extends keyof S>(key: K): S[K] => base.shape[key];
  const { dataQuality: _quality, ...outputFields } = base.shape;
  const output = z.object(outputFields);
  const related = base.extend({
    // Optional like `processingIssue`/`importTarget`/`analysisSummary` below:
    // the generic read attaches the batch-loaded score after the row's own
    // fields, so a stored-shape parse may see it absent.
    dataQuality: field("dataQuality").optional(),
    associations: z.array(imageAssociationSchema),
    processingIssue: imageProcessingIssue.nullable().optional(),
    importTarget: importTargetSummarySchema.nullable().optional(),
    analysisSummary: imageAnalysisSummarySchema.nullable().optional(),
    suggestionSnapshot: imageSuggestionSnapshotSchema
      .nullable()
      .optional()
      .describe(
        "What the importing device suggested for this photo when it was assigned. Single-record reads only; null when none was captured, such as photos imported before snapshots or outside the Assign flow.",
      ),
  });

  return { output, list: related, detail: related };
}
