import { type RunId } from "@cubby/schemas/identifiers";
import { kernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
  isMemberStartedRun,
  runPurpose,
  runStatus,
  runTrigger,
  sweepRunInput,
} from "@cubby/schemas/run-fields";
import {
  RUN_STEP_ERROR_SAMPLE,
  runStepErrors,
  runStepState,
  type RunStepCounts,
  type RunStepError,
  type RunStepMeta,
  type RunStepState,
} from "@cubby/schemas/run-step";
import {
  runWorkSamples,
  runWorkSample,
} from "@cubby/schemas/run-work-progress";
import { scrubErrorMessage } from "@cubby/worker-tracing/scrub-error-message";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import type { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  getDb,
  unwrapDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run, runStep } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import { recordChange } from "~/server/generic/changes/repo/change";
import { passEligibleAt } from "~/server/kernel/pass-timing";
import { passUnpromotedSql } from "~/server/kernel/pass-timing";
import { wakeAfterCommit } from "~/server/kernel/wake";
import {
  assertWorkflowEffect,
  currentRunExecution,
  hasWorkflowExecution,
} from "~/server/workflows/runs/execution";

export type RunStepRow = typeof runStep.$inferSelect;
type SweepRunInput = z.infer<typeof sweepRunInput>;
export type StepRunOwner = typeof run.$inferSelect;
export type RunStepDefinition = { key: string; label: string };
/** `left` is null for a step without a frozen count (a tally or an estimate). */
export type RunStepRead = RunStepRow & { left: number | null };

/** Creates a Run's ordered steps once; a relaunch keeps every count and cursor. */
export async function ensureRunSteps(
  db: Database,
  runId: RunId,
  steps: readonly RunStepDefinition[],
) {
  if (!steps.length) return;
  await getDb(db)
    .insert(runStep)
    .values(
      steps.map((step, position) => ({
        runId,
        key: step.key,
        label: step.label,
        position,
      })),
    )
    .onConflictDoNothing({ target: [runStep.runId, runStep.key] });
}

export async function listRunSteps(db: Database, runId: RunId) {
  return unwrapDb(db)
    .select()
    .from(runStep)
    .where(eq(runStep.runId, runId))
    .orderBy(asc(runStep.position));
}

/** Summary readers need only progress counters, timings and the frozen denominator mode. */
export async function listProgressSteps(
  db: Database | DrizzleTransaction,
  runIds: RunId[],
) {
  if (!runIds.length) return [];
  return unwrapDb(db)
    .select({
      runId: runStep.runId,
      key: runStep.key,
      label: runStep.label,
      state: runStep.state,
      position: runStep.position,
      found: runStep.found,
      done: runStep.done,
      skipped: runStep.skipped,
      failed: runStep.failed,
      startedAt: runStep.startedAt,
      updatedAt: runStep.updatedAt,
      meta: sql<{
        work?: RunStepMeta["work"];
        input?: { mode: string };
      } | null>`CASE WHEN ${runStep.meta} IS NOT NULL THEN jsonb_build_object(
      'work',${runStep.meta}->'work','input',CASE WHEN ${runStep.meta}->'input' IS NOT NULL THEN jsonb_build_object('mode',${runStep.meta}#>>'{input,mode}') END) END`,
    })
    .from(runStep)
    .where(inArray(runStep.runId, runIds))
    .orderBy(asc(runStep.position));
}

const TERMINAL: readonly RunStepState[] = ["done", "failed"];
export const isTerminalStep = (state: RunStepState) => TERMINAL.includes(state);

/**
 * Moves a queued or paused step to running. `frozen` is the population a
 * step counts once per generation; a resumed or retried step passes null.
 */
