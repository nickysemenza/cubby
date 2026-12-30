import { and, eq, sql } from "drizzle-orm";

import { getExecutionCtx } from "~/server/cf-env";
import type { Database, DrizzleTransaction } from "~/server/db";
import { getDb, runAfterCommit } from "~/server/db/helpers/core";
import { imageProcessingJob } from "~/server/db/image-processing-schema";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { companionDoorbell } from "./companion-doorbell";
import { imageJobDueAt } from "./image-job-state";

const log = createLogger("image-processing");

/**
 * Ring every connected companion now and return how many the doorbell
 * reached; a missing binding or no open socket reaches none (0). A doorbell
 * RPC failure throws: it is not the same as reaching nobody.
 */
async function ringImageProcessingCompanionsOrThrow(): Promise<number> {
  return (await companionDoorbell()?.ring()) ?? 0;
}

/** Best-effort ring for paths with another wake behind them; failures are logged. */
async function ringImageProcessingCompanions(): Promise<number> {
  try {
    return await ringImageProcessingCompanionsOrThrow();
  } catch (error) {
    // A lost ring only delays work: a drained kind reads PostgreSQL again
    // once its drain expires, and a companion pulls on its next connect.
    log.warn("companion ring failed", { error });
    return 0;
  }
}

const ringing = new WeakSet<object>();

/**
 * Ring companions once after the enqueuing transaction commits. Device work
 * is parked for device pulls; the server never polls it.
 */
export async function ringImageProcessingCompanionsAfterCommit(
  db: Database | DrizzleTransaction,
) {
  if (ringing.has(db)) return;
  ringing.add(db);
  await runAfterCommit(db, async () => {
    const ring = ringImageProcessingCompanions();
    const ctx = getExecutionCtx();
    if (ctx) ctx.waitUntil(ring);
    else await ring;
  });
}

/**
 * Ring when parked device work comes due while every device idles: its backoff
 * ends or its lease lapses. A Queue-delayed wake carries the ring; work due past
 * that delay and any lost message wait for the drained kind to expire instead.
 */
export async function ringDeviceWorkAt(
  db: Database | DrizzleTransaction,
  at: Date,
) {
  await runAfterCommit(db, async () => {
    const delaySeconds = Math.max(
      1,
      Math.ceil((at.getTime() - Date.now()) / 1000),
    );
    await enqueueBackgroundJob(
      { version: BACKGROUND_JOB_MESSAGE_VERSION, kind: "device_ring" },
      { delaySeconds },
    );
  });
}

/** Ring only when parked work is claimable. A doorbell failure throws, so delivery retries. */
export async function ringDueDeviceWork(db: Database): Promise<void> {
  const instant = sql`${new Date().toISOString()}::timestamp`;
  const [due] = await getDb(db)
    .select({ id: imageProcessingJob.id })
    .from(imageProcessingJob)
    .where(
      and(
        eq(imageProcessingJob.state, "pending"),
        eq(imageProcessingJob.lane, "device"),
        sql`${imageJobDueAt()} <= ${instant}`,
      ),
    )
    .limit(1);
  if (due) await ringImageProcessingCompanionsOrThrow();
}
