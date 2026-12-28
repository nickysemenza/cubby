import { parseShortcodeFor, type DeviceId } from "@cubby/schemas/identifiers";
import {
  imageProcessingHello,
  imageProcessingSource,
  pullCompanionImageProcessingInput,
  imageProcessingTerminalResult,
  IMAGE_DESCRIPTION_PROMPT_REVISION,
  IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
  type ImageProcessingCommand,
  type ImageProcessingTerminalResult as ImageProcessingResult,
  type ImageProcessingResult as CompanionImageProcessingResult,
} from "@cubby/schemas/image-processing";
import { z } from "zod";

import { upsertDeviceFromHello } from "~/domains/device/server/repo/device-participation";
import type { CompanionWorkKind } from "~/domains/image-processing/server/operations/rpc";
import { callCompanionDoorbell } from "~/domains/image-processing/server/repo/companion-doorbell";
import {
  claimImageProcessingJob,
  finalizeCompanionImageLeases,
  lockDevicePulls,
  readClaimedImageRequester,
  releaseImageProcessingLease,
  replaceOutdatedSubjectLifts,
  retireCancelledImageProcessingJobs,
  retireObsoleteImageProcessingJobs,
  SERVER_FAILURE_RETRYABLE,
  retryImageProcessingNow,
  completeImageProcessingJob,
  getLeasedImageProcessingOutputKey,
  claimImageProcessingOrphans,
  finalizeImageProcessingOrphans,
  getLeasedImageProcessingJobContext,
  withImageProcessingTransaction,
  type DeviceImageClaimBatch,
} from "~/domains/image-processing/server/repo/image-processing";
import {
  assignImageProcessingExecutor,
  findImageProcessingDeviceAssignment,
  recordImageProcessingEvent,
  beginImageRetrySubmission,
} from "~/domains/image-processing/server/repo/image-processing-history";
import { ringDeviceWorkAt } from "~/domains/image-processing/server/repo/image-processing-ring";
import {
  imageDescriptionInputFingerprint,
  IMAGE_APPLE_DESCRIPTION_PROCESSOR_REVISION,
  IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION,
} from "~/domains/image-processing/server/repo/processor-policy";
import { prepareCompanionImageCommand } from "~/domains/image-processing/server/service/dispatch";
import { safeImageProcessingError } from "~/domains/image-processing/server/service/safe-error";
import { inspectImageFile } from "~/domains/image/server/repo/image-integrity";
import { hasMeaningfulPngTransparency } from "~/domains/image/server/service/image-transparency";
import { deleteS3Object, getS3Object } from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";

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