export async function startRunStep(
  db: Database,
  runId: RunId,
  key: string,
  frozen: { found: number; input: NonNullable<RunStepMeta["input"]> } | null,
) {
  const write = async (tx: Database) => {
    const [row] = await getDb(tx)
      .update(runStep)
      .set({
        state: "running",
        pausedReason: null,
        pausedUntil: null,
        startedAt: sql`coalesce(${runStep.startedAt}, ${new Date()})`,
        ...(frozen && {
          found: frozen.found,
          meta: sql`coalesce(${runStep.meta}, '{}'::jsonb) || ${JSON.stringify({ input: frozen.input })}::jsonb`,
        }),
      })
      .where(
        and(
          eq(runStep.runId, runId),
          eq(runStep.key, key),
          inArray(runStep.state, ["queued", "paused"]),
        ),
      )
      .returning();
    return row ?? null;
  };
  if (!hasWorkflowExecution()) return write(db);
  return withTransactionDatabase(db, async (tx) => {
    await assertWorkflowEffect(tx);
    return write(tx);
  });
}

/**
 * Applies one page's outcome in a single statement: counts are increments so a
 * page is recorded once per committed write, errors keep the newest sample.
 */
export async function recordRunStepPage(
  db: Database,
  runId: RunId,
  key: string,
  page: Parameters<typeof writeRunStepPage>[3],
) {
  if (!hasWorkflowExecution()) return writeRunStepPage(db, runId, key, page);
  return withTransactionDatabase(db, async (tx) => {
    await assertWorkflowEffect(tx);
    return writeRunStepPage(tx, runId, key, page);
  });
}

async function writeRunStepPage(
  db: Database,
  runId: RunId,
  key: string,
  page: {
    delta?: Partial<Omit<RunStepCounts, "found">>;
    errors?: readonly RunStepError[];
    cursor?: unknown;
    state?: RunStepState;
    pausedReason?: string | null;
    pausedUntil?: Date | null;
    meta?: RunStepMeta;
  },
) {
  const delta = page.delta ?? {};
  const failedRefs = (page.errors ?? []).flatMap((error) =>
    error.ref ? [error.ref] : [],
  );
  const errors = page.errors?.length
    ? runStepErrors.parse(
        page.errors.slice(-RUN_STEP_ERROR_SAMPLE).map((error) => ({
          ...error,
          message: scrubErrorMessage(error.message),
        })),
      )
    : null;
  const now = new Date();
  const changed = await getDb(db)
    .update(runStep)
    .set({
      done: sql`${runStep.done} + ${delta.done ?? 0}`,
      failed: sql`${runStep.failed} + ${delta.failed ?? 0}`,
      skipped: sql`${runStep.skipped} + ${delta.skipped ?? 0}`,
      pages: sql`${runStep.pages} + 1`,
      ...(errors && {
        errors: sql`(SELECT coalesce(jsonb_agg(e ORDER BY ord), '[]'::jsonb) FROM (SELECT e, ord FROM jsonb_array_elements(${runStep.errors} || ${JSON.stringify(errors)}::jsonb) WITH ORDINALITY AS t(e, ord) ORDER BY ord DESC LIMIT ${RUN_STEP_ERROR_SAMPLE}) newest)`,
      }),
      ...(page.cursor !== undefined && { cursor: page.cursor }),
      ...(page.pausedReason !== undefined && {
        pausedReason: page.pausedReason,
      }),
      ...(page.pausedUntil !== undefined && { pausedUntil: page.pausedUntil }),
      ...((page.meta || failedRefs.length) && {
        meta: sql`coalesce(${runStep.meta}, '{}'::jsonb) || ${JSON.stringify(page.meta ?? {})}::jsonb
          || jsonb_build_object('failedRefs', coalesce(${runStep.meta}->'failedRefs', '[]'::jsonb) || ${JSON.stringify(failedRefs)}::jsonb)`,
      }),
      ...(page.state && {
        state: page.state,
        ...(page.state === "running" && {
          startedAt: sql`coalesce(${runStep.startedAt}, ${now})`,
        }),
        ...(isTerminalStep(page.state) && { endedAt: now }),
      }),
    })
    .where(and(eq(runStep.runId, runId), eq(runStep.key, key)))
    .returning({ id: runStep.id });
  if (changed.length)
    await recordChange(db, { kind: "projection", categories: ["run"] });
}

