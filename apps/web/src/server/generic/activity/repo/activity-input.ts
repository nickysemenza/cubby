import { and, eq, isNotNull, sql } from "drizzle-orm";

import type { AiChatRequest } from "~/server/ai/policy/feature-identity";
import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  imageProcessingJob,
  imageProcessingOrphan,
} from "~/server/db/image-processing-schema";
import { image } from "~/server/db/schema";
import { appendExecutionReceipt } from "~/server/domains/image-processing/repo/execution-receipt-write";
import { latestImageExecutionReceipt } from "~/server/domains/image-processing/repo/execution-receipts";
import { releaseParkedProbes } from "~/server/kernel/claim";

export async function recordImageDescriptionInput(
  db: Database,
  input: {
    attemptId: string;
    sourceHash: string;
    sourceKey: string;
    fingerprint: string;
    provider: string;
    model: string;
    promptRevision: number;
    schemaRevision: number;
    normalizationRevision: number;
    request: Pick<AiChatRequest, "systemPrompts" | "messages">;
    cached: boolean;
    renditionKey?: string;
    renditionHash?: string;
  },
) {
  const { attemptId, request, ...metadata } = input;
  const userPrompt = request.messages
    .flatMap(({ content }) =>
      typeof content === "string"
        ? [content]
        : content.flatMap((part) =>
            part.type === "text" ? [part.content] : [],
          ),
    )
    .join("\n");
  const receipt = latestImageExecutionReceipt(imageProcessingJob.id, attemptId);
  const [current] = await getDb(db)
    .select({ jobId: imageProcessingJob.id })
    .from(imageProcessingJob)
    .innerJoinLateral(receipt, sql`true`)
    .where(eq(imageProcessingJob.attemptId, attemptId));
  if (current) {
    await appendExecutionReceipt(db, {
      id: attemptId,
      jobId: current.jobId,
      patch: {
        diagnostics: {
          ...metadata,
          systemPrompts: request.systemPrompts,
          userPrompt,
          inputAvailability: input.renditionKey
            ? "recorded"
            : input.cached
              ? "historical input unavailable"
              : "input not yet recorded",
        },
      },
    });
    if (input.renditionKey && input.renditionHash)
      await releaseParkedProbes(db, ["rendition"], input.sourceHash);
  }
}

/** Register the output before PUT; image deletion retains the key for late cleanup. */
export async function reserveImageAnalysisInput(
  db: Database,
  attemptId: string,
  key: string,
  expectedInputKey?: string,
) {
  return withTransaction(db, async (tx) => {
    const receipt = latestImageExecutionReceipt(
      imageProcessingJob.id,
      attemptId,
    );
    const [attempt] = await tx
      .select({ jobId: imageProcessingJob.id })
      .from(imageProcessingJob)
      .innerJoinLateral(receipt, sql`true`)
      .innerJoin(image, eq(image.id, imageProcessingJob.imageId))
      .where(
        and(
          eq(imageProcessingJob.attemptId, attemptId),
          eq(imageProcessingJob.state, "pending"),
          // The unchanged attempt is the authority: an expired lease no newer
          // claim replaced still belongs to it (late adoption).
          isNotNull(imageProcessingJob.leaseUntil),
          eq(image.status, "UPLOADED"),
          eq(image.sha256, imageProcessingJob.sourceContentHash),
          notDeleted(image),
        ),
      )
      .for("update", { of: [imageProcessingJob, image] });
    if (!attempt) return false;
    // Receipts are append-only: read the current one after the owner lock, in a fresh statement.
    const currentReceipt = latestImageExecutionReceipt(
      attempt.jobId,
      attemptId,
    );
    const [current] = await tx.select().from(currentReceipt);
    if (
      !current ||
      (expectedInputKey !== undefined && current.inputKey !== expectedInputKey)
    )
      return false;
    // A repeatable-read caller must conflict rather than consume its older receipt snapshot.
    await tx
      .update(imageProcessingJob)
      .set({ updatedAt: sql`clock_timestamp()` })
      .where(eq(imageProcessingJob.id, attempt.jobId));
    await tx
      .insert(imageProcessingOrphan)
      .values({ key, attemptId, reason: "analysis_input_upload" })
      .onConflictDoNothing();
    await appendExecutionReceipt(tx, {
      id: attemptId,
      jobId: current.jobId,
      patch: { inputKey: key },
    });
    return true;
  });
}

export async function retainImageAnalysisInput(
  db: Database,
  attemptId: string,
  key: string,
) {
  return withTransaction(db, async (tx) => {
    const receipt = latestImageExecutionReceipt(
      imageProcessingJob.id,
      attemptId,
    );
    const [attempt] = await tx
      .select({ jobId: imageProcessingJob.id })
      .from(imageProcessingJob)
      .innerJoinLateral(receipt, sql`true`)
      .innerJoin(image, eq(image.id, imageProcessingJob.imageId))
      .where(
        and(
          eq(imageProcessingJob.attemptId, attemptId),
          eq(imageProcessingJob.state, "pending"),
          // The unchanged attempt is the authority: an expired lease no newer
          // claim replaced still belongs to it (late adoption).
          isNotNull(imageProcessingJob.leaseUntil),
          eq(image.status, "UPLOADED"),
          eq(image.sha256, imageProcessingJob.sourceContentHash),
          notDeleted(image),
        ),
      )
      .for("update", { of: [imageProcessingJob, image] });
    if (!attempt) return false;
    const currentReceipt = latestImageExecutionReceipt(
      attempt.jobId,
      attemptId,
    );
    const [current] = await tx
      .select({ inputKey: currentReceipt.inputKey })
      .from(currentReceipt);
    if (current?.inputKey !== key) return false;
    await tx
      .delete(imageProcessingOrphan)
      .where(eq(imageProcessingOrphan.key, key));
    return true;
  });
}
