import type { RunId } from "@cubby/schemas/identifiers";
import {
  runPurpose,
  FUNDING_RECOVERABLE_PURPOSES,
  runStatus,
  STEP_RUN_PURPOSES,
} from "@cubby/schemas/run-fields";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import {
  and,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  notInArray,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { fundingWaitUntilSql } from "~/domains/run/server/repo/run-execution";
import { requestHostedTurnRetirement } from "~/domains/run/server/repo/run-work-retirement";
import type { AiBudgetExhaustedError } from "~/server/ai/budget";
import type { Database } from "~/server/db";
import {
  runAfterCommit,
  unwrapDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJobs,
  type BackgroundJobMessage,
} from "~/server/worker/background-jobs";

export {
  assertExecutableRun,
  assertRunExecutable,
  readImageWorkRequester,
} from "./execution-read";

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
      .returning({ status: run.status });
    if (paused[0]?.status === "needs_review") {
      await requestHostedTurnRetirement(tx);
    }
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

const log = createLogger("funding-discovery");
const fundingReleasedAt = sql`${run.progress}->>'fundingReleasedAt'`;

const fundingPausedDiscovery = (db: Database) => {
  const successor = alias(run, "funding_successor");
  return and(
    eq(run.purpose, "mail_discovery"),
    eq(run.status, "paused_auth"),
    eq(run.failureCode, "execution_limit"),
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

const unreleasedFundingDiscovery = (db: Database, now: Date) =>
  and(
    fundingPausedDiscovery(db),
    isNull(fundingReleasedAt),
    lt(run.updatedAt, now),
  );

export async function countFundingPausedDiscovery(db: Database, now: Date) {
  const [row] = await unwrapDb(db)
    .select({ n: count() })
    .from(run)
    .where(unreleasedFundingDiscovery(db, now));
  return row?.n ?? 0;
}

async function sendFundingBatch(messages: BackgroundJobMessage[]) {
  try {
    return await enqueueBackgroundJobs(messages);
  } catch (error) {
    log.warn("Funding release enqueue failed", {
      runs: messages.length,
      error: getErrorMessage(error),
    });
    return null;
  }
}

async function enqueueReleasedFundingDiscovery(rows: { id: string }[]) {
  let accepted = 0;
  for (let offset = 0; offset < rows.length; offset += 100) {
    const messages = rows
      .slice(offset, offset + 100)
      .map(({ id }): BackgroundJobMessage => ({
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "run_step",
        runId: id,
        purpose: "mail_discovery",
        reason: "funding_ready",
      }));
    const sent = await sendFundingBatch(messages);
    if (sent === false) {
      log.warn("Funding release queue unavailable", { runs: rows.length });
      break;
    }
    if (sent) {
      accepted += messages.length;
    } else if (messages.length > 1) {
      // A rejected send may have reached the queue. Redelivery is fenced by
      // discovery admission; continue past the failing Run to send its peers.
      for (const message of messages) {
        if (await sendFundingBatch([message])) accepted++;
      }
    }
  }
  return accepted;
}

/** Retry committed releases until the Run leaves its funding pause. */
export async function retryReleasedFundingDiscovery(db: Database) {
  const rows = await unwrapDb(db)
    .select({ id: run.id })
    .from(run)
    .where(and(fundingPausedDiscovery(db), isNotNull(fundingReleasedAt)));
  return enqueueReleasedFundingDiscovery(rows);
}

/** Release funded discovery through its existing Pass and mailbox admission. */
export async function releaseFundingPausedDiscovery(db: Database, now: Date) {
  const released = await unwrapDb(db)
    .update(run)
    .set({
      progress: sql`coalesce(${run.progress}, '{}'::jsonb) || jsonb_build_object('fundingReleasedAt', ${now.toISOString()}::text)`,
      updatedAt: now,
    })
    .where(unreleasedFundingDiscovery(db, now))
    .returning({
      id: run.id,
    });
  if (released.length > 0) {
    await runAfterCommit(db, async () => {
      await enqueueReleasedFundingDiscovery(released);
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
        AND r.purpose <> ${runPurpose.enum.mail_reclassify}
        AND r.status = ${runStatus.enum.paused_auth}
        AND r."failureCode" = ${"execution_limit"}
        AND ${notDeleted("r")}
        AND r."retiredAt" IS NULL`);
  });
}
