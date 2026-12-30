import { executionWaitReason } from "@cubby/schemas/execution";
import { type ImageJobId } from "@cubby/schemas/identifiers";
import { IMAGE_IDENTIFICATION_MODEL } from "@cubby/schemas/image-identification";
import {
  IMAGE_DESCRIPTION_PROMPT_REVISION,
  IMAGE_DESCRIPTION_RESULT_SCHEMA_REVISION,
  imageProcessingCommand,
} from "@cubby/schemas/image-processing";
import {
  AI_FUNDING_SOURCES,
  FUNDING_SOURCE_IDS,
} from "@cubby/schemas/values/ai/funding";
import { providerFor } from "@cubby/schemas/values/ai/models";

import {
  assertImageLeaseHeld,
  CLOUD_IMAGE_SLOTS,
  claimImageProcessingJob,
  type ClaimedImageProcessingJob,
  completeImageProcessingJob,
  readClaimedImageRequester,
  readCloudImageBacklog,
  recordCloudImageProviderRequest,
  retireCancelledImageProcessingJobs,
  retireObsoleteImageProcessingJobs,
  withImageProcessingTransaction,
} from "~/domains/image-processing/server/repo/image-processing";
import {
  assignImageProcessingExecutor,
  deferImageProcessingJob,
} from "~/domains/image-processing/server/repo/image-processing-history";
import { getVerifiedImageRendition } from "~/domains/image/server/repo/image-identification";
import { describeErrorCauses, findErrorCause } from "~/lib/error-diagnostics";
import { aiBudgetWindow, fundingResumeAt } from "~/server/ai/budget-window";
import {
  classifyFundingRefusal,
  gatewayFundingRefused,
} from "~/server/ai/funding-refusal";
import { readAiFundingSources } from "~/server/ai/funding-sources";
import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import { aiGatewayRateLimitDelayMs } from "~/server/ai/gateway-error";
import type { InferenceFunding } from "~/server/ai/gateway-request";
import { IMAGE_DESCRIPTION_FEATURE } from "~/server/ai/policy/features";
import { getImages } from "~/server/cf-env";
import {
  generatePresignedDownloadUrl,
  generatePresignedUploadUrl,
  PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS,
} from "~/server/clients/s3";
import type { Database } from "~/server/db";
import {
  WorkDeferredError,
  WorkPausedError,
  WorkSupersededError,
} from "~/server/errors/work-errors";
import { createLogger } from "~/server/observability/log";
import { withExecutionFence } from "~/server/workflows/runs/execution";

import { completeCloudImageDescription } from "./cloud-description";
import { completeCloudImageIdentification } from "./cloud-identification";
import { cloudFailureRetryable, safeImageProcessingError } from "./safe-error";

type CloudImageDispatchOptions = {
  describe?: Parameters<typeof completeCloudImageDescription>[2];
  /** Recover only this lapsed attempt. */
  attemptId?: string;
  onClaimed?: (claim: {
    id: ImageJobId;
    attemptId: string;
    leaseExpiresAt: Date;
  }) => Promise<void>;
};

const log = createLogger("cloud-image-drain");

const CLOUD_IMAGE_LEASE_MS = 90_000;
const CLOUD_IMAGE_KINDS = ["identify_image", "describe_image"] as const;

const cloudExecutor = (name: string) => ({
  kind: "cloud" as const,
  deviceId: null,
  name,
  platform: "cloud" as const,
  appVersion: null,
  osVersion: null,
});

async function descriptionFunding(): Promise<InferenceFunding> {
  const now = new Date();
  const sources = await readAiFundingSources({ now });
  const source = FUNDING_SOURCE_IDS.find(
    (id) => sources[id].availability.usable,
  );
  if (source) return AI_FUNDING_SOURCES[source].funding;
  throw new WorkDeferredError(
    "Every image description funding source is unavailable",
    fundingResumeAt(aiBudgetWindow(now).end),
    executionWaitReason.enum.ai_funding_window,
  );
}

/**
 * Claim one cloud `ImageProcessingJob` by its own lease and run it. A job
 * that is not due, already leased, obsolete or over the cloud lease cap is
 * left for a later wakeup and reports `skipped`.
 */
export async function dispatchImageProcessingWakeup(
  db: Database,
  jobId: ImageJobId,
  options: CloudImageDispatchOptions = {},
): Promise<"completed" | "deferred" | "failed" | "skipped"> {
  const claimed = await claimImageProcessingJob(db, {
    jobId,
    kinds: CLOUD_IMAGE_KINDS,
    cloudOrder: "oldest",
    leaseMs: CLOUD_IMAGE_LEASE_MS,
    attemptId: options.attemptId,
  });
  if (!claimed) return "skipped";
  await options.onClaimed?.(claimed);
  return runClaimedCloudImageJob(db, claimed, options.describe);
}

