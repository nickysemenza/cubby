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
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { reconcileCoordinatorDispatches } from "~/server/domains/run/repo/coordinator-dispatch";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { retireFinishedRunWork } from "~/server/domains/run/repo/run-work-retirement";
import {
  definePass,
  startPass,
  type PassPageTransaction,
} from "~/server/kernel/api";
import { settledWithoutAnswerSql } from "~/server/kernel/ask-rejection";
import { passPageLimit } from "~/server/kernel/context";

import { announceMailDiscoveryVacancy } from "./lifecycle";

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

/** Fail Runs whose `run.execute` Pass spent its attempts; returns how many. */
async function reconcileStuckRunPasses(
  db: Database,
  transaction?: PassPageTransaction,
): Promise<number> {
  return repositoryTransactionDatabase(db, async (tx) => {
    const q = repositoryQueries(tx);
    // Exhausted unfinished Passes first, then their Runs by primary key. The
    // text comparison keeps the join to the Run whose canonical id is the key.
    const stuck = await q.execute<{
      id: string;
      lastError: string | null;
      attempt: string | null;
      generation: string | null;
      mailbox: string | null;
    }>(sql`
    SELECT r.id, p."lastError", r.progress->>'attempt' AS attempt,
      r."dispatchEventId"::text AS generation,
      CASE WHEN r.purpose = ${runPurpose.enum.mail_discovery}
        THEN r."ledgerPartyId"::text || ':' || (r.input->>'mailboxId') END AS mailbox
    FROM "Pass" p
    JOIN "Run" r ON r.id = CASE WHEN pg_input_is_valid(p.key, ${"uuid"}) THEN p.key::uuid END
      AND r.id::text = p.key
    WHERE p.name = ${RUN_EXECUTE_PASS}
      AND (NOT coalesce(p.cursor ? ${"coordinator"}, false) OR r."coordinatorStartedAt" IS NOT NULL)
      AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p.attempts >= p."maxAttempts"
      AND (p."claimToken" IS NULL OR p."claimDeadline" <= now())
      AND (r.status = ${runStatus.enum.running}
        OR (r.status = ${runStatus.enum.paused_auth} AND r."failureCode" = 'execution_limit'))
    LIMIT ${passPageLimit(100)}`);
    const kernel = await import("~/server/kernel/api");
    const write = {
      table: (await import("~/server/db/retained-tables")).run,
      entity: "run",
      ids: stuck.rows.map((row) => row.id),
      columns: ["status", "endedAt", "failureCode"],
    };
    // Revisions before the Run rows, the order a kernel apply takes; each
    // update re-checks the status it reads. A relaunch writes the next
    // generation into the Run's attempt with its fresh Pass, so the attempt
    // check leaves a Run relaunched after the probe running.
    await kernel.lockWrites(tx, write);
    let failed = 0;
    const vacated = new Map<string, RunId>();
    for (const row of stuck.rows) {
      const updated = await q.execute<{ id: string }>(sql`
      UPDATE "Run" SET status = ${runStatus.enum.failed}, "failureCode" = 'job_failed',
        "dispatchError" = ${failureTextOf(row.lastError)}, "endedAt" = now(), "updatedAt" = now()
      WHERE id = ${row.id}::uuid AND (status = ${runStatus.enum.running}
        OR (status = ${runStatus.enum.paused_auth} AND "failureCode" = 'execution_limit'))
        AND progress->>'attempt' IS NOT DISTINCT FROM ${row.attempt}::text
        AND "dispatchEventId"::text IS NOT DISTINCT FROM ${row.generation}::text
        AND EXISTS (SELECT 1 FROM "Pass" p WHERE p.name = ${RUN_EXECUTE_PASS} AND p.key = ${row.id}
          AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL AND p.attempts >= p."maxAttempts")
      RETURNING id`);
      if (updated.rows.length) {
        await kernel.emitWrites(tx, { ...write, ids: [row.id] });
        if (row.mailbox) vacated.set(row.mailbox, runEntityId.parse(row.id));
      }
      failed += updated.rows.length;
    }
    // One announcement per mailbox, after commit: the gate is this
    // transaction's first lock, so it cannot take the admission lock.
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
  const { requeueEmailLinkReceiptFailures } =
    await import("~/server/domains/email/repo/email-state");
  await runTransaction((tx) =>
    requeueEmailLinkReceiptFailures(tx, passPageLimit(100)),
  );
  // Older answer waits have no recovery deadline. Once the Run has no
  // outstanding producer, revisit its step under the ordinary Pass claim.
  await runTransaction(async (tx) => {
    await repositoryQueries(tx).execute(sql`
    UPDATE "Pass" p SET "availableAt" = now(), "waitCause" = NULL, "admittedAt" = NULL,
      "wakeVersion" = p."wakeVersion" + 1
    WHERE p.name = ${RUN_EXECUTE_PASS} AND p."waitCause" = ${kernelWaitCause.enum.in_flight}
      AND NOT coalesce(p.cursor ? ${"coordinator"}, false)
      AND p."availableAt" = 'infinity' AND p."claimToken" IS NULL
      AND p."doneAt" IS NULL AND p."cancelledAt" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "AskScope" s JOIN "Ask" a ON a.id = s."askId"
        WHERE s."runId" = p."runId" AND s."cancelledAt" IS NULL
          AND a."cancelledAt" IS NULL AND a.state IN (${askState.enum.queued}, ${askState.enum.sent})
          AND a.attempts < a."maxAttempts" AND NOT ${settledWithoutAnswerSql(sql`a`)})`);
  });
  const changed =
    (await runTransaction(reconcileCoordinatorDispatches)) +
    (await runTransaction((tx) => reconcileStuckRunPasses(tx, transaction)));
  await runTransaction((tx) => retireFinishedRunWork(tx));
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
 * Bring the reconciler forward, for a Pass about to spend its last attempt.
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
