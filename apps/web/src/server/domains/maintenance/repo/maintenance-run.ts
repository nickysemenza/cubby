import type { ActorContext } from "@cubby/schemas/context";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";

import type { Database } from "~/server/db";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { email, run } from "~/server/db/schema";
import { emailLinkedPurchaseEvidenceSql } from "~/server/domains/email/repo/email-purchase-links";
import { ensureRun } from "~/server/domains/run/repo/ensure-run";
import { recordChange } from "~/server/generic/changes/repo/change";
import { lockWrites, changed } from "~/server/kernel/api";
import { householdWrite } from "~/server/kernel/gate";
import { retryDoCall } from "~/server/lib/do-retry";
import { getHouseholdMachineryStub } from "~/server/machinery/client";
import { stopHostedRunWork } from "~/server/workflows/runs/control";

/** The statuses `Run_one_active_maintenance` allows only one pass to hold. */
export const ACTIVE_MAINTENANCE_STATUSES = ["running", "paused_auth"] as const;

const STALE_RUN_REAP_MS = 6 * 60 * 60 * 1000;
const ORPHANED_EMAIL_REAP_MS = 2 * 60 * 60 * 1000;

type MaintenanceReapResult = {
  reapedRuns: number;
  clearedResearchingCompleted: number;
  clearedResearchingUnsettled: number;
  clearedOrphanedSourceHeld: number;
};

/**
 * Hosted Runs whose actor showed life inside the reap window, by its last
 * update or its next scheduled wake. A RunDO parked on a provider wait writes
 * nothing to Neon (Shop's gate backs off for up to 4 hours, then waits out
 * quiet hours), so its `"Run"` row looks stale while the actor is not. Empty
 * when HouseholdMachinery is unavailable, so stale Runs are still reaped.
 */
async function readLiveHostedRunIds(cutoffMs: number): Promise<RunId[]> {
  const machinery = getHouseholdMachineryStub();
  if (!machinery) return [];
  try {
    const summaries: ActiveRunSummary[] = await retryDoCall(
      async (): Promise<ActiveRunSummary[]> =>
        machinery.listRuns({ includeFinished: false, limit: 200 }),
      { maxAttempts: 2 },
    );
    return summaries.flatMap((summary) => {
      const lastSignMs = Math.max(
        Date.parse(summary.updatedAt) || 0,
        summary.retryAt ? Date.parse(summary.retryAt) || 0 : 0,
      );
      const id = runEntityId.safeParse(summary.runId);
      return lastSignMs >= cutoffMs && id.success ? [id.data] : [];
    });
  } catch {
    // SILENT: Without the actor view the Neon staleness rule alone decides.
    return [];
  }
}

/**
 * Idempotent daily maintenance reaper:
 * (a) fails runs stuck `status = 'running'` with `updatedAt` (and `heartbeatAt`) older than 6 hours (`failureCode: "stale_run_reaped"`),
 *     except hosted Runs in `liveHostedRunIds`, and after commit stops each reaped hosted Run's actor, gate waiters and HouseholdMachinery summary,
 * (b) clears `Email.status = 'researching'` back to `'completed'` (if already linked/imported) or `'unsettled'` when `runId` is null or points to an ended/retired Run older than 2 hours (or just reaped),
 * (c) releases orphaned `waiting` / `source_held` emails whose holding Run already ended.
 */
