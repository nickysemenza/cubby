import { parseEntityId } from "@cubby/schemas/identifiers";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import {
  receipt,
  type ImageExecutionReceipt,
} from "~/domains/image-processing/server/repo/execution-receipts";
import type { Database, DrizzleTransaction } from "~/server/db";
import { withTransactionOn } from "~/server/db/helpers/core";
import {
  imageProcessingEvent,
  imageProcessingJob,
} from "~/server/db/image-processing-schema";

import { imageJobReference } from "./image-job-state";

const data = imageProcessingEvent.details;
const diagnosticRecord = z.record(z.string(), z.unknown());
/** Serialize merges on the owning job so a late diagnostic patch keeps the latest receipt state. */
export async function appendExecutionReceipt(
  db: Database | DrizzleTransaction,
  input: {
    id: string;
    jobId: string;
    patch: Partial<Omit<ImageExecutionReceipt, "id" | "jobId">>;
  },
): Promise<ImageExecutionReceipt> {
  return withTransactionOn(db, async (tx) => {
    const jobs = await tx
      .select({ id: imageProcessingJob.id })
      .from(imageProcessingJob)
      .where(imageJobReference(parseEntityId("imageJob", input.jobId)))
      .for("update");
    const jobId = jobs[0]?.id;
    if (!jobId) throw new Error("Missing image request receipt");
    const [previous] = await tx
      .select({ details: imageProcessingEvent.details })
      .from(imageProcessingEvent)
      .where(
        and(
          eq(imageProcessingEvent.jobId, jobId),
          eq(imageProcessingEvent.event, "execution.receipt"),
          sql`${data}->>'id'=${input.id}`,
        ),
      )
      .orderBy(
        desc(imageProcessingEvent.occurredAt),
        desc(imageProcessingEvent.id),
      )
      .limit(1);
    const base = previous
      ? receipt.parse(previous.details)
      : {
          id: input.id,
          jobId,
          number: 1,
          submissionId: null,
          inputKey: null,
          state: "running",
          executor: null,
          assignedUserId: null,
          assignedConnectionId: null,
          diagnostics: null,
          result: null,
          error: null,
          startedAt: new Date().toISOString(),
          completedAt: null,
        };
    const previousDiagnostics = diagnosticRecord.safeParse(base.diagnostics);
    const patchDiagnostics = diagnosticRecord.safeParse(
      input.patch.diagnostics,
    );
    const next = receipt.parse({
      ...base,
      ...input.patch,
      ...(previousDiagnostics.success && patchDiagnostics.success
        ? {
            diagnostics: {
              ...previousDiagnostics.data,
              ...patchDiagnostics.data,
            },
          }
        : {}),
    });
    await tx.insert(imageProcessingEvent).values({
      jobId,
      eventKey: `${input.id}:receipt:${crypto.randomUUID()}`,
      event: "execution.receipt",
      details: next,
      occurredAt: sql`clock_timestamp()`,
    });
    return next;
  });
}
