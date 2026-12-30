import type { ImageId, ImageJobId, RunId } from "@cubby/schemas/identifiers";
import { eq, type SQL } from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import {
  imageDerivative,
  imageProcessingJob,
} from "~/server/db/image-processing-schema";

import { projectImageExecutionReceipts } from "../repo/execution-receipts";
import { IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION } from "../repo/processor-policy";

/** Test-only population probe for claims that must create no unexpected receipts. */
export const imageExecutionReceipts = projectImageExecutionReceipts(undefined);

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
    attempts: row.attempts,
    failures: row.failures,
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

type ExecutionReceiptSeed = {
  id: string;
  jobId: string;
  startedAt?: Date;
  completedAt?: Date;
} & Partial<
  Omit<
    import("~/domains/image-processing/server/repo/execution-receipts").ImageExecutionReceipt,
    "id" | "jobId" | "startedAt" | "completedAt"
  >
>;

/** Synthetic historical receipts use the same append path as production. */
export async function seedImageExecutionReceipts(
  db: Database,
  rows: ExecutionReceiptSeed | ExecutionReceiptSeed[],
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

/** Preseed a derivative only for tests that inspect or mutate it before any claim. */
export async function seedSubjectLiftWithDerivative(
  db: Database,
  input: {
    imageId: ImageId;
    sourceContentHash: string;
    key: string;
    runId?: RunId;
  },
) {
  const { createImageProcessingJob } = await import("../repo/image-processing");
  return withTransactionDatabase(db, async (txDb) => {
    const tx = getDb(txDb);
    const processorRevision = IMAGE_SUBJECT_LIFT_PROCESSOR_REVISION;
    const [derivative] = await tx
      .insert(imageDerivative)
      .values({
        imageId: input.imageId,
        purpose: "transparent",
        status: "pending",
        key: input.key,
        sourceContentHash: input.sourceContentHash,
        processorRevision,
      })
      .returning({ id: imageDerivative.id });
    if (!derivative) throw new Error("Missing synthetic lift derivative");
    const jobId = await createImageProcessingJob(txDb, {
      imageId: input.imageId,
      derivativeId: derivative.id,
      kind: "subject_lift",
      sourceContentHash: input.sourceContentHash,
      processorRevision,
      runId: input.runId,
    });
    if (!jobId) throw new Error("Missing synthetic lift job");
    return { derivativeId: derivative.id, jobId };
  });
}
