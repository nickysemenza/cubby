import { AsyncLocalStorage } from "node:async_hooks";

import { type RunId, type UserId } from "@cubby/schemas/identifiers";
import {
  isExecutedRunPurpose,
  isMemberStartedRun,
  isStepRunPurpose,
  RUN_KINDS,
  runPurpose,
  runStatus,
  runTrigger,
  sweepRunInput,
  type RunStepDeclaration,
} from "@cubby/schemas/run-fields";
import {
  RUN_STEP_ERROR_SAMPLE,
  runStepErrors,
  runStepMeta,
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
import { and, asc, eq, exists, inArray, isNull, ne, sql } from "drizzle-orm";
import { isEqual } from "es-toolkit";
import { z } from "zod";

import { runFieldAnswerCounts } from "~/domains/run/server/repo/run-field-answers";
import { queueRunSummary } from "~/domains/run/server/repo/run-summary-job";
import { PASS_MEMBER_KEY } from "~/domains/run/server/repo/run-timing";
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
import { createAppError } from "~/server/errors/app-error";
import { recordChange } from "~/server/generic/changes/repo/change";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";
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

/** Whether any step of the Run has left the queue. */
export async function runStepStarted(db: Database, runId: RunId) {
  const steps = await listRunSteps(db, runId);
  return steps.some(
    (step) => step.state !== runStepState.enum.queued || step.pages > 0,
  );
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

export const sameRunInput = (a: unknown, b: unknown) =>
  stableJson(a ?? null) === stableJson(b ?? null);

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
          input: run.input,
        })
        .from(run)
        .where(eq(run.id, runId))
        .for("update");
      if (!lockedRun) return null;
      if (stableJson(lockedRun.input ?? null) !== snapshot.inputJson) {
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
 * The Run row is written first, so its lock orders every page against a
 * member's retry and the Run finishing.
 */
export async function recordRunStepPage(
  db: Database,
  runId: RunId,
  key: string,
  page: Parameters<typeof writeRunStepPage>[3],
): Promise<boolean> {
  return withTransactionDatabase(db, (tx) =>
    writeRunStepPage(tx, runId, key, page),
  );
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
          message: error.message,
        })),
      )
    : null;
  const now = new Date();
  // A recorded page is the Run's heartbeat: a long step otherwise reports
  // only its start and finish, so the Run read stale for the whole step.
  const [owner] = await getDb(db)
    .update(run)
    .set({ heartbeatAt: now })
    .where(
      and(
        eq(run.id, runId),
        exists(
          getDb(db)
            .select({ id: runStep.id })
            .from(runStep)
            .where(and(eq(runStep.runId, runId), eq(runStep.key, key))),
        ),
        // The Run may have stopped or been cancelled while the page ran.
        ...(page.requireRunning
          ? [
              eq(run.status, runStatus.enum.running),
              notDeleted(run),
              isNull(run.retiredAt),
            ]
          : []),
      ),
    )
    .returning({ id: run.id });
  if (!owner) return false;
  // Read after the lock, so an execution superseded while waiting stops here.
  await assertWorkflowEffect(db);
  await getDb(db)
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
    .where(and(eq(runStep.runId, runId), eq(runStep.key, key)));
  await recordChange(db, { kind: "projection", categories: ["run"] });
  return true;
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

/** Step keys declared for an executed step-ledger Run's purpose and input. */
export function plannedStepKeysForRun(
  purpose: string,
  input: unknown,
): ReadonlySet<string> {
  if (!isStepRunPurpose(purpose) || !isExecutedRunPurpose(purpose)) {
    return new Set();
  }
  const families =
    purpose === "sweep"
      ? new Set<string>(
          (sweepRunInput.safeParse(input).data?.families ?? []).map(
            (entry) => entry.family,
          ),
        )
      : null;
  const declarations: readonly RunStepDeclaration[] = RUN_KINDS[purpose].steps;
  return new Set(
    declarations
      .filter(
        (declaration) =>
          !families || !declaration.family || families.has(declaration.family),
      )
      .map((declaration) => declaration.key),
  );
}

/** Whether a RunStep row can be re-admitted by `retry_failed_slice`. */
export function isRetryableFailedStep(
  step: Pick<RunStepRow, "key" | "state" | "failed" | "meta">,
  plannedKeys: ReadonlySet<string>,
): boolean {
  return (
    isTerminalStep(step.state) &&
    (step.failed > 0 || step.state === runStepState.enum.failed) &&
    plannedKeys.has(step.key) &&
    !runStepMeta.safeParse(step.meta).data?.retired
  );
}

