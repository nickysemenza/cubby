import type { RunId } from "@cubby/schemas/identifiers";
import {
  agentImportRunPurpose,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import {
  purchaseAgentEvent,
  type PurchaseAgentEvent,
} from "@cubby/schemas/purchase-import";
import { runStatus, runPurpose } from "@cubby/schemas/run-fields";
import { createLogger } from "@cubby/worker-tracing";
import { sql, type SQL } from "drizzle-orm";

import {
  afterResponse,
  getPurchaseImportRunAgentNamespace,
} from "~/server/cf-env";
import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import {
  databaseForTransaction,
  runAfterCommit,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import type { RepositoryQueryInput } from "~/server/db/repository-access.boundary";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { promotedPassCursorSql } from "~/server/kernel/claim";
import { passRoutineSql } from "~/server/kernel/pass-timing";
import { wakeAfterCommit } from "~/server/kernel/wake";
import { runPurposeLifecycle } from "~/server/workflows/runs/run-purposes";

import { failOperationsForRun } from "./run-operation";

const EVENT_QUEUE = "events";

const abortLog = createLogger("pi-cohort-abort");

/** Exit a parked request only after its Run outcome has committed. */
export async function abortCohortAfterCommit(db: Database, runId: RunId) {
  const namespace = getPurchaseImportRunAgentNamespace();
  if (!namespace) return;
  await runAfterCommit(db, async () => {
    await afterResponse(() =>
      namespace
        .getByName(importRunAgentIdentity(runId, "agent_work"))
        .fetch("https://cubby.internal/abort", {
          method: "POST",
          headers: { "x-cubby-cohort-ended": "true" },
        })
        .then((response: Response) => {
          if (!response.ok)
            abortLog.error("Cohort abort refused", { status: response.status });
        })
        .catch((error: unknown) =>
          abortLog.error("Cohort abort failed", { error }),
        ),
    );
  });
}

/** Commit handoff intent with admission. Retries retain one operation identity. */
async function dispatchRunEvent(
  db: RepositoryQueryInput,
  submitted: PurchaseAgentEvent,
  memberRequested = false,
) {
  const event = purchaseAgentEvent.parse(submitted);
  const promote = (cursor: SQL) =>
    memberRequested ? promotedPassCursorSql(cursor) : cursor;
  const started = await repositoryQueries(db).execute<{
    automatic: boolean;
  }>(sql`INSERT INTO "Pass" (name, key, "runId", "admittedAt", cursor)
    VALUES (${RUN_EXECUTE_PASS}, ${event.runId}, ${event.runId}::uuid, CASE WHEN ${memberRequested || event.type !== "start_or_resume"} THEN now() END,
      ${promote(sql`${JSON.stringify({ coordinator: true, runId: event.runId, events: [event] })}::jsonb`)})
    ON CONFLICT (name, key) DO UPDATE SET
      "admittedAt" = coalesce(excluded."admittedAt", CASE WHEN "Pass"."doneAt" IS NULL AND "Pass"."cancelledAt" IS NULL THEN "Pass"."admittedAt" END),
      cursor = ${promote(sql`coalesce("Pass".cursor, '{}'::jsonb)`)} || jsonb_build_object('runId', excluded.key, ${EVENT_QUEUE}::text,
        CASE WHEN "Pass"."doneAt" IS NOT NULL OR "Pass"."cancelledAt" IS NOT NULL THEN excluded.cursor->${EVENT_QUEUE}::text
          WHEN coalesce("Pass".cursor->${EVENT_QUEUE}::text, '[]'::jsonb) @> (excluded.cursor->${EVENT_QUEUE}::text) THEN "Pass".cursor->${EVENT_QUEUE}::text
          ELSE coalesce("Pass".cursor->${EVENT_QUEUE}::text, '[]'::jsonb) || (excluded.cursor->${EVENT_QUEUE}::text) END),
      "claimToken" = CASE WHEN "Pass"."cancelledAt" IS NOT NULL THEN NULL ELSE "Pass"."claimToken" END,
      "claimDeadline" = CASE WHEN "Pass"."cancelledAt" IS NOT NULL THEN NULL ELSE "Pass"."claimDeadline" END,
      "doneAt" = NULL, "cancelledAt" = NULL, "availableAt" = now(), attempts = 0, "transientFailures" = 0,
      "waitCause" = NULL, "wakeVersion" = "Pass"."wakeVersion" + 1, "updatedAt" = now() RETURNING ${passRoutineSql(sql`"Pass"`)} AS automatic`);
  await runAfterCommit(db, (committed) =>
    wakeAfterCommit(committed, { routine: started.rows[0]!.automatic }),
  );
}

export async function dispatchStartedRun(
  db: RepositoryQueryInput,
  run: { id: RunId; eventId: string; purpose: string },
  /** The Run inherits a member's request: its Pass runs during quiet hours. */
  memberRequested = false,
): Promise<"running"> {
  await dispatchRunEvent(
    db,
    {
      version: 1,
      runId: run.id,
      purpose: agentImportRunPurpose.parse(run.purpose),
      eventId: run.eventId,
      generation: run.eventId,
      type: "start_or_resume",
    },
    memberRequested,
  );
  return "running";
}

/** Only the current unstarted generation can inherit terminal Pass diagnostics. */
const failedUnstartedDispatch = sql`j.name=${RUN_EXECUTE_PASS} AND j.cursor ? ${"coordinator"} AND j.attempts >= j."maxAttempts" AND j."runId"=r.id
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(j.cursor->${EVENT_QUEUE}::text) event WHERE event->>'type'='start_or_resume' AND event->>'eventId'=r."dispatchEventId"::text)
      AND r.status=${runStatus.enum.running} AND r."coordinatorStartedAt" IS NULL AND r."retiredAt" IS NULL AND ${notDeleted("r")}`;

/** Returns how many Runs it failed. */
export async function reconcileCoordinatorDispatches(db: Database) {
  return withTransaction(db, async (tx) => {
    const candidates = await tx.execute<{ id: RunId }>(
      sql`SELECT r.id FROM "Run" r, "Pass" j WHERE ${failedUnstartedDispatch}`,
      "objects",
    );
    if (!candidates.length) return 0;
    const kernel = await import("~/server/kernel/api");
    const write = {
      table: "Run",
      entity: "run",
      ids: candidates.map((row) => row.id),
      columns: ["status", "endedAt", "failureCode"],
    };
    // Revisions before the Run rows, the order a kernel apply takes.
    await kernel.lockWrites(databaseForTransaction(tx), write);
    const rows = await tx.execute<{
      id: RunId;
      purpose: string;
    }>(
      sql`UPDATE "Run" r SET status=${runStatus.enum.dispatch_failed}, "failureCode"=${runStatus.enum.dispatch_failed},
    "dispatchError"=j."lastError", "endedAt"=now(), "updatedAt"=now()
    FROM "Pass" j WHERE r.id = ANY(${textArrayParam(write.ids)}::uuid[]) AND ${failedUnstartedDispatch}
      RETURNING r.id, r.purpose`,
      "objects",
    );
    if (rows.length)
      await kernel.emitWrites(databaseForTransaction(tx), {
        ...write,
        ids: rows.map((row) => row.id),
      });
    for (const { id, purpose } of rows) {
      if (purpose === "agent_work") {
        await (
          await import("~/server/domains/run/repo/cohort-terminal")
        ).closeCohortAssignments(tx, id);
        await failOperationsForRun(
          tx,
          id,
          "Dispatch stopped before the cohort started",
        );
      }
      await (await runPurposeLifecycle(purpose))?.dispatchFailed?.(tx, id);
    }
    return rows.length;
  });
}

/** Runs with owed or claimed coordinator work are alive even before their first progress write. */
export async function activeCoordinatorRuns(db: Database): Promise<string[]> {
  const result = await repositoryQueries(db).execute<{ runId: string }>(
    sql`SELECT "runId" FROM "Pass" WHERE name = ${RUN_EXECUTE_PASS} AND cursor ? ${"coordinator"} AND "doneAt" IS NULL AND "cancelledAt" IS NULL AND attempts < "maxAttempts" AND "runId" IS NOT NULL
      AND (NOT EXISTS (SELECT 1 FROM "Run" r WHERE r.id="Pass"."runId" AND ${notDeleted("r")} AND r.purpose=${runPurpose.enum.agent_work})
        OR "claimDeadline" > now() OR "availableAt" > now()
)`,
  );
  return result.rows.map((row) => row.runId);
}
