import { executionWaitReason } from "@cubby/schemas/execution";
import {
  parseEntityId,
  type ImageJobId,
  type RunId,
} from "@cubby/schemas/identifiers";
import { IMAGE_IDENTIFICATION_MODEL } from "@cubby/schemas/image-identification";
import {
  IMAGE_DESCRIPTION_PROMPT_REVISION,
  IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
  imageProcessingCommand,
} from "@cubby/schemas/image-processing";
import { classifyFundingRefusal } from "@cubby/shared/ai/funding-refusal";
import type { InferenceFunding } from "@cubby/shared/ai/gateway-request";
import { providerFor } from "@cubby/shared/ai/models";

import { describeErrorCauses, findErrorCause } from "~/lib/error-diagnostics";
import { fundingResumeAt } from "~/server/ai/budget-window";
import { readAiFundingStatus } from "~/server/ai/funding";
import { aiGatewayRateLimitDelayMs } from "~/server/ai/gateway-error";
import { IMAGE_DESCRIPTION_FEATURE } from "~/server/ai/policy/features";
import {
  generatePresignedDownloadUrl,
  generatePresignedUploadUrl,
} from "~/server/clients/s3";
import type { Database } from "~/server/db";
import { markCompanionWorkAvailableAfterCommit } from "~/server/domains/image-processing/repo/companion-doorbell";
import { parkStoppedImageAsk } from "~/server/domains/image-processing/repo/image-asks";
import {
  assertImageLeaseHeld,
  claimImageProcessingJob,
  completeImageProcessingJob,
  failCurrentImageAsk,
  readImageJobRequester,
} from "~/server/domains/image-processing/repo/image-processing";
import {
  assignImageProcessingExecutor,
  deferImageProcessingJob,
} from "~/server/domains/image-processing/repo/image-processing-history";
import { getVerifiedImageRendition } from "~/server/domains/image/repo/image-identification";
import { readAutomaticAiStop } from "~/server/domains/run/repo/automatic-ai-stop";
import { readImageWorkRequester } from "~/server/domains/run/repo/execution-context";
import { readPaidGrant } from "~/server/domains/run/repo/paid-grant";
import { AskUnknownError, markExternalAskSent } from "~/server/kernel/api";
import {
  WorkDeferredError,
  WorkPausedError,
  WorkSupersededError,
} from "~/server/kernel/work-errors";
import { withExecutionFence } from "~/server/workflows/runs/execution";

import { completeCloudImageDescription } from "./cloud-description";
import { completeCloudImageIdentification } from "./cloud-identification";
import { cloudFailureRetryable, safeImageProcessingError } from "./safe-error";

type RunnerClaim = {
  id: string;
  token: string;
  deadline: Date;
  attempts?: number;
};
type CloudImageDispatchOptions = {
  describe?: Parameters<typeof completeCloudImageDescription>[2];
  runnerClaim?: RunnerClaim;
  attemptId?: string;
  expectedAskId?: string;
  onClaimed?: (claim: {
    id: ImageJobId;
    attemptId: string;
    leaseExpiresAt: Date;
  }) => Promise<void>;
};

const CLOUD_IMAGE_LEASE_MS = 90_000;
const RETRY_DELAYS_MS = [15_000, 60_000, 240_000] as const;

const cloudExecutor = (name: string) => ({
  kind: "cloud" as const,
  deviceId: null,
  name,
  platform: "cloud" as const,
  appVersion: null,
  osVersion: null,
});

async function descriptionFunding(
  db: Database,
  runId: RunId | null,
): Promise<InferenceFunding> {
  const status = await readAiFundingStatus(db);
  if (status.openaiCredit.availability.usable) return "openai_credit";
  if (status.credit.availability.usable) return "subscriber_credit";
  if (status.plan.availability.usable) return "subscription";
  if (
    runId &&
    status.paid.availability.usable &&
    (await readPaidGrant(db, runId))
  )
    return "paid";
  throw new WorkDeferredError(
    "All included image description routes are unavailable",
    fundingResumeAt(status.windowEnd),
    executionWaitReason.enum.ai_funding_window,
  );
}

