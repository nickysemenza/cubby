import type { RunId } from "@cubby/schemas/identifiers";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import type { DrizzleTransaction } from "~/server/db";
import { databaseForTransaction } from "~/server/db/helpers/core";
import { run, runOperation } from "~/server/db/schema";
import {
  cohortHasMemberChoice,
  scheduledCohortSourceWait,
} from "~/server/domains/run/repo/cohort-input";
import {
  completeOperation,
  failOperation,
  readOperation,
} from "~/server/domains/run/repo/run-operation";

/** Close an unsettled assignment once per cause and evidence revision, including failed dispatches. */
export async function closeCohortAssignments(
  tx: DrizzleTransaction,
  runId: RunId,
  stopReason?: string,
) {
  const [cohort] = await tx
    .select({
      progress: run.progressHistory,
      generation: run.dispatchEventId,
      error: run.dispatchError,
      failure: run.failureCode,
    })
    .from(run)
    .where(and(eq(run.id, runId), eq(run.purpose, "agent_work")));
  if (!cohort) return null;
  const { progress } = cohort;
  const retryUntil = unreportedRetryUntil(
    cohort.failure,
    cohort.error,
    stopReason,
  );
  const receipt = await readOperation(tx, { runId, operationId: "cohort" });
  const parsed = z
    .object({
      workCause: z.string().optional(),
      cause: z.string(),
      work: z
        .array(
          z.object({
            record: z.string(),
            action: z.string(),
            gap: z.string().optional(),
            shared: z.boolean().optional(),
            fields: z.array(z.string()).optional(),
            sourceChecksum: z.string().optional(),
          }),
        )
        .default([]),
    })
    .safeParse(receipt?.result);
  if (!parsed.success) return null;
  const metadata = parsed.data;
  const assignments = await tx
    .select({
      operationId: runOperation.operationId,
      result: runOperation.result,
      state: runOperation.state,
      scheduledWait: sql<unknown>`CASE WHEN pg_input_is_valid(${runOperation.result}->>'entityId', ${"uuid"})
        THEN ${scheduledCohortSourceWait(sql`(${runOperation.result}->>'entityId')::uuid`, sql`concat(${runOperation.result}->>'entityKind', ':', ${runOperation.result}->>'entityId')`, (metadata.workCause ?? metadata.cause).split("/")[1] ?? "")} END`,
      memberChoice: sql<boolean>`CASE WHEN ${runOperation.state} = ${"started"}
        AND pg_input_is_valid(${runOperation.result}->>'entityId', ${"uuid"})
        THEN ${cohortHasMemberChoice(sql`(${runOperation.result}->>'entityId')::uuid`, sql`concat(${runOperation.result}->>'entityKind', ':', ${runOperation.result}->>'entityId')`, sql`${runOperation.startedAt} AT TIME ZONE 'UTC'`)}
        ELSE false END`,
    })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        eq(runOperation.kind, "member_session_assignment"),
      ),
    );
  const toolWaits = await tx
    .select({ result: runOperation.result })
    .from(runOperation)
    .where(
      and(
        eq(runOperation.runId, runId),
        sql`${runOperation.result}->'recordWait'->>'generation' = ${cohort.generation}::text`,
      ),
    )
    .orderBy(desc(runOperation.updatedAt));
  const waitReasons = toolWaits.flatMap(({ result }) => {
    const stored = z
      .object({
        recordWait: z.object({
          records: z.array(z.string()),
          reason: z.string(),
        }),
      })
      .safeParse(result);
    return stored.success ? [stored.data.recordWait] : [];
  });
  const remaining = assignments.filter((row) => row.state === "started");
  let settled = 0;
  let memberChoices = 0;
  let namedWaits = 0;
  let unverified = 0;
  for (const assignment of assignments) {
    if (assignment.state === "started") continue;
    const outcome = z
      .object({
        wait: z
          .object({
            memberChoice: z.boolean(),
            attempted: z.boolean().optional(),
          })
          .optional(),
      })
      .safeParse(assignment.result).data;
    if (outcome?.wait?.memberChoice) memberChoices += 1;
    else if (
      !outcome ||
      outcome.wait?.attempted ||
      assignment.state === "failed"
    )
      unverified += 1;
    else if (assignment.state === "completed") {
      if (outcome?.wait) namedWaits += 1;
      else settled += 1;
    }
  }
  for (const item of remaining) {
    const target = z
      .object({
        record: z.string(),
        entityId: z.uuid(),
        entityKind: z.string(),
      })
      .parse(item.result);
    const reported = progress
      ?.slice()
      .reverse()
      .find(
        (event) =>
          event.phase === "record_wait" &&
          event.currentItem === target.record &&
          event.generation === cohort.generation,
      )?.detail;
    const offer = metadata.work.find((item) => item.record === target.record);
    if (item.memberChoice) memberChoices += 1;
    const scheduled = reported
      ? z
          .object({ reason: z.string().min(1), until: z.iso.datetime() })
          .safeParse(item.scheduledWait).data
      : undefined;
    const namedReason =
      waitReasons.find((wait) => wait.records.includes(target.record))
        ?.reason ?? scheduled?.reason;
    const attempted = !!reported && !item.memberChoice && !namedReason;
    const reason =
      namedReason ??
      (item.memberChoice
        ? "Waiting for the member’s answer on the record."
        : (stopReason ??
          cohort.error ??
          cohort.failure ??
          reported ??
          "The coordinator turn ended before recording an attempt for this assignment."));
    const key = { runId, operationId: item.operationId };
    const outcome = {
      ...target,
      wait: {
        cause: metadata.workCause ?? metadata.cause,
        reason,
        ...(scheduled && { until: scheduled.until }),
        ...(attempted && { attempted: true }),
        memberChoice: item.memberChoice,
        gap: offer?.gap ?? null,
        shared: offer?.shared ?? false,
        fields: offer?.fields ?? [],
        ...(offer?.sourceChecksum && { sourceChecksum: offer.sourceChecksum }),
      },
    };
    if (item.memberChoice || namedReason) {
      if (!item.memberChoice) namedWaits += 1;
      await completeOperation(tx, key, outcome);
    } else {
      unverified += 1;
      await failOperation(
        tx,
        key,
        reason,
        failedCohortAssignment(
          target,
          outcome,
          Boolean(offer),
          attempted,
          retryUntil,
          cohort.failure === "user_cancelled",
        ),
      );
    }
  }

  const { agentAdmissionPass } =
    await import("~/server/workflows/purchase-discovery-pass");
  await (
    await import("~/server/kernel/api")
  ).startPass(databaseForTransaction(tx), agentAdmissionPass);
  return {
    settled,
    waiting: namedWaits,
    memberChoices,
    unverified,
  };
}

function failedCohortAssignment<T extends object, W extends object>(
  target: T,
  outcome: T & { wait: W },
  offered: boolean,
  attempted: boolean,
  retryUntil: string | undefined,
  cancelled: boolean,
) {
  // A member stop is owned by the Run's existing stop receipt.
  if (cancelled || (!offered && !attempted)) return target;
  return {
    ...outcome,
    wait: {
      ...outcome.wait,
      unreported: !attempted,
      ...(retryUntil ? { until: retryUntil } : {}),
    },
  };
}

function unreportedRetryUntil(
  failure: string | null,
  error: string | null,
  stopReason?: string,
) {
  if (
    !failure &&
    !error &&
    (!stopReason ||
      stopReason === "Waiting for a verified outcome for the assigned gap")
  )
    return;
  return new Date(Date.now() + 60 * 60_000).toISOString();
}
