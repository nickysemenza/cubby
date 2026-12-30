import {
  executionWaitReason,
  type WorkWaitingOn,
} from "@cubby/schemas/execution";
import type { ImageJobId } from "@cubby/schemas/identifiers";
import {
  imageProcessingJobState,
  type ImageProcessingJobState,
} from "@cubby/schemas/image-processing";
import { and, eq, lte, or, sql } from "drizzle-orm";

import { classifyWaiting } from "~/domains/image-processing/server/repo/waiting-classifier";
import { notDeleted } from "~/server/db/helpers/predicates";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import { image } from "~/server/db/schema";

const STATE = imageProcessingJobState.enum;

const column = (alias: string, name: string) =>
  sql`${sql.identifier(alias)}.${sql.identifier(name)}`;

/** Read the outcome and the row's live lease together. */
export const imageJobDisplayStateSql = (alias = "ImageProcessingJob") => {
  const c = (name: string) => column(alias, name);
  return sql<ImageProcessingJobState>`(CASE
  WHEN ${c("state")} <> ${STATE.pending} THEN ${c("state")}
  WHEN ${c("leaseUntil")} > now() THEN ${STATE.leased}
  ELSE ${STATE.pending} END)`;
};

/** Commands refer to the job by its id; in-flight legacy commands carry its retired Ask id. */
export const imageJobReference = (id: ImageJobId) =>
  or(eq(imageProcessingJob.id, id), eq(imageProcessingJob.askId, id));

/** The uploaded original a job was queued for, unchanged since. */
export const claimableImageSource = () =>
  and(
    eq(image.id, imageProcessingJob.imageId),
    notDeleted(image),
    eq(image.status, "UPLOADED"),
    eq(image.sha256, imageProcessingJob.sourceContentHash),
  );

/** A lapsed lease takes precedence over the original due time. */
export const imageJobDueAt = () =>
  sql`coalesce(${imageProcessingJob.leaseUntil}, ${imageProcessingJob.runAt})`;

/** Open work an executor may take now: due, or holding a lapsed lease. */
export const imageJobClaimable = () =>
  and(
    eq(imageProcessingJob.state, STATE.pending),
    lte(imageJobDueAt(), sql`clock_timestamp()`),
  );

/** What one open row waits on, in the shape every waiting-on surface reads. */
export function imageJobWaitingOn(
  row: Pick<
    typeof imageProcessingJob.$inferSelect,
    "lane" | "runAt" | "leaseUntil" | "failures" | "waitReason" | "lastError"
  >,
  now: Date,
  executor: { name: string | null; deviceId: string | null } | null = null,
): WorkWaitingOn {
  const lane = row.lane === "device" ? "apple_device" : "frontier_ai";
  const device = { reason: "waiting_device", lane: "apple_device" } as const;
  const reason = classifyWaiting({
    leased: (row.leaseUntil?.getTime() ?? 0) > now.getTime(),
    waitReason: row.waitReason,
    later: row.runAt.getTime() > now.getTime(),
    deviceLane: row.lane === "device",
  });
  switch (reason) {
    case "leased": {
      const leaseUntil = row.leaseUntil ?? now;
      return {
        reason: "leased",
        lane,
        executor:
          executor?.name ?? (row.lane === "cloud" ? "Cubby server" : null),
        executorDeviceId: executor?.deviceId ?? null,
        leasedAt: null,
        leaseExpiresAt: leaseUntil.toISOString(),
        expired: false,
      };
    }
    case "waiting_funding":
      return { reason, lane, until: row.runAt.toISOString() };
    case "waiting_device":
      return device;
    case "blocked":
      return { reason, lane, by: "An Apple device preparing its input" };
    case "backing_off":
      return {
        reason,
        lane,
        until: row.runAt.toISOString(),
        attempts: row.failures,
        lastError: row.lastError,
        cause:
          row.waitReason === executionWaitReason.enum.rate_limit ||
          row.waitReason === executionWaitReason.enum.provider_capacity
            ? row.waitReason
            : null,
      };
    default:
      return { reason: "due", lane };
  }
}
