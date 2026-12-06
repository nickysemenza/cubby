import { runEntityId } from "@cubby/schemas/identifiers";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  sql,
  type SQL,
} from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";
import { MAIL_DISCOVERY_COMPACT_PROGRESS_KEYS } from "~/server/domains/maintenance/repo/machinery-retention";
import { queueMailAdmissionRelease } from "~/server/domains/purchase-import/repo/gmail/mail-admission-release";
import { withPassPage } from "~/server/kernel/context";
import {
  WorkflowInterruptedError,
  withWorkflowExecution,
} from "~/server/workflows/runs/execution";

import type { HostedRunPurpose } from "./rpc";

export type RunCommitFenceResult =
  | { outcome: "advanced"; commitSeq: number }
  | { outcome: "already_landed"; commitSeq: number }
  | { outcome: "stopped"; status: string | null }
  | { outcome: "superseded"; currentAttempt: number | null };

const qb = new QueryBuilder();

/** SQL predicate that holds while this RunDO generation still owns the Neon Run row. */
function hostedRunLiveSql(
  targetRunId: string,
  generation: number,
): SQL<boolean> {
  const id = runEntityId.parse(targetRunId);
  return sql<boolean>`${exists(
    qb
      .select({ one: sql`1` })
      .from(run)
      .where(
        and(
          eq(run.id, id),
          isNotNull(run.commitSeq),
          inArray(run.status, ["running", "paused", "paused_auth"]),
          sql`COALESCE((${run.progress}->>'attempt')::int, 1) = ${generation}`,
          notDeleted(run),
          isNull(run.retiredAt),
        ),
      ),
  )}`;
}

type RunStatus = (typeof run.$inferSelect)["status"];

/**
 * Compare-and-swap `Run.commitSeq` inside an open Neon transaction AFTER taking
 * the required household lane gate. Never call before `enterHouseholdGate`.
 */
export async function advanceRunCommitSeq(
  tx: Database,
  input: {
    runId: string;
    expectedSeq: number;
    nextSeq: number;
    generation: number;
    allowedStatuses?: readonly RunStatus[];
  },
): Promise<RunCommitFenceResult> {
  const id = runEntityId.parse(input.runId);
  const statuses: readonly RunStatus[] = input.allowedStatuses ?? [
    "running",
    "paused",
  ];
  const [updated] = await getDb(tx)
    .update(run)
    .set({
      commitSeq: input.nextSeq,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(run.id, id),
        eq(run.commitSeq, input.expectedSeq),
        inArray(run.status, [...statuses]),
        notDeleted(run),
        isNull(run.retiredAt),
        sql`COALESCE((${run.progress}->>'attempt')::int, 1) = ${input.generation}`,
      ),
    )
    .returning({ commitSeq: run.commitSeq });

  if (updated && updated.commitSeq !== null) {
    return { outcome: "advanced", commitSeq: updated.commitSeq };
  }

  const [row] = await getDb(tx)
    .select({
      commitSeq: run.commitSeq,
      status: run.status,
      deletedAt: run.deletedAt,
      retiredAt: run.retiredAt,
      attempt: sql<number | null>`(${run.progress}->>'attempt')::int`,
    })
    .from(run)
    .where(eq(run.id, id))
    .limit(1);

  if (!row || row.deletedAt || row.retiredAt) {
    return { outcome: "stopped", status: row?.status ?? null };
  }
  const currentAttempt = row.attempt ?? 1;
  if (currentAttempt !== input.generation) {
    return { outcome: "superseded", currentAttempt };
  }
  if (row.commitSeq !== null && row.commitSeq >= input.nextSeq) {
    return { outcome: "already_landed", commitSeq: row.commitSeq };
  }
  if (!statuses.includes(row.status)) {
    return { outcome: "stopped", status: row.status };
  }
  return { outcome: "superseded", currentAttempt };
}

/**
 * Verify this RunDO generation still owns the Neon Run row inside an open
 * transaction (without advancing `commitSeq` — used by per-message writers in
 * mail_discovery whose natural keys already deduplicate writes).
 */
async function assertHostedRunLiveInTx(
  tx: Database,
  input: { runId: string; generation: number },
): Promise<void> {
  const [row] = await getDb(tx)
    .execute<{ ok: boolean }>(
      sql`SELECT ${hostedRunLiveSql(input.runId, input.generation)} AS ok`,
    )
    .then((r) => r.rows);
  if (!row?.ok) {
    throw new WorkflowInterruptedError("superseded");
  }
}

