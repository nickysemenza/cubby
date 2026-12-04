/**
 * `runs.reconcile` (ADR 0029 section 7): projects stopped execution onto Run
 * status, and finished Runs onto their execution. A `run.execute` Pass that
 * spent its attempts fails its Run with the raw error. A coordinator which
 * never started keeps its dispatch failure; a finished Run's execution Passes and
 * hosted calls are retired. A lapsed Pass claim needs no
 * reconciliation: the kernel's claim expiry hands the page to the next
 * worker. One instance; it re-checks every 15 minutes while executed Runs are
 * active and hourly otherwise, and a Pass that fails its last attempt brings
 * it forward.
 */
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { askState, kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { runPurpose, runStatus } from "@cubby/schemas/run-fields";
import { sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import {
  coordinatorPassSql,
  RUN_EXECUTE_PASS,
} from "~/server/domains/run/repo/run-execution";
import {
  requestHostedTurnRetirement,
  retireEndedRunPasses,
} from "~/server/domains/run/repo/run-work-retirement";
import {
  definePass,
  startPass,
  type PassPageTransaction,
} from "~/server/kernel/api";
import { settledWithoutAnswerSql } from "~/server/kernel/ask-rejection";
import { passPageLimit } from "~/server/kernel/context";

import { announceMailDiscoveryVacancy } from "./lifecycle";
import { runPurposeLifecycle } from "./run-purposes";

const RUNS_RECONCILE_PASS = "runs.reconcile";

const storedCauses = z.object({
  causes: z.array(
    z.object({
      message: z.string().optional(),
      code: z.string().optional(),
    }),
  ),
});

/** A stored raw error (`describeErrorCauses` JSON) as the Run's failure text. */
function failureTextOf(raw: string | null): string {
  if (!raw) return "Run execution failed";
  try {
    const parsed = storedCauses.safeParse(JSON.parse(raw));
    const lines = (parsed.data?.causes ?? [])
      .map((cause) =>
        cause.code && cause.message
          ? `${cause.message} · ${cause.code}`
          : cause.message,
      )
      .filter((line): line is string => Boolean(line));
    return lines.length ? [...new Set(lines)].join("\n") : raw.slice(0, 600);
  } catch {
    return raw.slice(0, 600);
  }
}

/**
 * The exhausted `run.execute` Pass's class for its Run:
 * - `unstarted_dispatch`: a coordinator that never started, whose queue holds
 *   the `start_or_resume` event of the Run's current dispatch generation. The
 *   Run keeps the dispatch failure and its purpose releases its work.
 * - `ignore`: any other coordinator that never started. Its events belong to
 *   an older generation, so the current dispatch still owns the Run.
 * - `stuck`: everything else, which fails the Run with the Pass's error.
 * Each class's UPDATE re-checks the predicate it was probed with.
 */
const unstartedDispatchSql = sql`${coordinatorPassSql(sql`p`)} AND p."runId" = r.id
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(p.cursor->${"events"}::text) event
    WHERE event->>'type' = 'start_or_resume' AND event->>'eventId' = r."dispatchEventId"::text)
  AND r.status = ${runStatus.enum.running} AND r."coordinatorStartedAt" IS NULL
  AND r."retiredAt" IS NULL AND ${notDeleted("r")}`;
const stuckSql = sql`(NOT ${coordinatorPassSql(sql`p`)} OR r."coordinatorStartedAt" IS NOT NULL)
  AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL
  AND (p."claimToken" IS NULL OR p."claimDeadline" <= now())
  AND (r.status = ${runStatus.enum.running}
    OR (r.status = ${runStatus.enum.paused_auth} AND r."failureCode" = 'execution_limit'))`;
const exhaustedClass = z.enum(["unstarted_dispatch", "stuck", "ignore"]);
const exhaustedRunPass = sql`p.name = ${RUN_EXECUTE_PASS} AND p.attempts >= p."maxAttempts"`;

/** Fail Runs whose `run.execute` Pass spent its attempts; returns how many. */
async function reconcileExhaustedRunPasses(
  db: Database,
  transaction?: PassPageTransaction,
): Promise<number> {
  return withTransaction(db, async (raw) => {
    const tx = databaseForTransaction(raw);
    const q = repositoryQueries(tx);
    // Exhausted Passes first, then their Runs by primary key. The text
    // comparison keeps the join to the Run whose canonical id is the key.
    const probed = await q.execute<{
      id: string;
      purpose: string;
      class: z.infer<typeof exhaustedClass>;
      lastError: string | null;
      attempt: string | null;
      generation: string | null;
      mailbox: string | null;
    }>(sql`
    SELECT * FROM (
      SELECT r.id, r.purpose, p."lastError", r.progress->>'attempt' AS attempt,
        r."dispatchEventId"::text AS generation,
        CASE WHEN r.purpose = ${runPurpose.enum.mail_discovery}
          THEN r."ledgerPartyId"::text || ':' || (r.input->>'mailboxId') END AS mailbox,
        CASE WHEN ${unstartedDispatchSql} THEN ${exhaustedClass.enum.unstarted_dispatch}
          WHEN ${coordinatorPassSql(sql`p`)} AND r."coordinatorStartedAt" IS NULL THEN ${exhaustedClass.enum.ignore}
          WHEN ${stuckSql} THEN ${exhaustedClass.enum.stuck}
          ELSE ${exhaustedClass.enum.ignore} END AS class
      FROM "Pass" p
      JOIN "Run" r ON r.id = CASE WHEN pg_input_is_valid(p.key, ${"uuid"}) THEN p.key::uuid END
        AND r.id::text = p.key
      WHERE ${exhaustedRunPass}
    ) probed WHERE class <> ${exhaustedClass.enum.ignore}
    LIMIT ${passPageLimit(100)}`);
    if (!probed.rows.length) return 0;
    const kernel = await import("~/server/kernel/api");
    const write = {
      table: (await import("~/server/db/retained-tables")).run,
      entity: "run",
      ids: probed.rows.map((row) => row.id),
      columns: ["status", "endedAt", "failureCode"],
    };
    // Revisions before the Run rows, the order a kernel apply takes; each
    // update re-checks the status it reads. A relaunch writes the next
    // generation into the Run's attempt with its fresh Pass, so the attempt
    // check leaves a Run relaunched after the probe running.
    await kernel.lockWrites(tx, write);
    let failed = 0;
    const vacated = new Map<string, RunId>();
    for (const row of probed.rows) {
      const runId = runEntityId.parse(row.id);
      if (row.class === exhaustedClass.enum.unstarted_dispatch) {
        const updated = await q.execute<{ id: string }>(sql`
        UPDATE "Run" r SET status = ${runStatus.enum.dispatch_failed}, "failureCode" = ${runStatus.enum.dispatch_failed},
          "dispatchError" = p."lastError", "endedAt" = now(), "updatedAt" = now()
        FROM "Pass" p WHERE r.id = ${row.id}::uuid AND p.key = r.id::text
          AND ${exhaustedRunPass} AND ${unstartedDispatchSql}
        RETURNING r.id`);
        if (!updated.rows.length) continue;
        await kernel.emitWrites(tx, { ...write, ids: [row.id] });
        await (
          await runPurposeLifecycle(row.purpose)
        )?.dispatchFailed?.(raw, runId);
        failed += 1;
        continue;
      }
      const updated = await q.execute<{ id: string }>(sql`
      UPDATE "Run" r SET status = ${runStatus.enum.failed}, "failureCode" = 'job_failed',
        "dispatchError" = ${failureTextOf(row.lastError)}, "endedAt" = now(), "updatedAt" = now()
      FROM "Pass" p WHERE r.id = ${row.id}::uuid AND p.key = r.id::text
        AND ${exhaustedRunPass} AND ${stuckSql}
        AND r.progress->>'attempt' IS NOT DISTINCT FROM ${row.attempt}::text
        AND r."dispatchEventId"::text IS NOT DISTINCT FROM ${row.generation}::text
      RETURNING r.id`);
      if (!updated.rows.length) continue;
      await kernel.emitWrites(tx, { ...write, ids: [row.id] });
      if (row.mailbox) vacated.set(row.mailbox, runId);
      failed += 1;
    }
    // One announcement per mailbox whose Run this pass failed, after commit:
    // the gate is this transaction's first lock, so it cannot take the
    // admission lock.
    for (const runId of vacated.values())
      await announceMailDiscoveryVacancy(tx, runId, transaction);
    return failed;
  });
}

/** Every stopped execution's Run, projected; returns how many Runs changed. */
export async function reconcileRunPasses(
  db: Database,
  transaction?: PassPageTransaction,
): Promise<number> {
  const runTransaction: PassPageTransaction =
    transaction ?? ((work) => work(db));
  const { resumeInterruptedHistory, recoverHistoryPublications } =
    await import("~/server/domains/transaction-import/repo/statement-history");
  await runTransaction(resumeInterruptedHistory);
  await runTransaction(recoverHistoryPublications);
  const { repairPreparedImportWork } =
    await import("~/server/domains/run/repo/prepared-import-work");
  await runTransaction(repairPreparedImportWork);
  // A Run parked on Asks eligible only at infinity (funding or device) has no
  // recovery deadline, and cancelling an idle Ask's waiters does not wake the
  // Pass. Once no live Ask remains, revisit its step under the ordinary claim.
  await runTransaction(async (tx) => {
    await repositoryQueries(tx).execute(sql`
    UPDATE "Pass" p SET "availableAt" = now(), "waitCause" = NULL, "admittedAt" = NULL,
      "wakeVersion" = p."wakeVersion" + 1
    WHERE p.name = ${RUN_EXECUTE_PASS} AND p."waitCause" = ${kernelWaitCause.enum.in_flight}
      AND NOT ${coordinatorPassSql(sql`p`)}
      AND p."availableAt" = 'infinity' AND p."claimToken" IS NULL
      AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
        WHERE s."runId" = p."runId" AND s."cancelledAt" IS NULL
          AND a."cancelledAt" IS NULL AND a.state IN (${askState.enum.queued}, ${askState.enum.sent})
          AND a.attempts < a."maxAttempts" AND NOT ${settledWithoutAnswerSql(sql`a`)})`);
  });
  const changed = await runTransaction((tx) =>
    reconcileExhaustedRunPasses(tx, transaction),
  );
  await runTransaction(async (tx) => {
    await retireEndedRunPasses(tx);
    await requestHostedTurnRetirement(tx);
  });
  return changed;
}

export const runsReconcilePass = definePass({
  name: RUNS_RECONCILE_PASS,
  async run(db, cursor) {
    await reconcileRunPasses(db);
    return { cursor, done: true };
  },
});

/**
 * Bring the reconciler forward for a Pass about to spend its last attempt.
 * For immediate work (a member's Run) it runs during quiet hours.
 */
export const scheduleRunsReconcile = (
  db: Database,
  at = new Date(),
  options: { memberRequested?: boolean } = {},
) =>
  startPass(db, runsReconcilePass, {
    availableAt: at,
    memberRequested: options.memberRequested,
  });
