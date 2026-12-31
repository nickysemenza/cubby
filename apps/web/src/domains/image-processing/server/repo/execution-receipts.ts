import { activityExecutor } from "@cubby/schemas/activity";
import { and, desc, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { z } from "zod";

import { uuidArrayParam } from "~/server/db/helpers/query";
import { imageProcessingEvent } from "~/server/db/retained-tables";

export const receipt = z.object({
  id: z.uuid(),
  jobId: z.uuid(),
  number: z.number(),
  submissionId: z.uuid().nullable(),
  inputKey: z.string().nullable(),
  state: z.string(),
  executor: activityExecutor.nullable(),
  assignedUserId: z.string().nullable(),
  assignedConnectionId: z.string().nullable(),
  diagnostics: z.unknown().optional(),
  result: z.unknown(),
  error: z.string().nullable(),
  startedAt: z.string(),
  completedAt: z.string().nullable(),
});
export type ImageExecutionReceipt = z.infer<typeof receipt>;
const data = imageProcessingEvent.details;
const text = (key: keyof ImageExecutionReceipt) =>
  sql<string>`${data}->>${sql.raw("'" + key + "'")}`;
const nullableText = (key: string) => sql<string | null>`${data}->>${key}`;
const receiptColumns = {
  id: sql<string>`(${text("id")})::uuid`.as("id"),
  jobId: imageProcessingEvent.jobId,
  number: sql<number>`(${text("number")})::integer`.as("number"),
  submissionId: nullableText("submissionId").as("submissionId"),
  inputKey: nullableText("inputKey").as("inputKey"),
  state: text("state").as("state"),
  executor: sql<z.infer<
    typeof activityExecutor
  > | null>`${data}->'executor'`.as("executor"),
  assignedUserId: nullableText("assignedUserId").as("assignedUserId"),
  diagnostics: sql<unknown>`${data}->'diagnostics'`.as("diagnostics"),
  result: sql<unknown>`${data}->'result'`.as("result"),
  error: nullableText("error").as("error"),
  startedAt: sql`(${text("startedAt")})::timestamp`
    .mapWith((value: unknown) => z.coerce.date().parse(value))
    .as("startedAt"),
  completedAt: sql`(${text("completedAt")})::timestamp`
    .mapWith((value: unknown) =>
      value === null ? null : z.coerce.date().parse(value),
    )
    .as("completedAt"),
};

/** Project the latest append-only receipt for each attempt in the requested scope. */
export function projectImageExecutionReceipts(jobFilter: SQL | undefined) {
  return new QueryBuilder()
    .selectDistinctOn([text("id")], receiptColumns)
    .from(imageProcessingEvent)
    .where(and(eq(imageProcessingEvent.event, "execution.receipt"), jobFilter))
    .orderBy(
      text("id"),
      desc(imageProcessingEvent.occurredAt),
      desc(imageProcessingEvent.id),
    )
    .as("imageExecutionReceipts");
}

/** Filter by the job index before selecting the newest receipt per attempt. */
export function imageExecutionReceiptsForJobs(jobIds: readonly string[] | SQL) {
  return projectImageExecutionReceipts(
    sql`${imageProcessingEvent.jobId} = ANY(${uuidArrayParam(jobIds)})`,
  );
}

/** Read one attempt through the owning job's event index. */
export function latestImageExecutionReceipt(
  jobId: SQLWrapper | string,
  attemptId: SQLWrapper | string,
) {
  return new QueryBuilder()
    .select(receiptColumns)
    .from(imageProcessingEvent)
    .where(
      and(
        sql`${imageProcessingEvent.jobId} = ${jobId}`,
        eq(imageProcessingEvent.event, "execution.receipt"),
        eq(text("id"), attemptId),
      ),
    )
    .orderBy(
      desc(imageProcessingEvent.occurredAt),
      desc(imageProcessingEvent.id),
    )
    .limit(1)
    .as("latestImageExecutionReceipt");
}