/** Re-admits a failed step: its failures become work again, counts stay history. */
export async function reopenRunStep(
  db: Database,
  runId: RunId,
  key: string,
): Promise<RunStepRow | null> {
  const workKey = runWorkSamples.keyof().enum;
  const itemKey = runWorkSample.keyof().enum;
  const currentWork = sql`${runStep.meta}->'work'->${workKey.current}`;
  const retryWork = sql`CASE WHEN ${currentWork} IS NULL THEN '{}'::jsonb ELSE
    jsonb_build_object('work', (${runStep.meta}->'work') || jsonb_build_object(${workKey.current}::text, ${currentWork} ||
      jsonb_build_object(${itemKey.finished}::text, false, 'failures', 0,
        'processed', greatest(0, (${currentWork}->>'processed')::int - (${currentWork}->>'failures')::int),
        'sampledAt', ${new Date().toISOString()}::text))) END`;
  const [row] = await getDb(db)
    .update(runStep)
    .set({
      state: "queued",
      failed: 0,
      endedAt: null,
      pausedReason: null,
      pausedUntil: null,
      meta: sql`coalesce(${runStep.meta}, '{}'::jsonb) || jsonb_build_object('capacityUntil', null, 'retriedFailures', coalesce((${runStep.meta}->>'retriedFailures')::int, 0) + ${runStep.failed}, 'retryRefs', coalesce(${runStep.meta}->'failedRefs', '[]'::jsonb), 'failedRefs', '[]'::jsonb) || ${retryWork}`,
      errors: sql`'[]'::jsonb`,
    })
    .where(
      and(
        eq(runStep.runId, runId),
        eq(runStep.key, key),
        sql`(${runStep.failed} > 0 OR ${runStep.state} = ${runStepState.enum.failed})`,
        inArray(runStep.state, ["done", "failed"]),
      ),
    )
    .returning();
  return row ?? null;
}

/** Steps with their derived `left`, in order. */
export async function readRunSteps(
  db: Database,
  runId: RunId,
): Promise<RunStepRead[]> {
  return (await listRunSteps(db, runId)).map((step) => ({
    ...step,
    left: leftOf(step),
  }));
}

export const leftOf = (step: RunStepRow) =>
  step.meta?.input && step.meta.input.mode !== "count"
    ? null
    : Math.max(
        step.found -
          step.done -
          step.failed -
          step.skipped -
          (step.meta?.tallies?.removed ?? 0),
        0,
      );

/** Holds while the current execution still owns its Run. */
const attemptIs = (_attempt: number) =>
  currentRunExecution()?.live ?? sql`false`;

/** Pauses this attempt's Run for a budget or authorization window. */
export async function pauseStepRun(
  db: Database,
  runId: RunId,
  attempt: number,
  reason: string,
) {
  const [paused] = await getDb(db)
    .update(run)
    .set({
      status: "paused_auth",
      failureCode: "execution_limit",
      dispatchError: reason,
    })
    .where(
      and(eq(run.id, runId), eq(run.status, "running"), attemptIs(attempt)),
    )
    .returning({ id: run.id });
  return Boolean(paused);
}