export async function finishDeviceOpportunity(
  db: Database,
  receiptId: string,
  claim: RunnerClaim,
) {
  if (await readAutomaticAiStop(db)) {
    await parkStoppedImageAsk(db, claim.id, claim.token);
    return;
  }
  const runId = await readImageJobRequester(
    db,
    parseEntityId("imageJob", receiptId),
  );
  const requester = await readImageWorkRequester(db, runId);
  await failCurrentImageAsk(
    db,
    claim.id,
    requester.cancelled ? "requester_cancelled" : "device_unavailable",
    claim.token,
  );
  // A capable device's next pull reopens unavailable cutouts, even after an
  // idle pull found nothing to claim.
  if (!requester.cancelled)
    await markCompanionWorkAvailableAfterCommit(db, "subject_lift");
}

export async function dispatchImageProcessingWakeup(
  db: Database,
  jobId: ImageJobId,
  options: CloudImageDispatchOptions = {},
): Promise<"completed" | "deferred" | "failed" | "skipped"> {
  const claimed = await claimImageProcessingJob(db, {
    jobId,
    kinds: ["identify_image", "describe_image"],
    leaseMs: CLOUD_IMAGE_LEASE_MS,
    expectedAskId: options.runnerClaim?.id ?? options.expectedAskId,
    runnerClaim: options.runnerClaim,
    attemptId: options.attemptId,
  });
  if (!claimed) {
    if (options.runnerClaim)
      await failCurrentImageAsk(
        db,
        options.runnerClaim.id,
        "source_obsolete",
        options.runnerClaim.token,
      );
    return "skipped";
  }
  await options.onClaimed?.(claimed);
  const attempt = { jobId: claimed.id, attemptId: claimed.attemptId };
  const requester = async () => readImageWorkRequester(db, claimed.runId);
  let funding: InferenceFunding | null = null;
  let meteredSent = false;
  const stopped = async () =>
    !(await requester()).memberStarted && !!(await readAutomaticAiStop(db));
  const fence = {
    check: () => assertImageLeaseHeld(db, claimed),
    fence: (client: Database) => assertImageLeaseHeld(client, claimed),
    beforeSend: async () => {
      if (await stopped())
        throw new WorkPausedError("Automatic AI work is stopped");
      const owner = await requester();
      if (owner.cancelled) throw new WorkSupersededError();
      if (
        meteredSent ||
        (funding === "paid" &&
          (!owner.activeRunId || !(await readPaidGrant(db, owner.activeRunId))))
      )
        throw new WorkSupersededError();
      await markExternalAskSent(
        db,
        { id: claimed.id, token: claimed.attemptId },
        claimed.kind === "identify_image"
          ? "workers_ai"
          : funding === "paid"
            ? null
            : funding,
      );
      meteredSent = claimed.kind === "describe_image";
    },
  };
  return withExecutionFence(fence, async () => {
    try {
      const owner = await requester();
      if (owner.cancelled) {
        await failCurrentImageAsk(
          db,
          claimed.id,
          "requester_cancelled",
          claimed.attemptId,
        );
        return "failed";
      }
      if (await stopped())
        throw new WorkPausedError("Automatic AI work is stopped");
      const rendition =
        claimed.originalContentType === "image/avif"
          ? await getVerifiedImageRendition(db, claimed.imageId)
          : null;
      if (claimed.originalContentType === "image/avif" && !rendition)
        throw new UnsupportedImageError(
          "format_unsupported: AVIF has no verified JPEG rendition",
        );
      const model =
        claimed.kind === "identify_image"
          ? IMAGE_IDENTIFICATION_MODEL
          : IMAGE_DESCRIPTION_FEATURE.model;
      const assigned = await assignImageProcessingExecutor(db, {
        ...attempt,
        executor: cloudExecutor(providerFor(model)),
      });
      if (!assigned) return "skipped";
      if (claimed.kind === "identify_image") {
        return (await completeCloudImageIdentification(db, {
          ...attempt,
          imageId: claimed.imageId,
          runId: owner.activeRunId,
        }))
          ? "completed"
          : "skipped";
      }
      funding = options.describe
        ? "openai_credit"
        : await descriptionFunding(db, owner.activeRunId);
      return (await completeCloudImageDescription(
        db,
        {
          ...attempt,
          imageId: claimed.imageId,
          runId: owner.activeRunId,
          funding,
          rendition,
        },
        options.describe,
      ))
        ? "completed"
        : "skipped";
    } catch (error) {
      if (
        findErrorCause(
          error,
          (cause): cause is AskUnknownError => cause instanceof AskUnknownError,
        )
      )
        return "deferred";
      const refusal =
        funding &&
        funding !== "paid" &&
        describeErrorCauses(error).causes.some(({ status, message }) =>
          classifyFundingRefusal({
            status,
            text: message,
            funding: funding ?? "openai_credit",
          }),
        );
      // A definite funding refusal can switch rungs. An uncertain metered send waits for expiry and pricing.
      if (meteredSent && !refusal) return "failed";
      if (
        error instanceof WorkSupersededError ||
        (await requester()).cancelled
      ) {
        await failCurrentImageAsk(
          db,
          claimed.id,
          "requester_cancelled",
          claimed.attemptId,
        );
        return "skipped";
      }
      const diagnostic = safeImageProcessingError(error);
      const paused = findErrorCause(
        error,
        (cause): cause is WorkPausedError => cause instanceof WorkPausedError,
      );
      const deferred = findErrorCause(
        error,
        (cause): cause is WorkDeferredError =>
          cause instanceof WorkDeferredError,
      );
      const rateLimitDelay = aiGatewayRateLimitDelayMs(error);
      if (paused || deferred || refusal || rateLimitDelay !== null) {
        await deferImageProcessingJob(db, {
          ...attempt,
          reason: diagnostic,
          until:
            deferred?.until ??
            new Date(Date.now() + (refusal ? 1_000 : (rateLimitDelay ?? 0))),
          waitReason:
            deferred?.reason ??
            (refusal
              ? "ai_funding_window"
              : paused
                ? "provider_capacity"
                : "rate_limit"),
          waitCause: paused ? "stopped" : deferred?.probe,
        });
        return "deferred";
      }
      const previousFailures = options.runnerClaim?.attempts ?? 0;
      const retryDelay = RETRY_DELAYS_MS[previousFailures];
      const retryable =
        !(error instanceof UnsupportedImageError) &&
        cloudFailureRetryable(error);
      if (retryable && retryDelay !== undefined && options.runnerClaim) {
        await deferImageProcessingJob(db, {
          ...attempt,
          reason: diagnostic,
          spendAttempt: true,
          until: new Date(Date.now() + retryDelay),
          waitReason: "provider_capacity",
        });
        return "failed";
      }
      await completeImageProcessingJob(db, {
        result: {
          ...attempt,
          completedAt: new Date().toISOString(),
          outcome: {
            kind: claimed.kind,
            status: "failed",
            retryable: !options.runnerClaim && retryable,
            reason: diagnostic,
          },
        },
      });
      return "failed";
    }
  });
}

