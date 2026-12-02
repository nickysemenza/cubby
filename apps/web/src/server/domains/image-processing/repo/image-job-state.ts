import {
  executionWaitReason,
  type WorkWaitingOn,
} from "@cubby/schemas/execution";
import {
  imageProcessingJobState,
  type ImageProcessingJobState,
} from "@cubby/schemas/image-processing";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";

import { imageProcessingJob } from "~/server/db/image-processing-schema";
import {
  classifyWaiting,
  classifyWaitingSql,
} from "~/server/domains/image-processing/repo/waiting-classifier";

const STATE = imageProcessingJobState.enum;

const column = (alias: string, name: string) =>
  sql`${sql.identifier(alias)}.${sql.identifier(name)}`;
const at = (now: Date) => sql`${now.toISOString()}::timestamp`;

/** Read the outcome and the current Ask's live claim together. */
export const imageJobDisplayStateSql = (alias = "ImageProcessingJob") => {
  const c = (name: string) => column(alias, name);
  return sql<ImageProcessingJobState>`(CASE
  WHEN ${c("state")} <> ${STATE.pending} THEN ${c("state")}
  WHEN EXISTS (SELECT 1 FROM "Ask" a WHERE a.id = ${c("askId")}
    AND a."claimToken" IS NOT NULL AND a."claimDeadline" > now() AND a."cancelledAt" IS NULL)
    THEN ${STATE.leased}
  ELSE ${STATE.pending} END)`;
};

/** Open work an executor may take now: due, or holding a lapsed lease. */
export const imageJobClaimable = () =>
  and(
    eq(imageProcessingJob.state, STATE.pending),
    or(
      and(
        isNull(imageProcessingJob.leaseUntil),
        lte(imageProcessingJob.runAt, sql`clock_timestamp()`),
      ),
      lte(imageProcessingJob.leaseUntil, sql`clock_timestamp()`),
    ),
  );

/** Open rows by what they wait on, for Run rollups over many rows. */
export const imageJobWaitingOnReasonSql = (alias: string, now: Date) => {
  const c = (name: string) => column(alias, name);
  return classifyWaitingSql({
    leased: sql`${c("leaseUntil")} > ${at(now)}`,
    waitReason: c("waitReason"),
    later: sql`${c("runAt")} > ${at(now)}`,
    deviceLane: sql`${c("lane")} = ${"device"}`,
  });
};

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
        expired: leaseUntil.getTime() <= now.getTime(),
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