/** Ends this attempt's Run once every step is terminal. */
export async function finishStepRunRow(
  db: Database,
  runId: RunId,
  attempt: number,
  outcome: {
    failedLabels: readonly string[];
    routine: boolean;
  },
) {
  return withTransactionDatabase(db, async (tx) => {
    const failed = outcome.failedLabels.length > 0;
    const kernel = await import("~/server/kernel/api");
    const write = {
      table: run,
      entity: "run",
      ids: [runId],
      columns: ["status", "endedAt", "failureCode"],
    };
    // Revisions before the Run row, the order a kernel apply takes.
    await kernel.lockWrites(tx, write);
    const [finished] = await getDb(tx)
      .update(run)
      .set({
        status: failed ? "needs_review" : "completed",
        endedAt: new Date(),
        failureCode: failed ? "step_failures" : null,
        dispatchError: failed
          ? `${outcome.failedLabels.join(", ")} recorded failures`
          : null,
        routine: outcome.routine,
      })
      .where(
        and(eq(run.id, runId), eq(run.status, "running"), attemptIs(attempt)),
      )
      .returning({ id: run.id, purpose: run.purpose, trigger: run.trigger });
    if (finished) {
      await kernel.emitWrites(tx, write);
      await recordChange(tx, {
        kind: finished.purpose === "derived_refresh" ? "projection" : "source",
        categories: ["run"],
        ringFromBackground: isMemberStartedRun(finished),
      });
    }
    return Boolean(finished);
  });
}

export async function readStepRunOwner(db: Database, runId: RunId) {
  const [owner] = await getDb(db)
    .select({
      id: run.id,
      purpose: run.purpose,
      input: run.input,
      status: run.status,
      failureCode: run.failureCode,
    })
    .from(run)
    .where(eq(run.id, runId));
  return owner ?? null;
}

const SWEEP = sqlEnumConstant(runPurpose, "sweep");
const SCHEDULED = sqlEnumConstant(runTrigger, "scheduled");
const RUNNING = sqlEnumConstant(runStatus, "running");
const PAUSED_AUTH = sqlEnumConstant(runStatus, "paused_auth");

// A scheduled Sweep that still owes work: unfinished, with a Pass that has
// attempts left. An exhausted or cancelled one holds no other Sweep back.
const liveScheduledSweep = (
  r: string,
  p: string,
) => sql`${sql.identifier(r)}.purpose = ${SWEEP}
  AND ${sql.identifier(r)}.trigger = ${SCHEDULED} AND ${sql.identifier(r)}.status IN (${RUNNING}, ${PAUSED_AUTH})
  AND ${notDeleted(r)} AND ${livePass(p)}`;
const livePass = (p: string) => sql`${sql.identifier(p)}."doneAt" IS NULL
  AND ${sql.identifier(p)}."cancelledAt" IS NULL AND ${sql.identifier(p)}.attempts < ${sql.identifier(p)}."maxAttempts"`;
const runPass = (r: string, p: string) =>
  sql`"Pass" ${sql.identifier(p)} ON ${sql.identifier(p)}.name = ${RUN_EXECUTE_PASS} AND ${sql.identifier(p)}.key = ${sql.identifier(r)}.id::text`;

/**
 * Scheduled Sweeps run one at a time, oldest first: true while an older
 * scheduled Sweep is due or another scheduled Sweep holds its page
 * claim right now (an older Sweep resumed after a newer one started). A
 * member's Sweep never waits; one a member promoted skips its place in line
 * but still never runs a page beside another.
 */