/**
 * Persist a RunDO-originated terminal status (`completed` / `failed` / `cancelled`)
 * into Neon fenced on `(id, commitSeq IS NOT NULL, attempt = generation, live status)`.
 * Also queues `mail_discovery` admission release inside the same transaction when
 * transitioning a live mail_discovery Run out of `running` / `paused`.
 */
export async function flushHostedRunTerminalToNeon(
  db: Database,
  input: {
    runId: string;
    purpose: HostedRunPurpose;
    generation: number;
    status: "completed" | "failed" | "cancelled";
    detail: string | null;
  },
): Promise<"flushed" | "already_terminal" | "superseded"> {
  const id = runEntityId.parse(input.runId);
  const neonStatus: RunStatus =
    input.status === "completed" ? "completed" : "failed";
  const failureCode =
    input.status === "completed"
      ? null
      : input.status === "cancelled"
        ? "user_cancelled"
        : "execution_failed";

  const outcome = await withTransactionDatabase(db, async (tx) => {
    const [updated] = await getDb(tx)
      .update(run)
      .set({
        status: neonStatus,
        endedAt: new Date(),
        ...(failureCode ? { failureCode } : {}),
        ...(input.detail ? { dispatchError: input.detail.slice(0, 500) } : {}),
        ...(input.purpose === "mail_discovery"
          ? {
              progress: sql`CASE WHEN ${run.progress} IS NOT NULL AND jsonb_typeof(${run.progress}) = 'object' THEN ${run.progress} - ${textArrayParam(MAIL_DISCOVERY_COMPACT_PROGRESS_KEYS)} ELSE ${run.progress} END`,
            }
          : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(run.id, id),
          isNotNull(run.commitSeq),
          inArray(run.status, ["running", "paused", "paused_auth"]),
          notDeleted(run),
          isNull(run.retiredAt),
          sql`COALESCE((${run.progress}->>'attempt')::int, 1) = ${input.generation}`,
        ),
      )
      .returning({ id: run.id, purpose: run.purpose });

    if (updated) {
      if (updated.purpose === "mail_discovery") {
        await queueMailAdmissionRelease(tx, updated.id);
      }
      return "flushed" as const;
    }

    const [row] = await getDb(tx)
      .select({
        status: run.status,
        deletedAt: run.deletedAt,
        retiredAt: run.retiredAt,
        attempt: sql<number | null>`(${run.progress}->>'attempt')::int`,
      })
      .from(run)
      .where(eq(run.id, id))
      .limit(1);

    if (!row || row.deletedAt || row.retiredAt)
      return "already_terminal" as const;
    if ((row.attempt ?? 1) !== input.generation) return "superseded" as const;
    if (
      row.status !== "running" &&
      row.status !== "paused" &&
      row.status !== "paused_auth"
    ) {
      return "already_terminal" as const;
    }
    return "superseded" as const;
  });

  if (
    input.purpose === "sweep" &&
    (outcome === "flushed" || outcome === "already_terminal")
  ) {
    try {
      const { wakeNextScheduledSweep } =
        await import("~/server/domains/run/repo/run-step");
      await withTransactionDatabase(db, (tx) => wakeNextScheduledSweep(tx, id));
    } catch {
      // SILENT: Best-effort sweep handoff; scheduled sweep recheck wakes the next sweep on failure.
    }
  }

  return outcome;
}

/**
 * Wrap a RunDO turn in `withPassPage` + `withWorkflowExecution` so domain code
 * sees the right work budget, live SQL predicate, and cancel/fence hooks.
 */
export async function withHostedRunExecution<T>(
  input: {
    runId: string;
    generation: number;
    memberRequested: boolean;
    attempts: number;
    isCancelled: () => boolean;
    fenceTx?: (tx: Database) => Promise<void>;
  },
  work: () => Promise<T>,
): Promise<T> {
  const live = hostedRunLiveSql(input.runId, input.generation);
  return withPassPage(
    !input.memberRequested,
    input.attempts,
    () =>
      withWorkflowExecution(
        {
          runId: input.runId,
          attempt: input.generation,
          live,
          recovered: input.attempts > 0,
          claim: {
            check: async () => {
              if (input.isCancelled()) {
                throw new WorkflowInterruptedError("cancelled");
              }
            },
            fence: async (tx) => {
              if (input.isCancelled()) {
                throw new WorkflowInterruptedError("cancelled");
              }
              if (input.fenceTx) {
                await input.fenceTx(tx);
              } else {
                await assertHostedRunLiveInTx(tx, {
                  runId: input.runId,
                  generation: input.generation,
                });
              }
            },
          },
        },
        work,
      ),
    { canShrink: false, writeBudget: "page" },
  );
}
