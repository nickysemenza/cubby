import { AsyncLocalStorage } from "node:async_hooks";

import { type RunId } from "@cubby/schemas/identifiers";
import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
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
import { and, asc, eq, exists, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import {
  getDb,
  unwrapDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { repositoryAfterCommit } from "~/server/db/repository-access.boundary";
import { run, runStep } from "~/server/db/schema";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { recordChange } from "~/server/generic/changes/repo/change";
import { lockWrites, changed } from "~/server/kernel/api";
import { PASS_MEMBER_KEY } from "~/server/kernel/pass-timing";
import { retryDoCall } from "~/server/lib/do-retry";
import {
  getHouseholdMachineryStub,
  getRunStub,
} from "~/server/machinery/client";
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
  return listRunStepsForRuns(db, [runId]);
}

export async function listRunStepsForRuns(
  db: Database | DrizzleTransaction,
  runIds: RunId[],
) {
  if (!runIds.length) return [];
  return unwrapDb(db)
    .select()
    .from(runStep)
    .where(inArray(runStep.runId, runIds))
    .orderBy(asc(runStep.position));
}

const TERMINAL: readonly RunStepState[] = ["done", "failed"];
export const isTerminalStep = (state: RunStepState) => TERMINAL.includes(state);

function stableJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
  }
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

const hostedRunInputSnapshot = new AsyncLocalStorage<{
  runId: RunId;
  inputJson: string;
}>();

/**
 * Records the `Run.input` snapshot a hosted runner used to plan and freeze a
 * step, so `startRunStep` can lock the `Run` row `FOR UPDATE` and refuse to
 * start the step if a concurrent `widenQueuedScheduledSweep` updated `input`.
 */