export async function scheduledSweepAhead(db: Database, runId: RunId) {
  const result = await getDb(db).execute<{ ahead: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM "Run" own
      JOIN ${runPass("own", "op")}
      JOIN "Run" other ON other.id <> own.id AND ${notDeleted("other")}
      JOIN ${runPass("other", "p")}
      WHERE own.id = ${runId}::uuid AND own.trigger = ${SCHEDULED} AND ${notDeleted("own")}
        AND ${liveScheduledSweep("other", "p")}
        AND (((other."createdAt", other.id) < (own."createdAt", own.id)
            AND ${passUnpromotedSql(sql`op`)} AND (p."claimDeadline" IS NULL OR p."claimDeadline" <= now()) AND ${passEligibleAt(sql`p`)} <= now())
          OR (p."claimDeadline" > now() AND (op."claimDeadline" IS NULL OR (p."claimDeadline", other.id) < (op."claimDeadline", own.id))))
    ) AS ahead`);
  return result.rows[0]?.ahead ?? false;
}

/**
 * Brings the next scheduled Sweep in line forward once `finished` ends, so it
 * need not wait for its recheck. The bumped version keeps a page that is
 * checking its turn right now from replacing this wake with its recheck.
 */
export async function wakeNextScheduledSweep(db: Database, finished: RunId) {
  const woken = await getDb(db).execute<{ automatic: boolean }>(sql`
    UPDATE "Pass" SET "availableAt" = least("availableAt", now()),
      "waitCause" = NULL, "wakeVersion" = "wakeVersion" + 1, "updatedAt" = now()
    WHERE name = ${RUN_EXECUTE_PASS} AND ("waitCause" IS NULL OR "waitCause" = ${kernelWaitCause.enum.sweep_turn}) AND "lastError" IS NULL AND "transientFailures" = 0 AND ${livePass("Pass")}
      AND ("availableAt" > now() OR "claimToken" IS NOT NULL)
      AND key = (
        SELECT r.id::text FROM "Run" r JOIN ${runPass("r", "p")}
        WHERE ${liveScheduledSweep("r", "p")} AND (p."waitCause" = ${kernelWaitCause.enum.sweep_turn} OR (p."waitCause" IS NULL AND p."claimToken" IS NOT NULL)) AND p."lastError" IS NULL AND p."transientFailures" = 0 AND r.id <> ${finished}::uuid
        ORDER BY r."createdAt", r.id LIMIT 1)
    RETURNING "admittedAt" IS NULL AS automatic`);
  if (woken.rows[0])
    await wakeAfterCommit(db, { routine: woken.rows[0].automatic });
}

/**
 * Offers `parentRunId`'s newest scheduled Sweep no page has started to
 * `merge`, which returns its widened input or null to decline. A Sweep
 * spends under its parent's funding grant and actor, so it only gathers its
 * own parent's Products. The Run and its Pass are
 * locked until the write commits, and a page starts only under a claim of
 * that Pass, so no page reads the input it replaces.
 */
export async function widenQueuedScheduledSweep(
  db: Database,
  parentRunId: RunId | null,
  merge: (input: SweepRunInput) => SweepRunInput | null,
): Promise<RunId | null> {
  return withTransactionDatabase(db, async (tx) => {
    const [queued] = (
      await getDb(tx).execute<{ id: RunId; input: unknown }>(sql`
        SELECT r.id, r.input FROM "Run" r JOIN ${runPass("r", "p")}
        WHERE ${liveScheduledSweep("r", "p")} AND r.status = ${RUNNING}
          AND r."parentRunId" IS NOT DISTINCT FROM ${parentRunId}::uuid
          AND p."claimToken" IS NULL
          AND NOT EXISTS (SELECT 1 FROM "RunStep" s WHERE s."runId" = r.id
            AND (s.state <> ${runStepState.enum.queued} OR s.pages > 0))
        ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1
        FOR UPDATE OF r, p SKIP LOCKED`)
    ).rows;
    const stored = sweepRunInput.safeParse(queued?.input);
    if (!queued || !stored.success) return null;
    const input = merge(stored.data);
    if (!input) return null;
    await getDb(tx)
      .update(run)
      .set({ input, updatedAt: new Date() })
      .where(eq(run.id, queued.id));
    return queued.id;
  });
}

/** Another unfinished Run of a purpose that allows only one at a time. */
export async function otherActiveRun(
  db: Database,
  purpose: typeof run.$inferSelect.purpose,
  runId: RunId,
) {
  const [row] = await getDb(db)
    .select({ shortcode: run.shortcode })
    .from(run)
    .where(
      and(
        eq(run.purpose, purpose),
        inArray(run.status, ["running", "paused_auth"]),
        ne(run.id, runId),
      ),
    )
    .limit(1);
  return row?.shortcode ?? null;
}
