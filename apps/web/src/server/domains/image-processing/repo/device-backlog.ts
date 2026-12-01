import { ImageStatus } from "@cubby/schemas/image";
import { imageProcessingJobState } from "@cubby/schemas/image-processing";
import { sql } from "drizzle-orm";

import type { DeviceBacklog } from "~/contracts/image-backlog.contract";
import type { Database } from "~/server/db";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { imageExecutionReceipts } from "~/server/domains/image-processing/repo/execution-receipts";

/** Claims and working devices are counted over this recent window. */
const WINDOW_MINUTES = 10;

/** A completed current job is the accepted final answer; a device hand-off
 * that only normalized a cloud input leaves the job pending. */
export async function pausedImageAdmission(db: Database, now = new Date()) {
  const at = sql`${now.toISOString()}::timestamp`;
  const rows = await repositoryQueries(db).execute<{
    lane: "cloud" | "device";
  }>(sql`
    SELECT lane FROM (VALUES (${"cloud"}), (${"device"})) lanes(lane)
    WHERE EXISTS (SELECT 1 FROM "ImageProcessingJob" j
      WHERE j.lane = lanes.lane AND j.state = ${imageProcessingJobState.enum.pending} AND ${notDeleted("j")})
    AND NOT EXISTS (SELECT 1 FROM "ImageProcessingJob" j JOIN "Image" i ON i.id = j."imageId"
      WHERE j.lane = lanes.lane AND j.state = ${imageProcessingJobState.enum.ready} AND j.result->>'status' = ${"completed"}
        AND j."completedAt" > ${at} - ${WINDOW_MINUTES} * interval '1 minute' AND j."completedAt" <= ${at}
        AND ${notDeleted("j")} AND ${notDeleted("i")} AND i.status = ${ImageStatus.enum.UPLOADED} AND i.sha256 = j."sourceContentHash")`);
  return rows.rows.map(({ lane }) => ({
    lane,
    reason: `Pending ${lane} image jobs have had no completions in ${WINDOW_MINUTES} minutes.`,
  }));
}

/**
 * Parked Apple-device work at a glance: how many rows wait, how many Runs
 * they hold up, which devices worked the lane recently and the ETA at that
 * pace. Every device attempt started in the window is a claim, reclaims
 * included, and a device counts as working when it started one. ETA uses
 * accepted successful completions for current image sources, not claims or
 * intermediate normalization; `Device.lastSeenAt` only moves on hello, so it
 * cannot say who is pulling. The wire shape is the Apple client's: keep it.
 */
export async function readDeviceBacklog(
  db: Database,
  now = new Date(),
): Promise<DeviceBacklog> {
  const at = sql`${now.toISOString()}::timestamp`;
  const windowStart = sql`${at} - ${WINDOW_MINUTES} * interval '1 minute'`;
  const result = await repositoryQueries(db).execute<{
    waiting: number;
    runs: number;
    claims: number;
    devices: number;
    completions: number;
  }>(sql`
    SELECT
      (SELECT count(*)::int FROM "ImageProcessingJob" p
        WHERE p.state = ${"pending"} AND p.lane = ${"device"}
          AND coalesce(p."leaseUntil", p."runAt") <= ${at}) AS waiting,
      (SELECT count(DISTINCT p."runId")::int FROM "ImageProcessingJob" p
        WHERE p.state = ${"pending"} AND p.lane = ${"device"}
          AND p."runId" IS NOT NULL) AS runs,
      device_attempts.claims, device_attempts.devices,
      (SELECT count(DISTINCT a."jobId")::int
        FROM (SELECT * FROM ${imageExecutionReceipts}) a
        JOIN "ImageProcessingJob" p ON p.id = a."jobId"
        JOIN "Image" i ON i.id = p."imageId"
        WHERE a.executor->>${"kind"} = ${"device"}
          AND a.state = ${"ready"}
          AND a.result->>${"status"} = ${"completed"}
          AND a."completedAt" > ${windowStart} AND a."completedAt" <= ${at}
          AND p.state = ${"ready"} AND ${notDeleted("p")}
          AND ${notDeleted("i")} AND i.status = ${"UPLOADED"}
          AND i.sha256 = p."sourceContentHash") AS completions
    FROM (SELECT count(*)::int AS claims,
        count(DISTINCT a.executor->>${"deviceId"})::int AS devices
      FROM (SELECT * FROM ${imageExecutionReceipts}) a
      WHERE a.executor->>${"kind"} = ${"device"}
        AND a."startedAt" > ${windowStart}) device_attempts`);
  const row = result.rows[0] ?? {
    waiting: 0,
    runs: 0,
    claims: 0,
    devices: 0,
    completions: 0,
  };
  const claimsPerMinute = row.claims / WINDOW_MINUTES;
  const completionsPerMinute = row.completions / WINDOW_MINUTES;
  return {
    waiting: row.waiting,
    runsWaiting: row.runs,
    workingDevices: row.devices,
    claimsPerMinute,
    etaSeconds:
      row.waiting > 0 && completionsPerMinute > 0
        ? Math.round((row.waiting / completionsPerMinute) * 60)
        : null,
  };
}