async function runClaimedCloudImageJob(
  db: Database,
  claimed: ClaimedImageProcessingJob,
  describe: CloudImageDispatchOptions["describe"],
): Promise<"completed" | "deferred" | "failed" | "skipped"> {
  const attempt = { jobId: claimed.id, attemptId: claimed.attemptId };
  const requester = () => readClaimedImageRequester(db, claimed);
  let funding: InferenceFunding | null = null;
  let meteredSent = false;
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
      // fence before any provider call leaves, keyed directly by job ID so
      // a token change on the job can never lose the marker.
      await withImageProcessingTransaction(db, async (tx) => {
        await assertImageLeaseHeld(tx, claimed, true);
        await recordCloudImageProviderRequest(tx, {
          jobId: claimed.id,
          attemptId: claimed.attemptId,
          provider: meta?.provider,
        });
      });
      if (claimed.kind === "describe_image" && !workersAi) {
        meteredSent = true;
      }
    },
  };
  return withExecutionFence(fence, async () => {
    try {
      const owner = await requester();
      if (owner.cancelled) {
        await retireCancelledImageProcessingJobs(db, attempt);
        return "skipped";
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
      funding = describe ? "openai_credit" : await descriptionFunding();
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
        describe,
      ))
        ? "completed"
        : "skipped";
    } catch (error) {
      const fundingWait = findErrorCause(
        error,
        (cause): cause is WorkDeferredError =>
          cause instanceof WorkDeferredError &&
          cause.reason === executionWaitReason.enum.ai_funding_window,
      );
      const refusal =
        !anyProviderCallReturned &&
        (fundingWait !== undefined ||
          describeErrorCauses(error).causes.some(
            ({ status, message }) =>
              gatewayFundingRefused(status, message) ||
              (funding === "subscription" &&
                classifyFundingRefusal({
                  status,
                  text: message,
                  funding,
                }) !== null),
          ));
      const configurationStop =
        !anyProviderCallReturned &&
        findErrorCause(
          error,
          (cause): cause is GatewayProviderStopError =>
            cause instanceof GatewayProviderStopError &&
            cause.kind === "configuration",
        ) !== undefined;
      // Never release an attempt whose provider call returned (including a
      // partly successful identification or adoption failure after a paid
      // result), nor a metered describe send without a definite funding or
      // configuration refusal.
      if (
        meteredSent
          ? anyProviderCallReturned || (!refusal && !configurationStop)
          : anyProviderCallReturned
      )
        return "failed";
      if ((await requester()).cancelled) {
        await retireCancelledImageProcessingJobs(db, attempt);
        return "skipped";
      }
      if (error instanceof WorkSupersededError) return "skipped";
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
        const lastFunding =
          AI_FUNDING_SOURCES[FUNDING_SOURCE_IDS.at(-1)!].funding;
        const until =
          fundingWait?.until ??
          deferred?.until ??
          (refusal
            ? funding && funding !== lastFunding
              ? new Date(Date.now() + 1_000)
              : fundingResumeAt()
            : new Date(Date.now() + (rateLimitDelay ?? 0)));
        await deferImageProcessingJob(db, {
          ...attempt,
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
      const retryable =
        !(error instanceof UnsupportedImageError) &&
        cloudFailureRetryable(error);
      await completeImageProcessingJob(db, {
        result: {
          ...attempt,
          completedAt: new Date().toISOString(),
          outcome: {
            kind: claimed.kind,
            status: "failed",
            retryable,
            reason: diagnostic,
          },
        },
      });
      return "failed";
    }
  });
}

/** Jobs one drain runs at once. Two drains fill `CLOUD_IMAGE_SLOTS`. */
export const CLOUD_DRAIN_LANES = 2;
/** One claim in this many takes the oldest work, so optional jobs keep moving. */
const CLOUD_OLDEST_CLAIM_EVERY = 4;
/** Stop claiming here, so the drain ends well inside the queue's time limit. */
const CLOUD_DRAIN_CLAIM_MS = 60_000;
/** Past the lease of a job claimed now, in case its Worker dies. */
const CLOUD_DRAIN_RECHECK_MS = CLOUD_IMAGE_LEASE_MS + 5_000;
/** A job due later than this waits for the next cron. */
const CLOUD_DRAIN_RETRY_HORIZON_MS = 10 * 60_000;
const CLAIM_CONTENTION_TRIES = 3;

/**
 * Run due cloud jobs in rolling lanes, each job under its own lease, and wake
 * another drain only for work this one leaves. A wake that finds nothing due,
 * or too few free slots for a whole drain, ends without waking anything: each
 * drain holding a slot already has a recheck queued for after its last lease.
 */
