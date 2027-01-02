import type { ActorContext } from "@cubby/schemas/context";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import { ENDED_RUN_STATUSES } from "@cubby/schemas/run-work-progress";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";

import { emailLinkedPurchaseEvidenceSql } from "~/domains/email/server/repo/email-purchase-links";
import { pruneInvalidOpenVendorSenderQuestions } from "~/domains/purchase-import/server/repo/vendor-sender-question";
import { ensureRun } from "~/domains/run/server/repo/ensure-run";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import { createLogger } from "~/server/observability/log";
import {
  orphanRecoverySpentSql,
  reconcileOrphanedHostedRuns,
} from "~/server/workflows/catch-up";
import { stopHostedRunWork } from "~/server/workflows/runs/control";

const log = createLogger("maintenance-run");

/** The statuses `Run_one_active_maintenance` allows only one pass to hold. */
export const ACTIVE_MAINTENANCE_STATUSES = ["running", "paused_auth"] as const;

const STALE_RUN_REAP_MS = 6 * 60 * 60 * 1000;
const ORPHANED_EMAIL_REAP_MS = 2 * 60 * 60 * 1000;

/**
 * Idempotent daily maintenance reaper:
 * (a) fails runs stuck `status = 'running'` with `updatedAt` (and `heartbeatAt`) older than 6 hours (`failureCode: "stale_run_reaped"`),
 *     and after commit cleans up parked ShopAccountDO fetches,
 * (b) clears `Email.status = 'researching'` back to `'completed'` (if already linked/imported) or `'unsettled'` when `runId` is null or points to an ended/retired Run older than 2 hours (or just reaped),
 * (c) releases orphaned `waiting` / `source_held` emails whose holding Run already ended.
 */
async function reapStaleRunsAndOrphanedEmails(db: Database): Promise<void> {
  const now = new Date();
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
        // Respect scheduled provider rate-limit / quiet-hours waits recorded on the Run.
        sql`(${run.progress}->>'waitingUntil' IS NULL OR NOT pg_input_is_valid(${run.progress}->>'waitingUntil', 'timestamp with time zone') OR (${run.progress}->>'waitingUntil')::timestamptz < ${staleRunCutoff.toISOString()}::timestamptz)`,
        // A hosted Run gets a delivered recovery wake and its whole grace
        // window first, even when this pass's reconciliation failed.
        orphanRecoverySpentSql(now.toISOString()),
      ),
    )
    .returning({
      id: run.id,
      shortcode: run.shortcode,
      purpose: run.purpose,
      actorUserId: run.actorUserId,
      ledgerPartyId: run.ledgerPartyId,
    });

  for (const reaped of reapedRuns) await stopHostedRunWork(db, reaped);

  const endedStatusesSql = sql.join(
    ENDED_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );

  const researchingCleared = (
    await q.execute<{ id: string; status: "completed" | "unsettled" }>(sql`
      WITH candidates AS (
        SELECT "Email".id, "Email"."runId", "Email"."updatedAt", "Email".checksum,
          (
            EXISTS (SELECT 1 FROM (${emailLinkedPurchaseEvidenceSql("ignore")}) linked)
            OR EXISTS (
              SELECT 1 FROM "RunOperation" outcome
              WHERE outcome.kind = ${"target_outcome"}
                AND outcome.state = ${"completed"}
                AND outcome."hasMailOutcome" = true
                AND outcome."targetEntityId" = "Email".id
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
        AND ${notDeleted("target")}
        AND target.status = ${"researching"}
        AND target."runId" IS NOT DISTINCT FROM candidates."runId"
        AND target."updatedAt" = candidates."updatedAt"
        AND target.checksum IS NOT DISTINCT FROM candidates.checksum
      RETURNING 1
    `)
  ).rows;

  const orphanedSourceHeld = (
    await q.execute<{ runId: string }>(sql`
      WITH latest_outcome AS (
        SELECT DISTINCT ON (e.id)
          e.id,
          e."runId", e."updatedAt", e.checksum,
          outcome.result #> '{mailOutcome,judgment}' AS judgment
        FROM "Email" e
        JOIN "Run" holder ON holder.id = e."runId"
        JOIN "RunOperation" outcome ON outcome."runId" = e."runId"
          AND outcome.kind = ${"target_outcome"}
          AND outcome.state = ${"completed"}
          AND outcome."hasMailOutcome" = true
          AND outcome."targetEntityId" = e.id
          AND outcome.result #>> '{mailOutcome,checksum}' = e.checksum
        WHERE e.status = ${"unsettled"}
          AND ${notDeleted("e")}
          AND (holder.status IN (${endedStatusesSql}) OR holder."retiredAt" IS NOT NULL OR holder."deletedAt" IS NOT NULL)
        ORDER BY e.id, outcome."completedAt" DESC NULLS LAST, outcome.id DESC
      ),
      orphaned AS (
        SELECT id, "runId", "updatedAt", checksum
        FROM latest_outcome
        WHERE judgment->>'kind' = ${"unresolved"}
          AND judgment->>'category' = ${"source_held"}
          AND jsonb_typeof(judgment->'waitingOn') IS DISTINCT FROM 'object'
      )
      UPDATE "Email" target
      SET "runId" = NULL,
          status = ${"pending"},
          "updatedAt" = ${now.toISOString()}::timestamp
      FROM orphaned
      WHERE target.id = orphaned.id
        AND ${notDeleted("target")}
        AND target.status = ${"unsettled"}
        AND target."runId" = orphaned."runId"
        AND target."updatedAt" = orphaned."updatedAt"
        AND target.checksum IS NOT DISTINCT FROM orphaned.checksum
      RETURNING orphaned."runId" AS "runId"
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

  const changedEmails =
    researchingCleared.length > 0 || orphanedSourceHeld.length > 0;
  if (reapedRuns.length || changedEmails) {
    await recordChange(db, {
      kind: "source",
      categories: [
        ...(reapedRuns.length ? (["run"] as const) : []),
        ...(changedEmails ? (["email"] as const) : []),
      ],
    });
  }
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
  // Reconcile stranded hosted Runs BEFORE reaping so legacy >6h running Runs
  // receive an enqueued recovery wake and bounded grace window instead of
  // being immediately killed by the 6-hour reaper.
  await reconcileOrphanedHostedRuns(db).catch((error) => {
    log.warn("orphan_reconcile_before_maintenance_failed", {
      error: getErrorMessage(error),
    });
  });
  const admitted = await withTransactionDatabase(db, async (tx) => {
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
    await reapStaleRunsAndOrphanedEmails(tx);
    let active = await latestMaintenanceRun(tx, true);
    if (active && !manual && (await endBudgetPausedPass(tx, active.id)))
      active = await latestMaintenanceRun(tx, true);
    if (active) return { active: true as const };
    const id = await ensureRun(tx, actor, {
      purpose: "maintenance",
      trigger: manual ? "manual" : "scheduled",
      status: "running",
      ...(clientKey ? { clientKey } : {}),
      notes: manual ? "Maintenance run now" : "Nightly maintenance",
    });
    return { id, status: null };
  });
  if (!("active" in admitted) && admitted.status === null) {
    await pruneInvalidOpenVendorSenderQuestions(db).catch((error) => {
      log.warn("vendor_sender_prune_during_maintenance_failed", {
        error: getErrorMessage(error),
      });
    });
  }
  return admitted;
}