/** One failed step as a `retry_failed_slice` revision saw it. */
export type FailedStepSignature = {
  key: string;
  state: RunStepState;
  failed: number;
  retriedFailures: number;
};

export const failedStepSignature = (
  step: Pick<RunStepRow, "key" | "state" | "failed" | "meta">,
): FailedStepSignature => ({
  key: step.key,
  state: step.state,
  failed: step.failed,
  retriedFailures: Number(step.meta?.retriedFailures ?? 0),
});

/** Holds the Run row, which every step write, retry and finish takes first. */
async function lockStepLedger(tx: Database, runId: RunId) {
  const [locked] = await getDb(tx)
    .select({
      status: run.status,
      deletedAt: run.deletedAt,
      retiredAt: run.retiredAt,
    })
    .from(run)
    .where(eq(run.id, runId))
    .for("no key update");
  // A later statement, so it sees what committed while this waited.
  return { run: locked, steps: await listRunSteps(tx, runId) };
}

/**
 * Re-admits exactly the failed steps a member confirmed, or none of them when
 * one has changed since. A step that failed later, and a retained step without
 * a current executor, keep their failure ledger untouched.
 */
export async function reopenFailedRunSteps(
  db: Database,
  runId: RunId,
  confirmed: readonly FailedStepSignature[],
): Promise<RunStepRow[]> {
  return withTransactionDatabase(db, async (tx) => {
    const { steps } = await lockStepLedger(tx, runId);
    const current = new Map(
      steps.map((step) => [step.key, failedStepSignature(step)]),
    );
    const reopened: RunStepRow[] = [];
    for (const wanted of confirmed) {
      const next = isEqual(current.get(wanted.key), wanted)
        ? await reopenRunStep(tx, runId, wanted.key)
        : null;
      if (!next)
        throw createAppError(
          "RUN_CONTROL_REFUSED",
          "A failed step changed since you opened this command. Check the Run and try again.",
        );
      reopened.push(next);
    }
    return reopened;
  });
}

const isTerminalFieldEvaluate = (step: RunStepRow) =>
  step.key === "field_evaluate" && isTerminalStep(step.state);

const projectFieldEvaluateStep = (
  step: RunStepRow,
  answers: number,
): RunStepRow => {
  const input = step.meta?.input;
  const work = step.meta?.work;
  const current = work?.current;
  return {
    ...step,
    done: answers,
    found: answers,
    meta: {
      ...step.meta,
      ...(input?.mode === "count"
        ? { input: { ...input, total: answers } }
        : {}),
      ...(work && current?.phase === "field_evaluate"
        ? {
            work: {
              ...work,
              current: {
                ...current,
                processed: answers,
                total: answers,
                ratePerSecond:
                  current.processed === answers ? current.ratePerSecond : null,
              },
            },
          }
        : {}),
      tallies: { ...step.meta?.tallies, answers },
    },
  };
};

/** Steps with derived `left`, projecting persisted answers onto terminal `field_evaluate` steps. */
export async function readRunStepsForRuns(
  db: Database | DrizzleTransaction,
  runIds: readonly RunId[],
): Promise<RunStepRead[]> {
  const raw = await listRunStepsForRuns(db, [...runIds]);
  const terminalIds = [
    ...new Set(raw.filter(isTerminalFieldEvaluate).map((step) => step.runId)),
  ];
  const counts = terminalIds.length
    ? await runFieldAnswerCounts(db, terminalIds)
    : null;
  return raw.map((step) => {
    const projected =
      counts && isTerminalFieldEvaluate(step)
        ? projectFieldEvaluateStep(step, counts.get(step.runId) ?? 0)
        : step;
    return { ...projected, left: leftOf(projected) };
  });
}