class UnsupportedImageError extends Error {}

/** Both transports mint exactly the same source/output capabilities. */
export async function prepareCompanionImageCommand(
  claimed: NonNullable<Awaited<ReturnType<typeof claimImageProcessingJob>>>,
) {
  if (claimed.kind === "identify_image")
    throw new Error("Image identification is server-only");
  const sourceUrl = await generatePresignedDownloadUrl({
    key: claimed.originalKey,
  });
  const command = {
    jobId: claimed.id,
    attemptId: claimed.attemptId,
    deadline: claimed.leaseExpiresAt.toISOString(),
    source: {
      url: sourceUrl,
      sha256: claimed.sourceContentHash,
      contentType: claimed.originalContentType,
    },
  };
  if (claimed.kind === "describe_image") {
    return imageProcessingCommand.parse({
      ...command,
      kind: "describe_image",
      promptRevision: IMAGE_DESCRIPTION_PROMPT_REVISION,
      resultSchemaRevision: IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
    });
  }
  if (!claimed.derivativeKey)
    throw new Error("Subject-lift lease has no output key");
  const uploadUrl = await generatePresignedUploadUrl({
    key: claimed.derivativeKey,
    contentType: "image/png",
  });
  return imageProcessingCommand.parse({
    ...command,
    kind: "subject_lift",
    output: { key: claimed.derivativeKey, uploadUrl, contentType: "image/png" },
  });
}