export function withHostedRunInputSnapshot<T>(
  runId: RunId,
  input: unknown,
  work: () => Promise<T>,
): Promise<T> {
  return hostedRunInputSnapshot.run(
    { runId, inputJson: stableJson(input ?? null) },
    work,
  );
}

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
  const snapshot = hostedRunInputSnapshot.getStore();
  const enforceHostedInputLock =
    snapshot !== undefined && snapshot.runId === runId;
  const write = async (tx: Database) => {
    if (enforceHostedInputLock) {
      const [lockedRun] = await getDb(tx)
        .select({
          commitSeq: run.commitSeq,
          input: run.input,
        })
        .from(run)
        .where(eq(run.id, runId))
        .for("update");
      if (!lockedRun) return null;
      if (
        lockedRun.commitSeq !== null &&
        stableJson(lockedRun.input ?? null) !== snapshot.inputJson
      ) {
        return null;
      }
    }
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
  if (!hasWorkflowExecution() && !enforceHostedInputLock) return write(db);
  return withTransactionDatabase(db, async (tx) => {
    if (hasWorkflowExecution()) await assertWorkflowEffect(tx);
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
): Promise<boolean> {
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
    /** Number of pages to add to `RunStep.pages`; defaults to 1 (higher when flushing buffered DO cursor pages). */
    pageIncrement?: number;
    /** Guard the write against a Run that stopped/cancelled while the page ran. */
    requireRunning?: boolean;
  },
): Promise<boolean> {
  const delta = page.delta ?? {};
  const pageIncrement = Math.max(0, page.pageIncrement ?? 1);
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
      pages: sql`${runStep.pages} + ${pageIncrement}`,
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
    .where(
      and(
        eq(runStep.runId, runId),
        eq(runStep.key, key),
        ...(page.requireRunning
          ? [
              exists(
                getDb(db)
                  .select({ id: run.id })
                  .from(run)
                  .where(
                    and(
                      eq(run.id, runId),
                      eq(run.status, runStatus.enum.running),
                      notDeleted(run),
                      isNull(run.retiredAt),
                    ),
                  ),
              ),
            ]
          : []),
      ),
    )
    .returning({ id: runStep.id });
  if (!changed.length) return false;
  // A recorded page is the Run's heartbeat: a long step otherwise reports
  // only its start and finish, so the Run read stale for the whole step.
  await getDb(db)
    .update(run)
    .set({ heartbeatAt: now })
    .where(eq(run.id, runId));
  await recordChange(db, { kind: "projection", categories: ["run"] });
  return true;
}

/**
 * Flush an in-flight DO-hosted step cursor and any buffered empty-page count
 * back to Neon `RunStep` (used on cancellation or teardown so a later retry
 * on a fresh `RunDO` resumes from the exact page).
 */
export async function flushRunStepCursor(
  db: Database,
  runId: RunId,
  key: string,
  cursor: unknown,
  pendingPages = 0,
): Promise<boolean> {
  const increment = Math.max(0, pendingPages);
  const changed = await getDb(db)
    .update(runStep)
    .set({
      cursor,
      ...(increment > 0 && { pages: sql`${runStep.pages} + ${increment}` }),
    })
    .where(and(eq(runStep.runId, runId), eq(runStep.key, key)))
    .returning({ id: runStep.id });
  return changed.length > 0;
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
    const write = {
      table: run,
      entity: "run",
      ids: [runId],
      columns: ["status", "endedAt", "failureCode"],
    };
    // Revisions before the Run row, the order a kernel apply takes.
    await lockWrites(tx, write);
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
      await changed(tx, write);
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

// A scheduled Sweep that still owes work: unfinished and hosted on RunDO (`commitSeq IS NOT NULL`).
const hostedScheduledSweep = (
  r: string,
) => sql`${sql.identifier(r)}.purpose = ${SWEEP}
  AND ${sql.identifier(r)}.trigger = ${SCHEDULED}
  AND (${sql.identifier(r)}.status = ${RUNNING} OR (${sql.identifier(r)}.status = ${PAUSED_AUTH} AND ${sql.identifier(r)}."failureCode" = ${"execution_limit"}))
  AND ${notDeleted(r)} AND ${sql.identifier(r)}."retiredAt" IS NULL
  AND ${sql.identifier(r)}."commitSeq" IS NOT NULL`;

const sweepAttemptSchema = z.object({ attempt: z.number().int().positive() });

/**
 * Scheduled Sweeps run one at a time, oldest first: true while an older
 * scheduled Sweep is owed work and not paused on a future funding window.
 * A member's Sweep never waits; one a member promoted skips its place in line.
 */
export async function scheduledSweepAhead(db: Database, runId: RunId) {
  const result = await getDb(db).execute<{ ahead: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM "Run" own
      JOIN "Run" other ON other.id <> own.id AND ${notDeleted("other")} AND other."retiredAt" IS NULL
      WHERE own.id = ${runId}::uuid AND own.trigger = ${SCHEDULED} AND ${notDeleted("own")} AND own."retiredAt" IS NULL
        AND own."commitSeq" IS NOT NULL
        AND ${hostedScheduledSweep("other")}
        AND (other."createdAt", other.id) < (own."createdAt", own.id)
        AND (own.progress->>${PASS_MEMBER_KEY}) IS NULL
        AND ((other.progress->>'fundingWaitUntil') IS NULL OR (other.progress->>'fundingWaitUntil')::timestamptz <= now())
    ) AS ahead`);
  return result.rows[0]?.ahead ?? false;
}

/**
 * Brings the next scheduled Sweep in line forward once `finished` ends, so it
 * need not wait for its recheck.
 */
export async function wakeNextScheduledSweep(db: Database, finished: RunId) {
  const candidates = (
    await getDb(db).execute<{
      id: RunId;
      commitSeq: number;
      actorUserId: string;
      ledgerPartyId: string | null;
      input: unknown;
      progress: unknown;
    }>(sql`
      SELECT r.id, r."commitSeq", r."actorUserId", r."ledgerPartyId", r.input, r.progress
      FROM "Run" r
      WHERE r.id <> ${finished}::uuid
        AND ${hostedScheduledSweep("r")}
        AND ((r.progress->>'fundingWaitUntil') IS NULL OR (r.progress->>'fundingWaitUntil')::timestamptz <= now())
      ORDER BY r."createdAt", r.id LIMIT 25`)
  ).rows;
  if (!candidates.length) return;

  const hostedCandidates = candidates.map((row) => {
    const generation =
      sweepAttemptSchema.safeParse(row.progress).data?.attempt ?? 1;
    const memberRequested =
      typeof row.progress === "object" &&
      row.progress !== null &&
      PASS_MEMBER_KEY in row.progress &&
      row.progress[PASS_MEMBER_KEY] !== null &&
      row.progress[PASS_MEMBER_KEY] !== undefined;
    const parsedInput = sweepRunInput.safeParse(row.input).data;
    const actorInput: Record<string, unknown> = {
      kind: "sweep",
      actorUserId: row.actorUserId,
      ledgerPartyId: row.ledgerPartyId,
      families: parsedInput?.families.map((entry) => entry.family) ?? [],
    };
    return {
      id: row.id,
      generation,
      memberRequested,
      commitSeqBase: row.commitSeq,
      actorInput,
    };
  });
  await repositoryAfterCommit(db, async () => {
    const machinery = getHouseholdMachineryStub();
    let parkedIds: Set<string> | null = null;
    if (machinery) {
      const active: ActiveRunSummary[] | null = await retryDoCall(
        async (): Promise<ActiveRunSummary[]> =>
          machinery.listRuns({ includeFinished: false, limit: 200 }),
        { maxAttempts: 2 },
      ).catch(() => null);
      if (active) {
        parkedIds = new Set(
          active
            .filter(
              (entry) =>
                entry.waitingCause === "rate_limited" ||
                entry.waitingCause === "rate_limit" ||
                entry.waitingCause === "funding",
            )
            .map((entry) => entry.runId),
        );
      }
    }
    const target = hostedCandidates.find(
      (candidate) => !parkedIds?.has(candidate.id),
    );
    if (!target) return;
    const stub = getRunStub(target.id);
    if (!stub) return;
    await retryDoCall(
      async () => {
        const state = await stub.wake("sweep_turn");
        if (state.status === "empty") {
          await stub.start({
            runId: target.id,
            purpose: "sweep",
            generation: target.generation,
            trigger: "scheduled",
            memberRequested: target.memberRequested,
            commitSeqBase: target.commitSeqBase,
            neonRowConfirmed: true,
            input: target.actorInput,
          });
        }
      },
      { maxAttempts: 2 },
    ).catch(() => {
      // SILENT: RunDO backstop alarm covers delivery if DO wake fails transiently.
    });
  });
}

/**
 * Offers `parentRunId`'s newest scheduled Sweep no page has started to
 * `merge`, which returns its widened input or null to decline. A Sweep
 * spends under its parent's funding grant and actor, so it only gathers its
 * own parent's Products. The Run row is locked until the write commits, so no
 * page reads the input it replaces.
 */
export async function widenQueuedScheduledSweep(
  db: Database,
  parentRunId: RunId | null,
  merge: (input: SweepRunInput) => SweepRunInput | null,
): Promise<RunId | null> {
  return withTransactionDatabase(db, async (tx) => {
    const [queued] = (
      await getDb(tx).execute<{
        id: RunId;
        input: unknown;
      }>(sql`
        SELECT r.id, r.input FROM "Run" r
        WHERE r.purpose = ${SWEEP}
          AND r.trigger = ${SCHEDULED}
          AND r.status = ${RUNNING}
          AND ${notDeleted("r")}
          AND r."retiredAt" IS NULL
          AND r."parentRunId" IS NOT DISTINCT FROM ${parentRunId}::uuid
          AND r."commitSeq" IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM "RunStep" s WHERE s."runId" = r.id
            AND (s.state <> ${runStepState.enum.queued} OR s.pages > 0))
        ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1
        FOR UPDATE OF r SKIP LOCKED`)
    ).rows;
    if (!queued) return null;
    const stored = sweepRunInput.safeParse(queued.input);
    if (!stored.success) return null;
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
