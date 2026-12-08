import { executionWaitReason } from "@cubby/schemas/execution";
import { type ImageJobId } from "@cubby/schemas/identifiers";
import { IMAGE_IDENTIFICATION_MODEL } from "@cubby/schemas/image-identification";
import {
  IMAGE_DESCRIPTION_PROMPT_REVISION,
  IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
  imageProcessingCommand,
} from "@cubby/schemas/image-processing";
import {
  classifyFundingRefusal,
  paidFundingRefusal,
} from "@cubby/shared/ai/funding-refusal";
import type { InferenceFunding } from "@cubby/shared/ai/gateway-request";
import { providerFor } from "@cubby/shared/ai/models";

import { describeErrorCauses, findErrorCause } from "~/lib/error-diagnostics";
import { fundingResumeAt } from "~/server/ai/budget-window";
import { readAiFundingStatus } from "~/server/ai/funding";
import { aiGatewayRateLimitDelayMs } from "~/server/ai/gateway-error";
import { IMAGE_DESCRIPTION_FEATURE } from "~/server/ai/policy/features";
import { getImages } from "~/server/cf-env";
import {
  generatePresignedDownloadUrl,
  generatePresignedUploadUrl,
  PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS,
} from "~/server/clients/s3";
import type { Database } from "~/server/db";
import {
  assertImageLeaseHeld,
  claimImageProcessingJob,
  completeImageProcessingJob,
  failCurrentImageAsk,
  recordCloudImageProviderRequest,
  withImageProcessingTransaction,
} from "~/server/domains/image-processing/repo/image-processing";
import {
  assignImageProcessingExecutor,
  deferImageProcessingJob,
} from "~/server/domains/image-processing/repo/image-processing-history";
import { getVerifiedImageRendition } from "~/server/domains/image/repo/image-identification";
import { readImageWorkRequester } from "~/server/domains/run/repo/execution-context";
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
  wakeVersion?: number;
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

async function descriptionFunding(db: Database): Promise<InferenceFunding> {
  const status = await readAiFundingStatus(db);
  if (status.openaiCredit.availability.usable) return "openai_credit";
  if (status.credit.availability.usable) return "subscriber_credit";
  if (status.plan.availability.usable) return "subscription";
  if (status.paid.availability.usable) return "paid";
  throw new WorkDeferredError(
    "Every image description funding source is unavailable",
    fundingResumeAt(status.windowEnd),
    executionWaitReason.enum.ai_funding_window,
  );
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
  let providerRequested = false;
  let anyProviderCallReturned = false;
  const fence = {
    check: () => assertImageLeaseHeld(db, claimed),
    fence: (client: Database) => assertImageLeaseHeld(client, claimed),
    beforeSend: async (meta?: { provider?: string }) => {
      const owner = await requester();
      if (owner.cancelled) throw new WorkSupersededError();
      const workersAi = meta?.provider === "workers-ai";
      if (!workersAi && meteredSent) throw new WorkSupersededError();
      // Record the per-attempt-token request marker atomically with the send
      // fence before any provider call leaves, keyed directly by receiptId so
      // a token change on the job can never lose the marker.
      // When `markExternalAskSent` settles an unavailable pinned route to
      // `unknown` and throws `AskUnknownError`, let that transaction commit
      // without writing a provider-request marker, then rethrow.
      const unavailableRoute = await withImageProcessingTransaction(
        db,
        async (tx): Promise<AskUnknownError | null> => {
          if (claimed.kind === "describe_image" && workersAi) {
            await assertImageLeaseHeld(tx, claimed);
          } else {
            try {
              await markExternalAskSent(
                tx,
                { id: claimed.id, token: claimed.attemptId },
                claimed.kind === "identify_image"
                  ? "workers_ai"
                  : funding === "paid"
                    ? null
                    : funding,
              );
            } catch (error) {
              if (error instanceof AskUnknownError) return error;
              throw error;
            }
          }
          await recordCloudImageProviderRequest(tx, {
            receiptId: claimed.receiptId,
            attemptId: claimed.attemptId,
            provider: meta?.provider,
          });
          return null;
        },
      );
      if (unavailableRoute) throw unavailableRoute;
      providerRequested = true;
      if (claimed.kind === "describe_image" && !workersAi) {
        meteredSent = true;
      }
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
      const rendition =
        claimed.originalContentType === "image/avif"
          ? await getVerifiedImageRendition(db, claimed.imageId)
          : null;
      if (
        claimed.originalContentType === "image/avif" &&
        !rendition &&
        !getImages()
      )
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
          onProviderResult: () => {
            anyProviderCallReturned = true;
          },
        }))
          ? "completed"
          : "skipped";
      }
      funding = options.describe
        ? "openai_credit"
        : await descriptionFunding(db);
      return (await completeCloudImageDescription(
        db,
        {
          ...attempt,
          imageId: claimed.imageId,
          runId: owner.activeRunId,
          funding,
          rendition,
          onProviderResult: () => {
            anyProviderCallReturned = true;
          },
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
      const fundingWait = findErrorCause(
        error,
        (cause): cause is WorkDeferredError =>
          cause instanceof WorkDeferredError &&
          cause.reason === executionWaitReason.enum.ai_funding_window,
      );
      const refusal =
        !anyProviderCallReturned &&
        (fundingWait !== undefined ||
          describeErrorCauses(error).causes.some(({ status, message }) =>
            Boolean(
              status === 402 ||
              paidFundingRefusal(message) ||
              (funding &&
                funding !== "paid" &&
                classifyFundingRefusal({
                  status,
                  text: message,
                  funding,
                })) ||
              classifyFundingRefusal({
                status,
                text: message,
                funding: "openai_credit",
              }) ||
              classifyFundingRefusal({
                status,
                text: message,
                funding: "subscriber_credit",
              }),
            ),
          ));
      // Never release an attempt whose provider call returned (including a
      // partly successful identification or adoption failure after a paid
      // result), nor an uncertain send without a definite funding refusal.
      if (anyProviderCallReturned || (providerRequested && !refusal))
        return "failed";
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
        const until =
          fundingWait?.until ??
          deferred?.until ??
          (refusal
            ? funding && funding !== "paid"
              ? new Date(Date.now() + 1_000)
              : fundingResumeAt()
            : new Date(Date.now() + (rateLimitDelay ?? 0)));
        await deferImageProcessingJob(db, {
          ...attempt,
          wakeVersion: claimed.askWakeVersion,
          reason: diagnostic,
          until,
          waitReason:
            fundingWait?.reason ??
            (refusal
              ? "ai_funding_window"
              : (deferred?.reason ??
                (paused ? "provider_capacity" : "rate_limit"))),
          waitCause: refusal ? undefined : deferred?.probe,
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
          wakeVersion: claimed.askWakeVersion,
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
  // Bound companion grants by the attempt lease (never exceeding default cap).
  const leaseSecondsRemaining = Math.max(
    1,
    Math.ceil((claimed.leaseExpiresAt.getTime() - Date.now()) / 1000),
  );
  const expiresIn = Math.min(
    PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS,
    leaseSecondsRemaining,
  );
  const sourceUrl = await generatePresignedDownloadUrl({
    key: claimed.originalKey,
    expiresIn,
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
    expiresIn,
  });
  return imageProcessingCommand.parse({
    ...command,
    kind: "subject_lift",
    output: { key: claimed.derivativeKey, uploadUrl, contentType: "image/png" },
  });
}