export async function dispatchDueCloudImageJobs(
  db: Database,
  options: {
    wake: (delaySeconds: number) => Promise<unknown>;
    describe?: CloudImageDispatchOptions["describe"];
  },
): Promise<number> {
  const roomForDrain = (backlog: { due: number; live: number }) =>
    backlog.due > 0 && backlog.live + CLOUD_DRAIN_LANES <= CLOUD_IMAGE_SLOTS;
  await retireCancelledImageProcessingJobs(db, { lane: "cloud" });
  // No claim can take a job whose source changed, so settle those first.
  await retireObsoleteImageProcessingJobs(db, { limit: 100, lane: "cloud" });
  if (!roomForDrain(await readCloudImageBacklog(db))) return 0;

  const claimUntil = Date.now() + CLOUD_DRAIN_CLAIM_MS;
  let ran = 0;
  let deferred = false;
  let progressed = false;
  let recheckAt = 0;
  let recheck: Promise<unknown> | undefined;
  // A random start keeps the ratio even across drains too short to reach a
  // fixed turn.
  let turn = Math.floor(Math.random() * CLOUD_OLDEST_CLAIM_EVERY);

  /**
   * Queue a recheck that outlasts the next lease before taking it, so a Worker
   * that dies at any point leaves a wake behind. Rechecks share minute marks,
   * so waiting chains meet and the slot check ends the extras.
   */
  const coverNextLease = async () => {
    const now = Date.now();
    if (now + CLOUD_DRAIN_RECHECK_MS <= recheckAt) return recheck;
    recheckAt = Math.ceil((now + CLOUD_DRAIN_RECHECK_MS) / 60_000) * 60_000;
    recheck = options.wake(Math.ceil((recheckAt - now) / 1_000));
    return recheck;
  };

  /** Once a provider answers, fill the other slots. */
  const onFirstCompletion = async () => {
    if (progressed) return;
    progressed = true;
    if (roomForDrain(await readCloudImageBacklog(db))) await options.wake(0);
  };

  const lane = async () => {
    let misses = 0;
    let deferrals = 0;
    while (Date.now() < claimUntil) {
      await coverNextLease();
      const claimed = await claimImageProcessingJob(db, {
        kinds: CLOUD_IMAGE_KINDS,
        leaseMs: CLOUD_IMAGE_LEASE_MS,
        cloudOrder:
          turn++ % CLOUD_OLDEST_CLAIM_EVERY === 0 ? "oldest" : "run_first",
      });
      if (!claimed) {
        // Another claim's row lock, or a spent job it just settled, can hide
        // work that is still due.
        const { due, live } = await readCloudImageBacklog(db);
        misses += 1;
        if (
          !due ||
          live >= CLOUD_IMAGE_SLOTS ||
          misses >= CLAIM_CONTENTION_TRIES
        )
          return;
        continue;
      }
      misses = 0;
      ran += 1;
      try {
        const outcome = await runClaimedCloudImageJob(
          db,
          claimed,
          options.describe,
        );
        deferrals = outcome === "deferred" ? deferrals + 1 : 0;
        if (outcome === "completed") await onFirstCompletion();
      } catch (error) {
        // The lease lapses and the job is reclaimed; the lane moves on.
        log.warn("cloud_image_job_errored", {
          jobId: claimed.id,
          error: safeImageProcessingError(error),
        });
      }
      // One refusal moves the next job to another funding source; a second in
      // a row means the provider is limited or paused.
      if (deferrals >= 2) {
        deferred = true;
        return;
      }
    }
  };
  const lanes = await Promise.allSettled(
    Array.from({ length: CLOUD_DRAIN_LANES }, lane),
  );
  const broken = lanes.find((result) => result.status === "rejected");
  if (broken) {
    if (ran === 0) throw broken.reason;
    log.warn("cloud_image_lane_stopped", {
      error: safeImageProcessingError(broken.reason),
    });
  }
  if (ran === 0) return 0;

  const backlog = await readCloudImageBacklog(db);
  if (backlog.due > 0) {
    // After a deferral, the queued recheck is the back-off.
    if (!deferred && roomForDrain(backlog)) await options.wake(0);
  } else if (backlog.nextDueAt) {
    const waitMs = backlog.nextDueAt.getTime() - Date.now();
    if (waitMs <= CLOUD_DRAIN_RETRY_HORIZON_MS)
      await options.wake(Math.max(1, Math.ceil(waitMs / 1_000)));
  }
  return ran;
}

class UnsupportedImageError extends Error {}

/** Both transports mint exactly the same source/output capabilities. */
export async function prepareCompanionImageCommand(
  claimed: ClaimedImageProcessingJob,
) {
  if (claimed.kind === "identify_image")
    throw new Error("Image identification is server-only");
  // Heartbeats extend the lease but cannot extend these URLs, so they last long
  // enough for a slow phone that first has to prepare the lift model. Each
  // attempt has its own output key, and an abandoned key is kept past this
  // expiry before cleanup, so a late upload never reaches a newer attempt.
  const expiresIn = PRESIGNED_URL_DEFAULT_EXPIRY_SECONDS;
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
