import {
  parseEntityId,
  parseShortcodeFor,
  type RunId,
  type ImageJobId,
  type DeviceId,
} from "@cubby/schemas/identifiers";
import {
  imageProcessingHello,
  imageProcessingSource,
  pullCompanionImageProcessingInput,
  imageProcessingTerminalResult,
  IMAGE_DESCRIPTION_PROMPT_REVISION,
  IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
  type ImageProcessingCommand,
  type ImageProcessingJobKind,
  type ImageProcessingTerminalResult as ImageProcessingResult,
  type ImageProcessingResult as CompanionImageProcessingResult,
} from "@cubby/schemas/image-processing";
import { readResponseWithLimit } from "@cubby/shared/external-fetch";
import { z } from "zod";

import {
  deleteS3Object,
  getS3Object,
  imageAnalysisKey,
} from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { upsertDeviceFromHello } from "~/server/domains/device/repo/device-participation";
import { imageDescriptionInputFingerprint } from "~/server/domains/image-processing/repo/description-policy";
import {
  claimImageProcessingJob,
  finalizeCompanionImageLeases,
  lockDevicePulls,
  releaseImageProcessingLease,
  retireObsoleteImageProcessingJobs,
  SERVER_FAILURE_RETRYABLE,
  retryImageProcessingNow,
  retryBackingOffDeviceWork,
  completeImageProcessingJob,
  getLeasedImageProcessingOutputKey,
  claimImageProcessingOrphans,
  finalizeImageProcessingOrphans,
  getLeasedImageProcessingJobContext,
  withImageProcessingTransaction,
  type DeviceImageClaimBatch,
} from "~/server/domains/image-processing/repo/image-processing";
import {
  assignImageProcessingExecutor,
  findImageProcessingDeviceAssignment,
  recordImageProcessingEvent,
  createImageProcessingSubmission,
} from "~/server/domains/image-processing/repo/image-processing-history";
import { ringDeviceWorkAt } from "~/server/domains/image-processing/repo/image-processing-ring";
import {
  persistImageProcessingSubmission,
  persistAppleImageDescriptionSubmission,
} from "~/server/domains/image-processing/repo/image-processing-submission";
import {
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "~/server/domains/image-processing/repo/processor-policy";
import { MAX_DESCRIPTION_RENDITION_BYTES } from "~/server/domains/image-processing/service/cloud-limits";
import {
  cloudFailureRetryable,
  safeImageProcessingError,
} from "~/server/domains/image-processing/service/safe-error";
import { inspectImageFile } from "~/server/domains/image/repo/image-integrity";
import { hasMeaningfulPngTransparency } from "~/server/domains/image/service/image-transparency";
import { reserveImageAnalysisInput } from "~/server/generic/activity/repo/activity-input";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

/**
 * Persist independent jobs; each queues its Ask, whose cloud Pass or device
 * ring wakes its executor. The caller never waits for a companion.
 */
export function scheduleImageProcessingJobs(
  db: Database,
  input: {
    id: string;
    kinds: readonly ImageProcessingJobKind[];
    automatic?: boolean;
    submission?: { id: string; publicId: string };
    /** The Run that requested this scheduling, when the caller has one. */
    runId?: RunId | null;
  },
): Promise<{ jobIds: ImageJobId[]; submissionId?: string }> {
  return persistImageProcessingSubmission(db, input);
}

/** Remove only orphan outputs whose signed upload window has elapsed. */
export async function cleanupExpiredImageProcessingOrphans(
  db: Database,
  limit: number,
): Promise<number> {
  const keys = await claimImageProcessingOrphans(db, limit);
  await Promise.all(keys.map((key) => deleteS3Object(key)));
  await finalizeImageProcessingOrphans(db, keys);
  return keys.length;
}

/** Explicit, authorized sample evaluation; it never changes the cloud preference. */
export async function scheduleAppleImageDescriptionEvaluation(
  db: Database,
  input: { id: string },
): Promise<{ jobId: ImageJobId | null }> {
  return persistAppleImageDescriptionSubmission(db, input);
}

type TransparentOutputCheck = {
  failed: string[];
  claimed: {
    contentType: "image/png";
    sha256: string;
    width: number;
    height: number;
  };
  stored: {
    contentType: string | null;
    detectedContentType: string;
    sha256: string;
    width: number | null;
    height: number | null;
    transparency: boolean;
  };
};

class TransparentOutputMismatchError extends Error {
  constructor(
    message: string,
    readonly outputCheck: TransparentOutputCheck,
  ) {
    super(message);
    this.name = "TransparentOutputMismatchError";
  }
}

export function transparentOutputFailure(
  storedType: string | undefined,
  inspected: {
    detectedContentType: string;
    sha256: string;
    width: number | null;
    height: number | null;
  },
  claimed: TransparentOutputCheck["claimed"],
  hasTransparency: boolean,
): TransparentOutputMismatchError | null {
  const stored = {
    contentType: storedType ?? null,
    detectedContentType: inspected.detectedContentType,
    sha256: inspected.sha256,
    width: inspected.width,
    height: inspected.height,
    transparency: hasTransparency,
  };
  const failed: string[] = [];
  if (stored.contentType !== "image/png")
    failed.push(
      `content-type claimed image/png, stored ${stored.contentType ?? "missing"}`,
    );
  if (stored.detectedContentType !== "image/png")
    failed.push(
      `png-signature claimed image/png, stored ${stored.detectedContentType}`,
    );
  if (stored.sha256 !== claimed.sha256)
    failed.push(`sha256 claimed ${claimed.sha256}, stored ${stored.sha256}`);
  if (stored.width !== claimed.width)
    failed.push(`width claimed ${claimed.width}, stored ${stored.width}`);
  if (stored.height !== claimed.height)
    failed.push(`height claimed ${claimed.height}, stored ${stored.height}`);
  if (!stored.transparency)
    failed.push("transparency claimed meaningful, stored none");
  if (!failed.length) return null;
  return new TransparentOutputMismatchError(
    `Transparent output failed ${failed.join("; ")}`,
    { failed, claimed, stored },
  );
}

async function verifyTransparentOutput(
  key: string,
  result: Extract<
    ImageProcessingResult["outcome"],
    { kind: "subject_lift"; status: "completed" }
  >,
) {
  const response = await getS3Object(key);
  if (!response.ok) throw new Error(`Transparent output ${key} is unavailable`);
  const storedType = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  const bytes = new Uint8Array(await response.arrayBuffer());
  const inspected = await inspectImageFile(bytes, "image/png");
  const hasTransparency = await hasMeaningfulPngTransparency(bytes);
  const mismatch = transparentOutputFailure(
    storedType,
    inspected,
    {
      contentType: "image/png",
      sha256: result.sha256,
      width: result.width,
      height: result.height,
    },
    hasTransparency,
  );
  if (mismatch) throw mismatch;
  return {
    sha256: inspected.sha256,
    contentType: "image/png" as const,
    width: result.width,
    height: result.height,
  };
}

/**
 * Validate result bytes before adoption. The same current-attempt/source checks
 * run inside the repository transaction after this slow object read.
 */
export async function completeCompanionImageProcessingResult(
  db: Database,
  result: CompanionImageProcessingResult,
): Promise<{ adopted: boolean }> {
  if (result.outcome.status === "normalized")
    return completeNormalizedImageInput(db, result, result.outcome);
  const prepared = await prepareCompanionCompletion(
    db,
    imageProcessingTerminalResult.parse(result),
  );
  if (!prepared) {
    await recordImageProcessingEvent(db, {
      jobId: result.jobId,
      eventKey: `${result.attemptId}:rejected`,
      event: "completion.rejected",
      level: "debug",
      details: {
        reason:
          "Attempt or input is no longer current, or output validation failed",
      },
    });
    return { adopted: false };
  }
  const completion = await completeImageProcessingJob(db, prepared.input);
  return { adopted: completion.adopted };
}

async function readVerifiedAnalysisJPEG(
  key: string,
  outcome: Extract<
    CompanionImageProcessingResult["outcome"],
    { status: "normalized" }
  >,
) {
  const response = await getS3Object(key);
  if (!response.ok)
    throw new Error(
      `Analysis staging output is unavailable: HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`,
    );
  const storedType = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  const bytes = await readResponseWithLimit(
    response,
    MAX_DESCRIPTION_RENDITION_BYTES,
  );
  const inspected = await inspectImageFile(bytes, "image/jpeg");
  if (
    storedType !== "image/jpeg" ||
    inspected.detectedContentType !== "image/jpeg" ||
    inspected.sha256 !== outcome.sha256 ||
    inspected.width !== outcome.width ||
    inspected.height !== outcome.height ||
    outcome.width > 2048 ||
    outcome.height > 2048
  )
    throw new Error(
      "Analysis JPEG does not match the leased normalization command",
    );
  return bytes;
}

async function completeNormalizedImageInput(
  db: Database,
  result: CompanionImageProcessingResult,
  outcome: Extract<
    CompanionImageProcessingResult["outcome"],
    { status: "normalized" }
  >,
): Promise<{ adopted: boolean }> {
  const context = await getLeasedImageProcessingJobContext(db, result);
  const stageKey = imageAnalysisKey("staging", result.attemptId);
  if (
    !context ||
    context.kind !== "describe_image" ||
    context.processorRevision !== IMAGE_DESCRIPTION_PROCESSOR_REVISION ||
    context.contentType !== "image/avif" ||
    context.inputKey !== stageKey ||
    outcome.key !== stageKey
  )
    return { adopted: false };
  const snapshotKey = imageAnalysisKey("input", result.attemptId);
  if (
    !(await reserveImageAnalysisInput(
      db,
      result.attemptId,
      snapshotKey,
      stageKey,
    ))
  )
    return { adopted: false };
  try {
    const bytes = await readVerifiedAnalysisJPEG(stageKey, outcome);
    // Recheck after storage IO; the cloud helper snapshots these bytes under a server-only key.
    const current = await getLeasedImageProcessingJobContext(db, result);
    if (!current || current.inputKey !== snapshotKey) return { adopted: false };
    const { withExecutionFence } =
      await import("~/server/workflows/runs/execution");
    const { markExternalAskSent } = await import("~/server/kernel/api");
    const { assertImageLeaseHeld } =
      await import("~/server/domains/image-processing/repo/image-processing");
    const { completeCloudImageDescription } =
      await import("~/server/domains/image-processing/service/cloud-description");
    return {
      adopted: await withExecutionFence(
        {
          check: () =>
            assertImageLeaseHeld(db, {
              id: result.jobId,
              attemptId: result.attemptId,
            }),
          fence: (tx) =>
            assertImageLeaseHeld(tx, {
              id: result.jobId,
              attemptId: result.attemptId,
            }),
          beforeSend: () =>
            markExternalAskSent(
              db,
              { id: result.jobId, token: result.attemptId },
              null,
            ),
        },
        () =>
          completeCloudImageDescription(db, {
            jobId: result.jobId,
            attemptId: result.attemptId,
            imageId: parseEntityId("image", context.imageId),
            runId: context.runId,
            normalizedInput: { bytes, key: snapshotKey },
          }),
      ),
    };
  } catch (error) {
    // The verified JPEG stays retained under this attempt's input key; only
    // the provider call waits, without spending an attempt.
    const { deferCloudAttemptForTypedWait } =
      await import("~/server/domains/image-processing/service/dispatch");
    if (await deferCloudAttemptForTypedWait(db, result, error))
      return { adopted: false };
    const completion = await completeImageProcessingJob(db, {
      result: {
        ...result,
        outcome: {
          kind: "describe_image",
          status: "failed",
          retryable: cloudFailureRetryable(error),
          reason: safeImageProcessingError(error),
        },
      },
    });
    return { adopted: completion.adopted };
  }
}

type VerifiedDerivative = {
  sha256: string;
  contentType: "image/png";
  width: number;
  height: number;
};

async function prepareCompanionCompletion(
  db: Database,
  result: ImageProcessingResult,
) {
  if (
    result.outcome.kind === "subject_lift" &&
    result.outcome.status === "completed"
  ) {
    const verifiedDerivative = await prepareSubjectLiftCompletion(
      db,
      result,
      result.outcome,
    );
    return verifiedDerivative
      ? {
          input: { result, verifiedDerivative },
        }
      : null;
  }
  if (
    result.outcome.kind === "describe_image" &&
    result.outcome.status === "completed"
  )
    return prepareAppleDescriptionCompletion(db, result, result.outcome);
  return {
    input: { result },
  };
}

async function prepareSubjectLiftCompletion(
  db: Database,
  result: ImageProcessingResult,
  outcome: Extract<
    ImageProcessingResult["outcome"],
    { kind: "subject_lift"; status: "completed" }
  >,
): Promise<VerifiedDerivative | null> {
  const outputKey = await getLeasedImageProcessingOutputKey(db, result);
  if (!outputKey) return null;
  try {
    return await verifyTransparentOutput(outputKey, outcome);
  } catch (error) {
    // The key belongs to this attempt. Failure and delayed cleanup commit as
    // one unit so invalid bytes cannot be stranded by a worker crash.
    const reason = safeImageProcessingError(error);
    await completeImageProcessingJob(db, {
      result: {
        ...result,
        outcome: {
          kind: "subject_lift",
          status: "failed",
          retryable:
            error instanceof TransparentOutputMismatchError
              ? false
              : SERVER_FAILURE_RETRYABLE,
          reason,
        },
      },
      orphanOutputKey: outputKey,
      outputCheck:
        error instanceof TransparentOutputMismatchError
          ? error.outputCheck
          : undefined,
    });
    return null;
  }
}

async function prepareAppleDescriptionCompletion(
  db: Database,
  result: ImageProcessingResult,
  outcome: Extract<
    ImageProcessingResult["outcome"],
    { kind: "describe_image"; status: "completed" }
  >,
) {
  const context = await getLeasedImageProcessingJobContext(db, result);
  if (!context) return null;
  const model = outcome.runtime.model ?? "apple";
  const description = {
    ...outcome.description,
    claims: outcome.description.claims.map((claim) => ({
      ...claim,
      imageId: parseShortcodeFor("image", context.sourceShortcode),
    })),
  };
  const completionResult: ImageProcessingResult = {
    ...result,
    outcome: {
      kind: "describe_image",
      status: "completed",
      description,
      runtime: outcome.runtime,
    },
  };
  return {
    input: {
      result: completionResult,
      runtime: outcome.runtime,
      appleAnalysis: {
        provider: "apple",
        model,
        promptRevision: IMAGE_DESCRIPTION_PROMPT_REVISION,
        resultSchemaRevision: IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
        inputFingerprint: imageDescriptionInputFingerprint({
          sourceContentHash: context.sourceContentHash,
          contentType: context.contentType,
          provider: "apple",
          model,
          promptRevision: IMAGE_DESCRIPTION_PROMPT_REVISION,
          resultSchemaRevision: IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
        }),
      },
    },
  };
}

export async function retryImageProcessingFailures(
  db: Database,
  input: { id: string },
) {
  const imageId = await resolveOrThrow(db, "image", input.id);
  const submission = await createImageProcessingSubmission(db);
  const jobs = await retryImageProcessingNow(db, {
    imageId,
    submissionId: submission.id,
  });
  return { retried: jobs.length, submissionId: submission.publicId };
}

/** What a device's hello declares about who runs a claimed job. */
type CompanionDevice = Pick<
  z.infer<typeof imageProcessingHello>,
  | "deviceId"
  | "platform"
  | "appVersion"
  | "deviceName"
  | "osVersion"
  | "capabilities"
>;

/** Pulling grants one bounded assignment; the socket's foreground gate stays truthful. */
function companionClaimCapabilities(
  hello: Pick<CompanionDevice, "capabilities">,
) {
  const revisions: number[] = [];
  const kinds: ImageProcessingJobKind[] = [];
  if (
    hello.capabilities.visionSubjectLift.available &&
    hello.capabilities.visionSubjectLift.revision === 1
  ) {
    kinds.push("subject_lift");
    revisions.push(IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION);
  }
  if (
    hello.capabilities.actualImageDescription.available &&
    hello.capabilities.actualImageDescription.revision === 1
  ) {
    kinds.push("describe_image");
    revisions.push(IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION);
  }
  const allowAvifNormalization =
    hello.capabilities.jpegNormalization?.available === true &&
    hello.capabilities.jpegNormalization.revision === 1;
  if (allowAvifNormalization && !kinds.includes("describe_image"))
    kinds.push("describe_image");
  return { revisions, kinds, allowAvifNormalization };
}

export async function pullCompanionImageProcessing(
  db: Database,
  input: z.infer<typeof pullCompanionImageProcessingInput>,
  userId: string,
) {
  const hello = input.hello;
  const participation = await upsertDeviceFromHello(db, {
    installationId: hello.deviceId,
    name: hello.deviceName ?? "Apple device",
    platform: hello.platform,
    appVersion: hello.appVersion,
    osVersion: hello.osVersion ?? null,
    automaticWork: hello.participation.automaticWork,
    appleIntelligenceAvailable:
      hello.capabilities.actualImageDescription.available,
  });
  const empty = {
    command: null,
    commands: [],
    remotePaused: participation.remotePaused,
  };
  if (!participation.automaticWork || participation.remotePaused) return empty;
  // A newer Apple build may succeed where an older one kept failing: its
  // first pull makes backing-off device work due again.
  if (participation.appVersionChanged) await retryBackingOffDeviceWork(db);
  const commands = await claimCompanionImageCommands(db, {
    device: hello,
    userId,
    leaseMs: input.leaseSeconds * 1000,
    maxCommands: input.maxCommands ?? 1,
  });
  return { command: commands[0] ?? null, commands, remotePaused: false };
}

/** Consecutive output-reservation refusals before ending a batch. */
const COMPANION_CLAIM_TRIES = 3;
/** A hand-off that failed waits this long, so a persistent storage error cannot spin. */
const HANDOFF_RETRY_MS = 60_000;

/** The analysis output a command needs could not be reserved. */
class OutputNotReserved extends Error {}

type CompanionImageClaimInput = {
  device: CompanionDevice;
  userId: string;
  leaseMs: number;
};

/**
 * One transaction per batch. A failed hand-off commits its release/backoff; an already prepared
 * prefix is returned so neither its leases nor the failed candidate become invisible. With no
 * prepared command the failure throws after commit, preserving the single-command contract.
 */
export async function claimCompanionImageCommands(
  db: Database,
  input: CompanionImageClaimInput & { maxCommands: number },
): Promise<ImageProcessingCommand[]> {
  const { device } = input;
  const { revisions, kinds, allowAvifNormalization } =
    companionClaimCapabilities(device);
  if (!kinds.length) return [];
  const { prepareCompanionImageCommand, reserveCompanionAnalysisOutput } =
    await import("~/server/domains/image-processing/service/dispatch");
  const batch = await withImageProcessingTransaction(db, async (tx) => {
    await lockDevicePulls(tx);
    const claimBatch: DeviceImageClaimBatch = {
      handedOffIds: [],
      candidateLimit:
        input.maxCommands > 1 ? input.maxCommands * COMPANION_CLAIM_TRIES : 0,
    };
    const commands: ImageProcessingCommand[] = [];
    let failure: { error: unknown } | undefined;
    let tries = 0;
    while (
      commands.length < input.maxCommands &&
      tries < COMPANION_CLAIM_TRIES
    ) {
      const claimed = await claimImageProcessingJob(tx, {
        kinds,
        processorRevisions: revisions,
        allowAvifNormalization,
        leaseMs: input.leaseMs,
        deviceId: device.deviceId,
        deviceBatch: claimBatch,
      });
      if (!claimed) break;
      if (
        !imageProcessingSource.shape.contentType.safeParse(
          claimed.originalContentType,
        ).success
      ) {
        await retireObsoleteImageProcessingJobs(tx, { jobId: claimed.id });
        tries += 1;
        continue;
      }
      const release = (reason: string, delayMs?: number) =>
        releaseImageProcessingLease(tx, {
          jobId: claimed.id,
          attemptId: claimed.attemptId,
          reason,
          delayMs,
          event: "dispatch.released",
        });
      try {
        const command = await prepareCompanionImageCommand(claimed);
        // Keep the savepoint: failed output reservation must undo the assignment.
        const assigned = await withImageProcessingTransaction(
          tx,
          async (step) => {
            const accepted = await assignImageProcessingExecutor(step, {
              jobId: claimed.id,
              attemptId: claimed.attemptId,
              userId: input.userId,
              sharedTransaction: true,
              executor: {
                kind: "device",
                deviceId: device.deviceId,
                name: device.deviceName ?? "Apple device",
                platform: device.platform,
                appVersion: device.appVersion,
                osVersion: device.osVersion ?? null,
              },
            });
            if (!accepted) return false;
            if (!(await reserveCompanionAnalysisOutput(step, command)))
              throw new OutputNotReserved();
            return true;
          },
        );
        if (!assigned) {
          await release("Device assignment was refused");
          break;
        }
        commands.push(command);
        claimBatch.handedOffIds.push(claimed.id);
        tries = 0;
      } catch (error) {
        if (error instanceof OutputNotReserved) {
          await release(
            "Analysis output could not be reserved",
            HANDOFF_RETRY_MS,
          );
          tries += 1;
          continue;
        }
        await release(safeImageProcessingError(error), HANDOFF_RETRY_MS);
        failure = { error };
        break;
      }
    }
    // All successful leases share one ring at their expiry; per-claim attempts and URLs stay distinct.
    if (commands.length) {
      const expires = await finalizeCompanionImageLeases(tx, {
        claims: commands,
        leaseMs: input.leaseMs,
      });
      await ringDeviceWorkAt(tx, expires);
      for (const command of commands) command.deadline = expires.toISOString();
    }
    return { commands, failure };
  });
  if (batch.failure && !batch.commands.length) throw batch.failure.error;
  return batch.commands;
}

export async function completeAssignedCompanionImageProcessing(
  db: Database,
  input: { deviceId: DeviceId; result: CompanionImageProcessingResult },
  userId: string,
) {
  if (
    !(await findImageProcessingDeviceAssignment(db, {
      jobId: input.result.jobId,
      attemptId: input.result.attemptId,
      deviceId: input.deviceId,
      userId,
    }))
  )
    return { adopted: false };
  return completeCompanionImageProcessingResult(db, input.result);
}