/** Single-Run wrapper around `readRunStepsForRuns`; `listRunSteps` stays raw for drivers and retries. */
export async function readRunSteps(
  db: Database,
  runId: RunId,
): Promise<RunStepRead[]> {
  return readRunStepsForRuns(db, [runId]);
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

/**
 * Ends this attempt's Run once every step is terminal, judged on the ledger
 * under the Run lock. `conclude` announces the end and words it from those
 * steps. `reopened` means a member's retry landed first and there is work
 * again; `lost` means this attempt no longer owns a running Run.
 */
export async function finishStepRunRow(
  db: Database,
  runId: RunId,
  attempt: number,
  conclude: (
    tx: Database,
    steps: readonly RunStepRow[],
  ) => Promise<{ failedLabels: readonly string[]; routine: boolean }>,
): Promise<"finished" | "reopened" | "lost"> {
  return withTransactionDatabase(db, async (tx) => {
    const { run: locked, steps } = await lockStepLedger(tx, runId);
    if (
      locked?.status !== runStatus.enum.running ||
      locked.deletedAt !== null ||
      locked.retiredAt !== null
    )
      return "lost";
    if (steps.some((step) => !isTerminalStep(step.state))) return "reopened";
    const outcome = await conclude(tx, steps);
    const failed = outcome.failedLabels.length > 0;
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
    if (!finished) return "lost";
    await queueRunSummary(tx, runId);
    await recordChange(tx, {
      kind: finished.purpose === "derived_refresh" ? "projection" : "source",
      categories: ["run"],
      ringFromBackground: isMemberStartedRun(finished),
    });
    return "finished";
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

// A scheduled Sweep that still owes work.
const hostedScheduledSweep = (
  r: string,
) => sql`${sql.identifier(r)}.purpose = ${SWEEP}
  AND ${sql.identifier(r)}.trigger = ${SCHEDULED}
  AND (${sql.identifier(r)}.status = ${RUNNING} OR (${sql.identifier(r)}.status = ${PAUSED_AUTH} AND ${sql.identifier(r)}."failureCode" = ${"execution_limit"}))
  AND ${notDeleted(r)} AND ${sql.identifier(r)}."retiredAt" IS NULL`;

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
  const [target] = (
    await getDb(db).execute<{ id: RunId }>(sql`
      SELECT r.id
      FROM "Run" r
      WHERE r.id <> ${finished}::uuid
        AND ${hostedScheduledSweep("r")}
        AND ((r.progress->>'fundingWaitUntil') IS NULL OR (r.progress->>'fundingWaitUntil')::timestamptz <= now())
      ORDER BY r."createdAt", r.id LIMIT 1`)
  ).rows;
  if (!target) return;

  await repositoryAfterCommit(db, async () => {
    await enqueueBackgroundJob({
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "run_step",
      runId: target.id,
      purpose: "sweep",
      reason: "sweep_turn",
    }).catch(() => {
      // SILENT: Best-effort sweep handoff; scheduled sweep recheck wakes the next sweep on failure.
    });
  });
}

/**
 * Offers `parentRunId`'s newest scheduled Sweep no page has started to
 * `merge`, which returns its widened input or null to decline. A Sweep
 * spends under its parent's funding grant and actor, so it only gathers its
 * own parent's Products. A Sweep no import owns names the actor and cause it
 * must share in `owner`. The Run row is locked until the write commits, so no
 * page reads the input it replaces.
 */
export async function widenQueuedScheduledSweep(
  db: Database,
  parentRunId: RunId | null,
  merge: (input: SweepRunInput) => SweepRunInput | null,
  owner?: Pick<StepRunOwner, "actorUserId" | "channel" | "cause">,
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
          ${owner ? sql`AND r."actorUserId" = ${owner.actorUserId} AND r.channel = ${owner.channel} AND r.cause = ${owner.cause}` : sql``}
          AND NOT EXISTS (SELECT 1 FROM "RunStep" s WHERE s."runId" = r.id
            AND (s.state <> ${runStepState.enum.queued} OR s.pages > 0))
        ORDER BY r."createdAt" DESC, r.id DESC LIMIT 1
        FOR UPDATE OF r SKIP LOCKED`)
    ).rows;
    if (!queued) return null;
    // The step can start between that statement's snapshot and its lock. A new
    // statement sees it, and none can start while this holds the Run.
    if (await runStepStarted(tx, queued.id)) return null;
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

/** Runs `start` in one transaction, one at a time per member and parent, so
 * refreshes delivered together see each other's Sweep. */
export async function withRefreshTurn(
  db: Database,
  userId: UserId,
  parentRunId: RunId | null,
  start: (tx: Database) => Promise<void>,
) {
  await withTransactionDatabase(db, async (tx) => {
    const key = `cubby:taxonomy-refresh:${userId}:${parentRunId ?? ""}`;
    await getDb(tx).execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`,
    );
    await start(tx);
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