async function reapStaleRunsAndOrphanedEmails(
  db: Database,
  options: {
    now?: Date;
    excludeRunId?: RunId;
    liveHostedRunIds?: readonly RunId[];
  } = {},
): Promise<MaintenanceReapResult> {
  const now = options.now ?? new Date();
  const staleRunCutoff = new Date(now.getTime() - STALE_RUN_REAP_MS);
  const orphanedEmailCutoff = new Date(now.getTime() - ORPHANED_EMAIL_REAP_MS);
  const q = getDb(db);

  const reapedRuns = await q
    .update(run)
    .set({
      status: "failed",
      failureCode: "stale_run_reaped",
      dispatchError:
        "Reaped after remaining running with no updates for more than 6 hours.",
      endedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(run.status, "running"),
        isNull(run.deletedAt),
        lt(run.updatedAt, staleRunCutoff),
        or(isNull(run.heartbeatAt), lt(run.heartbeatAt, staleRunCutoff)),
        options.excludeRunId ? ne(run.id, options.excludeRunId) : undefined,
        options.liveHostedRunIds?.length
          ? notInArray(run.id, [...options.liveHostedRunIds])
          : undefined,
      ),
    )
    .returning({
      id: run.id,
      shortcode: run.shortcode,
      purpose: run.purpose,
      commitSeq: run.commitSeq,
      actorUserId: run.actorUserId,
      ledgerPartyId: run.ledgerPartyId,
    });

  if (reapedRuns.length) {
    await changed(db, {
      table: run,
      entity: "run",
      ids: reapedRuns.map((row) => row.id),
      columns: ["status", "failureCode", "endedAt", "updatedAt"],
    });
    for (const reaped of reapedRuns)
      await stopHostedRunWork(db, reaped, {
        kind: "cancel",
        reason: "stale_run_reaped",
      });
  }

  const endedStatusesSql = sql.join(
    ENDED_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );

  const researchingCleared = (
    await q.execute<{ id: string; status: "completed" | "unsettled" }>(sql`
      WITH candidates AS (
        SELECT "Email".id,
          (
            EXISTS (SELECT 1 FROM (${emailLinkedPurchaseEvidenceSql("ignore")}) linked)
            OR EXISTS (
              SELECT 1 FROM "RunOperation" outcome
              WHERE outcome.kind = ${"target_outcome"}
                AND outcome.state = ${"completed"}
                AND outcome.result #>> '{target,entityId}' = "Email".id::text
                AND outcome.result #>> '{mailOutcome,checksum}' = "Email".checksum
                AND outcome.result #>> '{mailOutcome,judgment,kind}' IN (${"imported"}, ${"linked"})
            )
          ) AS imported_or_linked
        FROM "Email"
        LEFT JOIN "Run" holder ON holder.id = "Email"."runId"
        WHERE "Email".status = ${"researching"}
          AND ${notDeleted("Email")}
          AND (
            ("Email"."runId" IS NULL AND "Email"."updatedAt" < ${orphanedEmailCutoff.toISOString()}::timestamp)
            OR (
              "Email"."runId" IS NOT NULL
              AND (
                holder.id IS NULL
                OR (
                  (holder.status IN (${endedStatusesSql}) OR holder."retiredAt" IS NOT NULL OR holder."deletedAt" IS NOT NULL)
                  AND (
                    holder."failureCode" = ${"stale_run_reaped"}
                    OR coalesce(holder."endedAt", holder."retiredAt", holder."updatedAt") < ${orphanedEmailCutoff.toISOString()}::timestamp
                  )
                )
              )
            )
          )
      )
      UPDATE "Email" target
      SET status = CASE WHEN candidates.imported_or_linked THEN ${"completed"} ELSE ${"unsettled"} END,
          "updatedAt" = ${now.toISOString()}::timestamp
      FROM candidates
      WHERE target.id = candidates.id
      RETURNING target.id, target.status
    `)
  ).rows;

  const orphanedSourceHeld = (
    await q.execute<{ id: string; runId: string }>(sql`
      WITH latest_outcome AS (
        SELECT DISTINCT ON (e.id)
          e.id,
          e."runId" AS "runId",
          outcome.result #> '{mailOutcome,judgment}' AS judgment
        FROM "Email" e
        JOIN "Run" holder ON holder.id = e."runId"
        JOIN "RunOperation" outcome ON outcome."runId" = e."runId"
          AND outcome.kind = ${"target_outcome"}
          AND outcome.state = ${"completed"}
          AND outcome.result #>> '{target,entityId}' = e.id::text
          AND outcome.result #>> '{mailOutcome,checksum}' = e.checksum
        WHERE e.status = ${"unsettled"}
          AND ${notDeleted("e")}
          AND e."runId" IS NOT NULL
          AND (holder.status IN (${endedStatusesSql}) OR holder."retiredAt" IS NOT NULL OR holder."deletedAt" IS NOT NULL)
        ORDER BY e.id, outcome."completedAt" DESC NULLS LAST, outcome.id DESC
      ),
      orphaned AS (
        SELECT id, "runId"
        FROM latest_outcome
        WHERE judgment->>'kind' = ${"unresolved"}
          AND judgment->>'category' = ${"source_held"}
          AND jsonb_typeof(judgment->'waitingOn') IS DISTINCT FROM 'object'
      ),
      released AS (
        UPDATE "Email" target
        SET "runId" = NULL,
            status = ${"pending"},
            "updatedAt" = ${now.toISOString()}::timestamp
        FROM orphaned
        WHERE target.id = orphaned.id
        RETURNING target.id, orphaned."runId" AS "runId"
      )
      SELECT id, "runId" FROM released
    `)
  ).rows;

  if (orphanedSourceHeld.length) {
    const holderRunIds = [
      ...new Set(orphanedSourceHeld.map((row) => runEntityId.parse(row.runId))),
    ];
    await q
      .update(run)
      .set({ clientKey: null })
      .where(and(inArray(run.id, holderRunIds), isNotNull(run.clientKey)));
  }

  const changedEmailIds = [
    ...new Set([
      ...researchingCleared.map((row) => row.id),
      ...orphanedSourceHeld.map((row) => row.id),
    ]),
  ];
  if (changedEmailIds.length) {
    await changed(db, {
      table: email,
      entity: "email",
      ids: changedEmailIds,
      columns: ["runId", "status", "updatedAt"],
    });
  }
  if (reapedRuns.length || changedEmailIds.length) {
    await recordChange(db, {
      kind: "source",
      categories: [
        ...(reapedRuns.length ? (["run"] as const) : []),
        ...(changedEmailIds.length ? (["email"] as const) : []),
      ],
    });
  }

  return {
    reapedRuns: reapedRuns.length,
    clearedResearchingCompleted: researchingCleared.filter(
      (row) => row.status === "completed",
    ).length,
    clearedResearchingUnsettled: researchingCleared.filter(
      (row) => row.status === "unsettled",
    ).length,
    clearedOrphanedSourceHeld: orphanedSourceHeld.length,
  };
}

