import type { ImageJobId } from "@cubby/schemas/identifiers";
import { eq, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { imageProcessingJob } from "~/server/db/image-processing-schema";

/** A row's execution columns, read as its lifecycle state for test assertions. */
export async function readImageExecutions(db: Database, jobId: string) {
  const rows = await getDb(db)
    .select()
    .from(imageProcessingJob)
    .where(eq(imageProcessingJob.id, jobId as ImageJobId));
  return rows.map((row) => ({
    kind: row.lane,
    state:
      row.state !== "pending"
        ? ("completed" as const)
        : row.leaseUntil
          ? ("running" as const)
          : row.failures > 0 && !row.waitReason
            ? ("retry_wait" as const)
            : ("queued" as const),
    attempts: row.failures,
    availableAt: row.runAt,
    leaseToken: row.leaseUntil ? row.attemptId : null,
    leaseExpiresAt: row.leaseUntil,
    waitReason: row.waitReason,
    error: row.lastError,
  }));
}

/** Put a row's execution columns where an earlier claim or failure would have left them. */
export const updateImageExecution = async (
  db: Database,
  jobId: string,
  set: {
    attemptId?: string;
    runAt?: Date | SQL;
    leaseUntil?: Date | null;
    failures?: number;
    waitReason?: typeof imageProcessingJob.$inferInsert.waitReason;
  },
) => {
  await getDb(db)
    .update(imageProcessingJob)
    .set(set)
    .where(eq(imageProcessingJob.id, jobId as ImageJobId));
};

/** Synthetic historical receipts use the same append path as production. */
export async function seedImageExecutionReceipts(
  db: Database,
  rows:
    | Array<
        { id: string; jobId: string } & Partial<
          Omit<
            import("~/server/domains/image-processing/repo/execution-receipts").ImageExecutionReceipt,
            "id" | "jobId" | "startedAt" | "completedAt"
          >
        > & { startedAt?: Date; completedAt?: Date }
      >
    | ({ id: string; jobId: string } & Partial<
        Omit<
          import("~/server/domains/image-processing/repo/execution-receipts").ImageExecutionReceipt,
          "id" | "jobId" | "startedAt" | "completedAt"
        >
      > & { startedAt?: Date; completedAt?: Date }),
) {
  const { appendExecutionReceipt } =
    await import("../repo/execution-receipt-write");
  const saved = [];
  for (const { id, jobId, startedAt, completedAt, ...patch } of Array.isArray(
    rows,
  )
    ? rows
    : [rows])
    saved.push(
      await appendExecutionReceipt(db, {
        id,
        jobId,
        patch: {
          ...patch,
          ...(startedAt ? { startedAt: startedAt.toISOString() } : {}),
          ...(completedAt ? { completedAt: completedAt.toISOString() } : {}),
        },
      }),
    );
  return saved;
}

/** A synthetic executor explicitly confirms it stopped, permitting a replacement claim. */
export async function releaseImageFixture(
  db: Database,
  jobId: string,
): Promise<void> {
  const { parseEntityId } = await import("@cubby/schemas/identifiers");
  const { releaseImageProcessingLease } =
    await import("../repo/image-processing");
  const [job] = await getDb(db)
    .select()
    .from(imageProcessingJob)
    .where(eq(imageProcessingJob.id, parseEntityId("imageJob", jobId)));
  if (!job?.attemptId) throw new Error("Expected a held synthetic image claim");
  await releaseImageProcessingLease(db, {
    jobId: job.id,
    attemptId: job.attemptId,
    reason: "Synthetic executor stopped",
    event: "execution.released",
  });
}