function transparentOutputFailure(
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
  if (result.outcome.status === "normalized") return { adopted: false };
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
  input: {
    id: string;
    additionalImages?: readonly string[];
    operationId?: string;
  },
) {
  const imageIds = await Promise.all(
    [...new Set([input.id, ...(input.additionalImages ?? [])])].map((id) =>
      resolveOrThrow(db, "image", id),
    ),
  );
  return withImageProcessingTransaction(db, async (tx) => {
    const { submission, retried } = await beginImageRetrySubmission(
      tx,
      input.operationId,
    );
    if (retried !== null) return { retried, submissionId: submission.publicId };
    const jobs = await retryImageProcessingNow(tx, {
      imageIds,
      submissionId: submission.id,
    });
    return { retried: jobs.length, submissionId: submission.publicId };
  });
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
  const kinds: CompanionWorkKind[] = [];
  // Clients declaring lift revision 1 run the algorithm behind job revisions 1
  // and 2, so their output must not be stored as the current revision.
  if (
    hello.capabilities.visionSubjectLift.available &&
    hello.capabilities.visionSubjectLift.revision === 2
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
  return { revisions, kinds };
}

/**
 * An idle pull answers from the companion doorbell while the device synced
 * this hello recently and every kind it can claim was drained, so it never
 * opens PostgreSQL. Any other pull refreshes the Device row and claims.
 */
export async function pullCompanionImageProcessing(
  db: Database,
  input: z.infer<typeof pullCompanionImageProcessingInput>,
  userId: string,
) {
  const hello = input.hello;
  const automaticWork = hello.participation.automaticWork;
  const capabilities = companionClaimCapabilities(hello);
  // A device whose lifts are all running can still take other work, and says
  // nothing about whether lifts are left.
  const claimableKinds = capabilities.kinds.filter(
    (kind) => kind !== "subject_lift" || input.maxSubjectLifts !== 0,
  );
  // Everything the Device/DeviceInstall row and the claim read from a hello,
  // except the name, which a household edit owns after creation.
  const fingerprint = JSON.stringify([
    hello.appVersion,
    hello.osVersion ?? null,
    hello.machineKey ?? null,
    hello.bundle ?? null,
    automaticWork,
    hello.capabilities.actualImageDescription.available,
    capabilities.kinds,
    capabilities.revisions,
  ]);
  const idle = await callCompanionDoorbell("checkIdlePull", (doorbell) =>
    doorbell.checkIdlePull({
      installationId: hello.deviceId,
      fingerprint,
      automaticWork,
      capableKinds: claimableKinds,
    }),
  );
  if (idle?.skip)
    return { command: null, commands: [], remotePaused: idle.remotePaused };
  const participation = await upsertDeviceFromHello(db, {
    installationId: hello.deviceId,
    name: hello.deviceName ?? "Apple device",
    platform: hello.platform,
    machineKey: hello.machineKey ?? null,
    bundle: hello.bundle ?? null,
    appVersion: hello.appVersion,
    osVersion: hello.osVersion ?? null,
    automaticWork,
    appleIntelligenceAvailable:
      hello.capabilities.actualImageDescription.available,
  });
  if (idle)
    await callCompanionDoorbell("recordDeviceSynced", (doorbell) =>
      doorbell.recordDeviceSynced({
        installationId: hello.deviceId,
        deviceId: participation.deviceId,
        deviceInstallId: participation.deviceInstallId,
        fingerprint,
        remotePaused: participation.remotePaused,
        automaticWork: participation.automaticWork,
        deviceGeneration: idle.deviceGeneration,
      }),
    );
  const empty = {
    command: null,
    commands: [],
    remotePaused: participation.remotePaused,
  };
  if (!participation.automaticWork || participation.remotePaused) return empty;
  const { commands, drained } = await claimCompanionImageCommands(db, {
    device: hello,
    userId,
    leaseMs: input.leaseSeconds * 1000,
    maxCommands: input.maxCommands ?? 1,
    maxSubjectLifts: input.maxSubjectLifts,
  });
  // Only an empty claim proves nothing was claimable; a ring since `idle`
  // was read keeps its kinds open.
  if (idle && drained && !commands.length)
    await callCompanionDoorbell("markKindsDrained", (doorbell) =>
      doorbell.markKindsDrained({
        kinds: claimableKinds,
        expectedEpoch: idle.workEpoch,
      }),
    );
  return { command: commands[0] ?? null, commands, remotePaused: false };
}

/** Consecutive output-reservation refusals before ending a batch. */
const COMPANION_CLAIM_TRIES = 3;
/** A hand-off that failed waits this long, so a persistent storage error cannot spin. */
const HANDOFF_RETRY_MS = 60_000;
/** Unfinished lifts from an earlier processor that one pull moves to the current one. */
const OUTDATED_LIFT_BATCH = 100;

type CompanionImageClaimInput = {
  device: CompanionDevice;
  userId: string;
  leaseMs: number;
};

/**
 * One transaction per batch. A failed hand-off commits its release/backoff; an already prepared
 * prefix is returned so neither its leases nor the failed candidate become invisible. With no
 * prepared command the failure throws after commit, preserving the single-command contract.
 * `drained` is true only when the claim itself found nothing left for the device's kinds.
 */
export async function claimCompanionImageCommands(
  db: Database,
  input: CompanionImageClaimInput & {
    maxCommands: number;
    maxSubjectLifts?: number;
  },
): Promise<{ commands: ImageProcessingCommand[]; drained: boolean }> {
  const { device } = input;
  const { maxSubjectLifts = input.maxCommands } = input;
  const { revisions, kinds: capableKinds } = companionClaimCapabilities(device);
  const kinds = capableKinds.filter(
    (kind) => kind !== "subject_lift" || maxSubjectLifts > 0,
  );
  if (!kinds.length) return { commands: [], drained: true };
  const batch = await withImageProcessingTransaction(db, async (tx) => {
    await lockDevicePulls(tx);
    await retireCancelledImageProcessingJobs(tx, { lane: "device" });
    if (kinds.includes("subject_lift"))
      await replaceOutdatedSubjectLifts(tx, { limit: OUTDATED_LIFT_BATCH });
    const claimBatch: DeviceImageClaimBatch = {
      handedOffIds: [],
      refusedIds: [],
      candidateLimit:
        input.maxCommands > 1 ? input.maxCommands * COMPANION_CLAIM_TRIES : 0,
    };
    const commands: ImageProcessingCommand[] = [];
    let failure: { error: unknown } | undefined;
    let drained = false;
    let tries = 0;
    while (
      commands.length < input.maxCommands &&
      tries < COMPANION_CLAIM_TRIES
    ) {
      const refused = claimBatch.refusedIds.length;
      const claimed = await claimImageProcessingJob(tx, {
        kinds,
        processorRevisions: revisions,
        leaseMs: input.leaseMs,
        deviceId: device.deviceId,
        deviceBatch: claimBatch,
      });
      if (!claimed) {
        if (claimBatch.refusedIds.length > refused) {
          tries += 1;
          continue;
        }
        drained = refused === 0;
        break;
      }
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
        if ((await readClaimedImageRequester(tx, claimed)).cancelled) {
          await retireCancelledImageProcessingJobs(tx, {
            jobId: claimed.id,
            attemptId: claimed.attemptId,
          });
          continue;
        }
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
            return accepted;
          },
        );
        if (!assigned) {
          await release("Device assignment was refused");
          break;
        }
        commands.push(command);
        claimBatch.handedOffIds.push(claimed.id);
        if (
          command.kind === "subject_lift" &&
          commands.filter(({ kind }) => kind === "subject_lift").length >=
            maxSubjectLifts
        ) {
          // Rank again without lifts: the ranked page may hold nothing else.
          claimBatch.subjectLiftFull = true;
          claimBatch.candidateIds = undefined;
        }
        tries = 0;
      } catch (error) {
        await release(safeImageProcessingError(error), HANDOFF_RETRY_MS);
        failure = { error };
        break;
      }
    }
    // All successful leases share one ring at their expiry; per-claim attempts and URLs stay distinct.
    if (commands.length) {
      const expires = await finalizeCompanionImageLeases(tx, {
        claims: commands,
        deviceId: device.deviceId,
        leaseMs: input.leaseMs,
      });
      await ringDeviceWorkAt(tx, expires);
      for (const command of commands) command.deadline = expires.toISOString();
    }
    return { commands, failure, drained };
  });
  if (batch.failure && !batch.commands.length) throw batch.failure.error;
  return { commands: batch.commands, drained: batch.drained };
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