/** The newest maintenance pass, or the active one when `activeOnly`. */
export async function latestMaintenanceRun(db: Database, activeOnly: boolean) {
  const [row] = await getDb(db)
    .select()
    .from(run)
    .where(
      and(
        eq(run.purpose, "maintenance"),
        isNull(run.deletedAt),
        activeOnly
          ? inArray(run.status, [...ACTIVE_MAINTENANCE_STATUSES])
          : undefined,
      ),
    )
    .orderBy(desc(run.createdAt), desc(run.id))
    .limit(1);
  return row ?? null;
}

export async function readRunShortcode(db: Database, runId: RunId) {
  const [row] = await getDb(db)
    .select({ shortcode: run.shortcode })
    .from(run)
    .where(eq(run.id, runId));
  return row?.shortcode ?? null;
}

/**
 * Ends a pass that is still waiting out an AI budget window so the next
 * daily pass can start; its free backlogs would otherwise wait behind paid
 * image work for as long as that backlog lasts.
 */
async function endBudgetPausedPass(db: Database, runId: RunId) {
  const write = {
    table: run,
    entity: "run",
    ids: [runId],
    columns: ["status", "endedAt", "failureCode"],
  };
  // Revisions before the Run row, the order a kernel apply takes.
  await lockWrites(db, write);
  const [ended] = await getDb(db)
    .update(run)
    .set({
      status: "needs_review",
      endedAt: new Date(),
      failureCode: "superseded_by_next_pass",
      dispatchError:
        "Ended while paused for the AI budget; the next daily pass continues every backlog.",
    })
    .where(
      and(
        eq(run.id, runId),
        eq(run.status, "paused_auth"),
        eq(run.failureCode, "execution_limit"),
      ),
    )
    .returning({ id: run.id });
  if (ended) await changed(db, write);
  return Boolean(ended);
}

/**
 * Admit a pass in one transaction, or find what stands in its way. A daily admission
 * names its household date, which admits one pass: an advisory lock serializes that date's
 * check with its insert across overlapping invocations. `status` is null for a new pass.
 */
export async function admitMaintenancePass(
  db: Database,
  actor: ActorContext,
  admission: "manual" | { householdDate: string },
): Promise<{ id: RunId; status: string | null } | { active: true }> {
  const manual = admission === "manual";
  const clientKey = manual
    ? undefined
    : `maintenance:nightly:${admission.householdDate}`;
  const liveHostedRunIds = await readLiveHostedRunIds(
    Date.now() - STALE_RUN_REAP_MS,
  );
  // The gate before the admission lock: ensuring the Run takes it.
  return householdWrite(db, async (tx) => {
    if (clientKey) {
      await getDb(tx).execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${clientKey}, 0))`,
      );
      const [already] = await getDb(tx)
        .select({ id: run.id, status: run.status })
        .from(run)
        .where(eq(run.clientKey, clientKey));
      if (already) return already;
    }
    await reapStaleRunsAndOrphanedEmails(tx, { liveHostedRunIds });
    let active = await latestMaintenanceRun(tx, true);
    if (active && !manual && (await endBudgetPausedPass(tx, active.id)))
      active = await latestMaintenanceRun(tx, true);
    if (active) return { active: true };
    const id = await ensureRun(tx, actor, {
      purpose: "maintenance",
      trigger: manual ? "manual" : "scheduled",
      status: "running",
      ...(clientKey ? { clientKey } : {}),
      notes: manual ? "Maintenance run now" : "Nightly maintenance",
    });
    return { id, status: null };
  });
}
