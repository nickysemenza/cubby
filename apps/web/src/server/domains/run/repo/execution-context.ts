import type { RunId } from "@cubby/schemas/identifiers";
import {
  runPurpose,
  isMemberStartedRun,
  FUNDING_RECOVERABLE_PURPOSES,
  runStatus,
  STEP_RUN_PURPOSES,
} from "@cubby/schemas/run-fields";
import {
  and,
  count,
  eq,
  inArray,
  isNull,
  lt,
  notExists,
  notInArray,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { AiBudgetExhaustedError } from "~/server/ai/budget";
import type { Database } from "~/server/db";
import {
  runAfterCommit,
  unwrapDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";
import { fundingWaitUntilSql } from "~/server/domains/run/repo/run-execution";
import { PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import { retryDoCall } from "~/server/lib/do-retry";
import { getRunStub } from "~/server/machinery/client";
import type { RunActorState } from "~/server/machinery/run/rpc";

/** Paid work belongs to a live running Run. */
export async function assertRunExecutable(db: Database, runId: RunId) {
  return assertExecutableRun(await readExecutionRun(db, runId));
}

/** Upload work keeps its requester fence after the Run stops. */
export async function readImageWorkRequester(
  db: Database,
  runId: RunId | null,
) {
  const owner = runId ? await readExecutionRun(db, runId) : undefined;
  return {
    cancelled:
      owner?.failureCode === "user_cancelled" ||
      owner?.failureCode === "dispatch_aborted",
    activeRunId: owner?.status === "running" && !owner.retiredAt ? runId : null,
    memberStarted: Boolean(owner && isMemberStartedRun(owner)),
  };
}

async function readExecutionRun(db: Database, runId: RunId) {
  const [current] = await unwrapDb(db)
    .select({
      status: run.status,
      endedAt: run.endedAt,
      failureCode: run.failureCode,
      retiredAt: run.retiredAt,
      trigger: run.trigger,
      purpose: run.purpose,
      cause: run.cause,
    })
    .from(run)
    .where(and(eq(run.id, runId), notDeleted(run)))
    .limit(1);
  return current;
}

/** Queued work can outlive its admitting Run. Active work retains its Run's grant and fence. */
export async function askFundingRun(
  db: Database,
  runId: RunId,
): Promise<RunId | null> {
  const owner = await readExecutionRun(db, runId);
  if (
    owner?.endedAt &&
    owner.trigger !== "ephemeral" &&
    owner.failureCode !== "user_cancelled" &&
    owner.failureCode !== "execution_limit"
  )
    return null;
  assertExecutableRun(owner);
  return runId;
}

/** {@link assertRunExecutable} over a live Run row the caller already holds locked. */
export function assertExecutableRun<
  T extends Pick<typeof run.$inferSelect, "status" | "retiredAt" | "trigger">,
>(current: T | undefined): T {
  if (!current || current.retiredAt)
    throw new Error("Run is no longer available for paid work.");
  if (
    current.status !== "running" &&
    !(current.trigger === "ephemeral" && current.status === "completed")
  )
    throw new Error("Run is no longer executable.");
  return current;
}

/** A budget stop survives a Worker stop before the driver catches its typed error. */
export async function pauseExecutionRun(
  db: Database,
  runId: RunId,
  message: string,
  /** When given, only this dispatch generation may pause: a stale report cannot fence newer work. */
  generation?: string | null,
): Promise<boolean> {
  // Recovery resumes these purposes in a later window: AI work through
  // Pass execution, agent imports and Mail discovery through
  // `resumeFundingPausedRuns`.
  const recoverable = inArray(run.purpose, FUNDING_RECOVERABLE_PURPOSES);
  return withTransactionDatabase(db, async (tx) => {
    const paused = await unwrapDb(tx)
      .update(run)
      .set({
        status: sql`CASE WHEN ${recoverable} THEN ${runStatus.enum.paused_auth} ELSE ${runStatus.enum.needs_review} END`,
        endedAt: sql`CASE WHEN ${recoverable} THEN NULL ELSE ${new Date().toISOString()}::timestamp END`,
        failureCode: "execution_limit",
        dispatchError: message,
        progress: sql`CASE WHEN ${run.purpose} = ${runPurpose.enum.mail_discovery} THEN ${run.progress} - 'fundingReleasedAt' ELSE ${run.progress} END`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(run.id, runId),
          eq(run.status, "running"),
          // A step-ledger Run (maintenance, Sweep) pauses through its engine:
          // the typed error reaches the step driver, which pauses the step at
          // the resume time and keeps the step's cursor. Ending it here would
          // take the Run away from its current Job page mid-step.
          notInArray(run.purpose, [...STEP_RUN_PURPOSES]),
          notDeleted(run),
          isNull(run.retiredAt),
          generation === undefined
            ? undefined
            : generation === null
              ? isNull(run.dispatchEventId)
              : eq(run.dispatchEventId, generation),
        ),
      )
      .returning({ id: run.id, purpose: run.purpose, status: run.status });
    if (paused[0]?.status === "needs_review") {
      const { requestHostedTurnRetirement } =
        await import("~/server/domains/run/repo/run-work-retirement");
      await requestHostedTurnRetirement(tx);
    }
    if (paused[0])
      await (
        await import("~/server/workflows/runs/run-purposes")
      ).runPurposePaused(tx, paused[0]);
    return paused.length > 0;
  });
}

/** The earliest frozen funding wait; a due wait is ready to resume. */
export async function pendingFundingResumeAt(
  db: Database,
  runId?: string,
): Promise<Date | null> {
  const result = await unwrapDb(db).execute<{ epoch: number | null }>(
    sql`SELECT extract(epoch FROM ${fundingWaitUntilSql(runId ? sql`${runId}::uuid` : undefined)}) * 1000 AS epoch`,
  );
  const epoch = result.rows[0]?.epoch;
  return epoch === null || epoch === undefined ? null : new Date(Number(epoch));
}

/** Release funded discovery through its existing Pass and mailbox admission. */
const fundingPausedDiscovery = (db: Database, now: Date) => {
  const successor = alias(run, "funding_successor");
  return and(
    eq(run.purpose, "mail_discovery"),
    eq(run.status, "paused_auth"),
    eq(run.failureCode, "execution_limit"),
    isNull(sql`${run.progress}->>'fundingReleasedAt'`),
    lt(run.updatedAt, now),
    notDeleted(run),
    isNull(run.retiredAt),
    notExists(
      unwrapDb(db)
        .select({ id: successor.id })
        .from(successor)
        .where(eq(successor.predecessorRunId, run.id)),
    ),
  );
};

export async function countFundingPausedDiscovery(db: Database, now: Date) {
  const [row] = await unwrapDb(db)
    .select({ n: count() })
    .from(run)
    .where(fundingPausedDiscovery(db, now));
  return row?.n ?? 0;
}

export async function releaseFundingPausedDiscovery(db: Database, now: Date) {
  const released = await unwrapDb(db)
    .update(run)
    .set({
      progress: sql`coalesce(${run.progress}, '{}'::jsonb) || jsonb_build_object('fundingReleasedAt', ${now.toISOString()}::text)`,
      updatedAt: now,
    })
    .where(fundingPausedDiscovery(db, now))
    .returning({
      id: run.id,
      purpose: run.purpose,
      trigger: run.trigger,
      cause: run.cause,
      commitSeq: run.commitSeq,
      actorUserId: run.actorUserId,
      ledgerPartyId: run.ledgerPartyId,
      input: run.input,
      progress: run.progress,
    });
  if (released.length > 0) {
    await runAfterCommit(db, async () => {
      let lifecyclePromise:
        | Promise<typeof import("~/server/workflows/runs/lifecycle")>
        | undefined;
      await Promise.allSettled(
        released.map(async (row) => {
          const stub = getRunStub(row.id);
          if (!stub) return;
          const state = await retryDoCall(
            async (): Promise<RunActorState> => stub.wake("funding_ready"),
            {
              maxAttempts: 2,
            },
          );
          if (state.status === "empty") {
            lifecyclePromise ??= import("~/server/workflows/runs/lifecycle");
            const {
              buildRunActorInput,
              startOrResumeRunActor,
              toRunActorTrigger,
            } = await lifecyclePromise;
            const progressObj =
              typeof row.progress === "object" && row.progress !== null
                ? row.progress
                : null;
            const attemptRaw =
              progressObj && "attempt" in progressObj
                ? progressObj.attempt
                : undefined;
            const generation =
              typeof attemptRaw === "number" &&
              Number.isInteger(attemptRaw) &&
              attemptRaw > 0
                ? attemptRaw
                : 1;
            const memberProgress =
              progressObj !== null &&
              PASS_MEMBER_KEY in progressObj &&
              progressObj[PASS_MEMBER_KEY] != null;
            const memberRequested =
              row.cause === "member_request" ||
              row.trigger === "manual" ||
              row.trigger === "foreground" ||
              memberProgress;
            await startOrResumeRunActor({
              runId: row.id,
              purpose: "mail_discovery",
              generation,
              trigger: toRunActorTrigger(row.trigger),
              memberRequested,
              commitSeqBase: row.commitSeq ?? 0,
              actorInput: buildRunActorInput(row),
              reason: "funding_ready",
            });
          }
        }),
      );
    });
  }
  return released.length;
}

/**
 * A budget or funding stop pauses its Run and stamps its frozen deadline on
 * `Run.progress` (excluding strict `mail_reclassify`) so the Run waits instead
 * of failing.
 */
export async function pauseForFunding(
  db: Database,
  runId: RunId,
  error: AiBudgetExhaustedError,
  generation?: string | null,
) {
  await withTransactionDatabase(db, async (tx) => {
    const paused = await pauseExecutionRun(
      tx,
      runId,
      error.message,
      generation,
    );
    // A fenced caller that lost the race owes no resume.
    if (generation !== undefined && !paused) return;
    await unwrapDb(tx).execute(sql`
      UPDATE "Run" r
      SET progress = coalesce(r.progress, '{}'::jsonb) || jsonb_build_object('fundingWaitUntil', ${error.until.toISOString()}::text),
          "updatedAt" = now()
      WHERE r.id = ${runId}::uuid
        AND r."commitSeq" IS NOT NULL
        AND r.purpose <> ${runPurpose.enum.mail_reclassify}
        AND r.status = ${runStatus.enum.paused_auth}
        AND r."failureCode" = ${"execution_limit"}
        AND ${notDeleted("r")}
        AND r."retiredAt" IS NULL`);
  });
}
