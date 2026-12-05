import type { ExecutionWaitReason } from "@cubby/schemas/execution";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import type { KernelWaitCause } from "@cubby/schemas/kernel/machinery";
import { RUN_ASK_OUTCOME_WAIT } from "@cubby/schemas/run-fields";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { findErrorCause } from "~/lib/error-diagnostics";
import { quietHoursEnd } from "~/lib/household-date";
import { findFundingWait } from "~/server/ai/budget";
import {
  GatewayProviderStopError,
  isGatewayAdmissionWait,
} from "~/server/ai/gateway-egress-client";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { run as runTable } from "~/server/db/retained-tables";
import {
  readRun,
  writeRunningAttemptProgress,
  type RunRow,
} from "~/server/domains/run/repo/ai-work-state";
import { pendingFundingResumeAt } from "~/server/domains/run/repo/execution-context";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import {
  listRunSteps,
  scheduledSweepAhead,
  wakeNextScheduledSweep,
  withHostedRunInputSnapshot,
} from "~/server/domains/run/repo/run-step";
import { AskUnknownError, registerUnknownAskWait } from "~/server/kernel/api";
import { classifyWorkFailure } from "~/server/kernel/failure";
import { retryDoCall } from "~/server/lib/do-retry";
import type { ProviderGateAcquireResult } from "~/server/machinery/provider-gate/rpc";
import {
  assertWorkflowEffect,
  isWorkflowInterrupted,
} from "~/server/workflows/runs/execution";
import {
  resumeClaimedWorkflowRun,
  runFailureText,
} from "~/server/workflows/runs/lifecycle";
import { advanceHostedStepRun } from "~/server/workflows/runs/run-pass";

import { withHostedRunExecution } from "./fence";
import type { RunActorHost, RunTurnOutcome } from "./host";

type StepRunnerPurpose = "sweep" | "maintenance";

const MACHINERY_LOCATION_HINT = "wnam" as const;
const AI_GATEWAY_KEY = "ai:gateway";
const MAX_RUNNER_ATTEMPTS = 8;
const SWEEP_TURN_RETRY_MS = 15 * 60_000;
const ANSWER_WAIT_RECOVERY_MS = 15 * 60_000;
const PROBE_BACKSTOP_MS = 30 * 60_000;
const WAIT_BACKSTOP_MS = 30 * 60_000;

const progressAttemptSchema = z.object({
  attempt: z.number().int().nonnegative(),
});

interface StepTurnContext {
  db: Database;
  host: RunActorHost;
  runId: RunId;
  purpose: StepRunnerPurpose;
  generation: number;
  priority: number;
  params: { runId: RunId; attempt: number; purpose: StepRunnerPurpose };
}

function resolvePriority(host: RunActorHost): number {
  if (host.meta.memberRequested) return 100;
  if (host.meta.trigger === "backfill") return 10;
  return 50;
}

function mapWaitReason(reason: ExecutionWaitReason): KernelWaitCause {
  if (reason === "ai_funding_window") return "funding";
  return reason;
}

function probeBackstopMs(host: RunActorHost): number {
  const minBackstop = Date.now() + PROBE_BACKSTOP_MS;
  if (host.meta.memberRequested) return minBackstop;
  const quietEnd = quietHoursEnd();
  return quietEnd ? Math.max(minBackstop, quietEnd.getTime()) : minBackstop;
}

function getGateStub(host: RunActorHost, gateKey: string) {
  const ns = host.env.PROVIDER_GATE;
  if (!ns) return null;
  return ns.get(ns.idFromName(gateKey), {
    locationHint: MACHINERY_LOCATION_HINT,
  });
}

async function parkOnProviderGate(
  host: RunActorHost,
  gateKey: string,
  options: {
    priority: number;
    readyAtMs?: number;
    cause: KernelWaitCause;
    detail?: string | null;
  },
): Promise<RunTurnOutcome> {
  const gate = getGateStub(host, gateKey);
  if (gate) {
    const acquired: ProviderGateAcquireResult | null = await retryDoCall(
      async (): Promise<ProviderGateAcquireResult> =>
        gate.acquireOrPark({
          runId: host.meta.runId,
          priority: options.priority,
          respectQuietHours: !host.meta.memberRequested,
          readyAtMs: options.readyAtMs,
          host: "run",
        }),
      { maxAttempts: 2 },
    ).catch(() => null);
    if (acquired && !acquired.ok) {
      const parsedRetryAt = acquired.retryAt
        ? Date.parse(acquired.retryAt)
        : Number.NaN;
      return {
        kind: "wait",
        cause: acquired.cause,
        retryAtMs: Number.isFinite(parsedRetryAt)
          ? parsedRetryAt
          : (options.readyAtMs ?? Date.now() + WAIT_BACKSTOP_MS),
        gateKey,
        detail: options.detail ?? acquired.detail,
      };
    }
  }
  return {
    kind: "wait",
    cause: options.cause,
    retryAtMs: options.readyAtMs ?? Date.now() + WAIT_BACKSTOP_MS,
    gateKey,
    detail: options.detail ?? null,
  };
}

async function parkRelayPass(
  tx: Database,
  input: {
    runId: RunId;
    purpose: StepRunnerPurpose;
    generation: number;
    availableAt: Date | "infinity";
    waitCause: KernelWaitCause | null;
  },
): Promise<void> {
  const cursor = {
    runId: input.runId,
    purpose: input.purpose,
    generation: input.generation,
  };
  const availableExpr =
    input.availableAt === "infinity"
      ? sql`'infinity'::timestamp`
      : sql`${input.availableAt.toISOString()}::timestamptz AT TIME ZONE 'UTC'`;
  await getDb(tx).execute(sql`
    INSERT INTO "Pass" (name, key, "runId", cursor, "availableAt", "waitCause")
    VALUES (
      ${RUN_EXECUTE_PASS},
      ${input.runId},
      ${input.runId}::uuid,
      ${JSON.stringify(cursor)}::jsonb,
      ${availableExpr},
      ${input.waitCause}
    )
    ON CONFLICT (name, key) DO UPDATE SET
      cursor = excluded.cursor,
      "availableAt" = excluded."availableAt",
      "waitCause" = excluded."waitCause",
      "doneAt" = NULL,
      "cancelledAt" = NULL,
      "claimToken" = NULL,
      "claimDeadline" = NULL,
      attempts = 0,
      "transientFailures" = 0,
      "wakeVersion" = "Pass"."wakeVersion" + 1,
      "updatedAt" = now()
  `);
}

async function wakeNextSweepIfNeeded(
  db: Database,
  purpose: StepRunnerPurpose,
  runId: RunId,
): Promise<void> {
  if (purpose !== "sweep") return;
  await withTransactionDatabase(db, async (tx) => {
    await wakeNextScheduledSweep(tx, runId);
  });
}

function mapTerminalStatus(row: RunRow): RunTurnOutcome | null {
  if (row.status === "completed") {
    return {
      kind: "terminal",
      status: "completed",
      neonTerminalConfirmed: true,
    };
  }
  if (row.status === "needs_review") {
    return {
      kind: "terminal",
      status: "failed",
      detail: row.dispatchError ?? row.failureCode,
      neonTerminalConfirmed: true,
    };
  }
  if (row.status === "failed" || row.status === "dispatch_failed") {
    return {
      kind: "terminal",
      status: row.failureCode === "user_cancelled" ? "cancelled" : "failed",
      detail: row.dispatchError ?? row.failureCode,
      neonTerminalConfirmed: true,
    };
  }
  return null;
}

async function holdStepRunForMember(
  db: Database,
  runId: RunId,
  reason: string | null,
): Promise<void> {
  await withTransactionDatabase(db, async (tx) => {
    await assertWorkflowEffect(tx);
    await getDb(tx)
      .update(runTable)
      .set({
        status: "paused",
        failureCode: null,
        ...(reason ? { dispatchError: reason } : {}),
      })
      .where(
        and(
          eq(runTable.id, runId),
          eq(runTable.status, "paused_auth"),
          eq(runTable.failureCode, "execution_limit"),
        ),
      );
  });
}

async function failExhaustedRun(
  db: Database,
  runId: RunId,
  purpose: StepRunnerPurpose,
  generation: number,
  message: string,
): Promise<boolean> {
  return withTransactionDatabase(db, async (tx) => {
    const kernel = await import("~/server/kernel/api");
    const write = {
      table: runTable,
      entity: "run",
      ids: [runId],
      columns: ["status", "endedAt", "failureCode"],
    };
    await kernel.lockWrites(tx, write);
    const [failed] = await getDb(tx)
      .update(runTable)
      .set({
        status: "failed",
        endedAt: new Date(),
        failureCode: "job_failed",
        dispatchError: message,
        progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || '{"phase":"failed"}'::jsonb`,
      })
      .where(
        and(
          eq(runTable.id, runId),
          eq(runTable.status, "running"),
          sql`coalesce((${runTable.progress}->>'attempt')::int, 1) = ${generation}`,
        ),
      )
      .returning({ id: runTable.id });
    if (failed) {
      await kernel.emitWrites(tx, write);
    }
    if (purpose === "sweep") {
      await wakeNextScheduledSweep(tx, runId);
    }
    return Boolean(failed);
  });
}

async function resolvePreAdvanceWaitOrResume(
  ctx: StepTurnContext,
  before: RunRow,
): Promise<RunTurnOutcome | null> {
  if (
    before.status === "paused" &&
    before.failureCode !== RUN_ASK_OUTCOME_WAIT
  ) {
    return {
      kind: "paused",
      retryAtMs: null,
      detail: before.dispatchError ?? before.failureCode,
    };
  }
  if (
    before.status === "paused_auth" &&
    before.failureCode !== "execution_limit"
  ) {
    return {
      kind: "paused",
      retryAtMs: null,
      detail: before.dispatchError ?? before.failureCode,
    };
  }
  if (before.status === "paused_offline") {
    return {
      kind: "paused",
      retryAtMs: null,
      detail: before.dispatchError ?? before.failureCode,
    };
  }

  if (
    before.status === "paused" &&
    before.failureCode === RUN_ASK_OUTCOME_WAIT
  ) {
    await resumeClaimedWorkflowRun(ctx.db, ctx.params, "ask_outcome");
    return null;
  }

  if (
    before.status === "paused_auth" &&
    before.failureCode === "execution_limit"
  ) {
    const pending = await pendingFundingResumeAt(ctx.db, ctx.runId);
    const pausedStep = (await listRunSteps(ctx.db, ctx.runId)).find(
      (step) => step.state === "paused",
    );
    const now = Date.now();
    if (pending && pending.getTime() > now) {
      return parkOnProviderGate(ctx.host, AI_GATEWAY_KEY, {
        priority: ctx.priority,
        readyAtMs: pending.getTime(),
        cause: "funding",
        detail: before.dispatchError,
      });
    }
    if (pausedStep?.pausedUntil && pausedStep.pausedUntil.getTime() > now) {
      return {
        kind: "wait",
        cause: "provider_capacity",
        retryAtMs: pausedStep.pausedUntil.getTime(),
        detail: pausedStep.pausedReason ?? before.dispatchError,
      };
    }
    await resumeClaimedWorkflowRun(ctx.db, ctx.params, "funding_ready");
  }

  return null;
}

async function resolveFinishedOrLostOutcome(
  ctx: StepTurnContext,
  kind: "finished" | "lost",
): Promise<RunTurnOutcome> {
  const after = await readRun(ctx.db, ctx.runId);
  if (!after || after.deletedAt || after.retiredAt) {
    await wakeNextSweepIfNeeded(ctx.db, ctx.purpose, ctx.runId);
    return {
      kind: "terminal",
      status: "cancelled",
      neonTerminalConfirmed: true,
    };
  }
  const terminal = mapTerminalStatus(after);
  if (terminal) {
    await wakeNextSweepIfNeeded(ctx.db, ctx.purpose, ctx.runId);
    return terminal;
  }
  const storedAttempt = progressAttemptSchema.safeParse(after.progress).data
    ?.attempt;
  if (storedAttempt && storedAttempt > ctx.generation) {
    ctx.host.adoptGeneration(storedAttempt);
    return {
      kind: "continue",
      delayMs: 0,
      detail: "adopted_generation",
    };
  }
  if (
    after.status === "paused" ||
    after.status === "paused_auth" ||
    after.status === "paused_offline"
  ) {
    await wakeNextSweepIfNeeded(ctx.db, ctx.purpose, ctx.runId);
    return {
      kind: "paused",
      retryAtMs:
        after.status === "paused" && after.failureCode === RUN_ASK_OUTCOME_WAIT
          ? Date.now() + WAIT_BACKSTOP_MS
          : null,
      detail: after.dispatchError ?? after.failureCode,
    };
  }
  // Neon still reports the Run live (e.g., concurrent input widen or transient race);
  // recheck instead of tearing down an active RunDO.
  return {
    kind: "continue",
    delayMs: kind === "lost" ? 0 : 250,
    detail: kind === "lost" ? "lost_recheck" : "post_finish_recheck",
  };
}

async function handleUnknownAskError(
  ctx: StepTurnContext,
  ask: AskUnknownError,
): Promise<RunTurnOutcome> {
  const outcome = await withTransactionDatabase(ctx.db, async (tx) => {
    const registered = await registerUnknownAskWait(
      tx,
      ask.inputHash,
      {
        runId: ctx.runId,
        pass: { name: RUN_EXECUTE_PASS, key: ctx.runId },
        record: { entity: "run", id: ctx.runId },
      },
      () =>
        writeRunningAttemptProgress(tx, ctx.runId, ctx.generation, {
          status: "paused",
          failureCode: RUN_ASK_OUTCOME_WAIT,
          dispatchError:
            "Waiting for you to settle an AI request with an unknown outcome",
        }),
    );
    if (registered === "waiting") {
      await parkRelayPass(tx, {
        runId: ctx.runId,
        purpose: ctx.purpose,
        generation: ctx.generation,
        availableAt: "infinity",
        waitCause: null,
      });
      if (ctx.purpose === "sweep") {
        await wakeNextScheduledSweep(tx, ctx.runId);
      }
    }
    return registered;
  });
  if (outcome === "settled") {
    return { kind: "continue", delayMs: 50, detail: "ask_settled" };
  }
  if (outcome === "stopped") {
    return {
      kind: "terminal",
      status: "cancelled",
      detail: "ask_wait_stopped",
    };
  }
  return {
    kind: "paused",
    retryAtMs: Date.now() + WAIT_BACKSTOP_MS,
    detail: RUN_ASK_OUTCOME_WAIT,
  };
}

async function handleFundingOrProviderStop(
  ctx: StepTurnContext,
  error: unknown,
  funding: ReturnType<typeof findFundingWait>,
  providerStop: GatewayProviderStopError | undefined,
): Promise<RunTurnOutcome> {
  if (providerStop && !funding) {
    await writeRunningAttemptProgress(ctx.db, ctx.runId, ctx.generation, {
      dispatchError:
        error instanceof Error ? error.message : providerStop.message,
    }).catch(() => undefined);
  }
  if (funding) {
    await withTransactionDatabase(ctx.db, async (tx) => {
      await getDb(tx)
        .update(runTable)
        .set({
          progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('fundingWaitUntil', ${funding.until.toISOString()}::text)`,
        })
        .where(eq(runTable.id, ctx.runId));
      await parkRelayPass(tx, {
        runId: ctx.runId,
        purpose: ctx.purpose,
        generation: ctx.generation,
        availableAt: funding.until,
        waitCause: "funding",
      });
      if (ctx.purpose === "sweep") {
        await wakeNextScheduledSweep(tx, ctx.runId);
      }
    });
  }
  if (providerStop?.probe === "configuration") {
    await withTransactionDatabase(ctx.db, async (tx) => {
      await parkRelayPass(tx, {
        runId: ctx.runId,
        purpose: ctx.purpose,
        generation: ctx.generation,
        availableAt: "infinity",
        waitCause: "configuration",
      });
      if (ctx.purpose === "sweep") {
        await wakeNextScheduledSweep(tx, ctx.runId);
      }
    });
    return {
      kind: "wait",
      cause: "configuration",
      retryAtMs: probeBackstopMs(ctx.host),
      gateKey: AI_GATEWAY_KEY,
      detail: providerStop.message,
    };
  }
  if (!funding) {
    await wakeNextSweepIfNeeded(ctx.db, ctx.purpose, ctx.runId).catch(
      () => undefined,
    );
  }
  const wait = funding ?? providerStop!;
  return parkOnProviderGate(ctx.host, AI_GATEWAY_KEY, {
    priority: ctx.priority,
    readyAtMs: wait.until.getTime(),
    cause:
      funding || providerStop?.kind === "funding"
        ? "funding"
        : "provider_capacity",
    detail: wait.message,
  });
}

async function handleTurnError(
  ctx: StepTurnContext,
  error: unknown,
): Promise<RunTurnOutcome> {
  if (isWorkflowInterrupted(error)) {
    await wakeNextSweepIfNeeded(ctx.db, ctx.purpose, ctx.runId).catch(
      () => undefined,
    );
    return {
      kind: "terminal",
      status: "cancelled",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const ask = findErrorCause(
    error,
    (cause): cause is AskUnknownError => cause instanceof AskUnknownError,
  );
  if (ask) return handleUnknownAskError(ctx, ask);

  const funding = findFundingWait(error);
  const providerStop = findErrorCause(
    error,
    (cause): cause is GatewayProviderStopError =>
      cause instanceof GatewayProviderStopError,
  );
  if (funding || providerStop) {
    return handleFundingOrProviderStop(ctx, error, funding, providerStop);
  }

  const failure = classifyWorkFailure(error);
  const detail = error instanceof Error ? error.message : String(error);
  if (failure.kind === "paused") {
    await wakeNextSweepIfNeeded(ctx.db, ctx.purpose, ctx.runId).catch(
      () => undefined,
    );
    return { kind: "paused", retryAtMs: null, detail };
  }
  if (failure.kind === "deferred") {
    const probe = failure.probe;
    if (probe === "configuration" || probe === "rendition") {
      await withTransactionDatabase(ctx.db, async (tx) => {
        await parkRelayPass(tx, {
          runId: ctx.runId,
          purpose: ctx.purpose,
          generation: ctx.generation,
          availableAt: "infinity",
          waitCause: probe,
        });
        if (ctx.purpose === "sweep") {
          await wakeNextScheduledSweep(tx, ctx.runId);
        }
      });
      return {
        kind: "wait",
        cause: probe,
        retryAtMs: probeBackstopMs(ctx.host),
        detail,
      };
    }
    await wakeNextSweepIfNeeded(ctx.db, ctx.purpose, ctx.runId).catch(
      () => undefined,
    );
    if (failure.reason === "ai_funding_window") {
      return parkOnProviderGate(ctx.host, AI_GATEWAY_KEY, {
        priority: ctx.priority,
        readyAtMs: failure.until.getTime(),
        cause: "funding",
        detail,
      });
    }
    if (isGatewayAdmissionWait(error)) {
      return parkOnProviderGate(ctx.host, AI_GATEWAY_KEY, {
        priority: ctx.priority,
        readyAtMs: failure.until.getTime(),
        cause: "provider_capacity",
        detail,
      });
    }
    return {
      kind: "wait",
      cause: mapWaitReason(failure.reason),
      retryAtMs: failure.until.getTime(),
      detail,
    };
  }

  if (
    failure.kind === "failed" ||
    ctx.host.meta.attempts + 1 >= MAX_RUNNER_ATTEMPTS
  ) {
    const message = runFailureText(
      error instanceof Error ? error : String(error),
    );
    const failed = await failExhaustedRun(
      ctx.db,
      ctx.runId,
      ctx.purpose,
      ctx.generation,
      message,
    );
    return {
      kind: "terminal",
      status: "failed",
      error: message,
      neonTerminalConfirmed: failed,
    };
  }

  throw error;
}

export async function executeStepRunTurn(
  host: RunActorHost,
): Promise<RunTurnOutcome> {
  const purpose = host.meta.purpose;
  if (purpose !== "sweep" && purpose !== "maintenance") {
    return {
      kind: "terminal",
      status: "failed",
      error: `Unexpected step-run purpose: ${purpose}`,
      neonTerminalConfirmed: true,
    };
  }

  if (!host.meta.memberRequested) {
    const quietEnd = quietHoursEnd();
    if (quietEnd) {
      return {
        kind: "wait",
        cause: "quiet_hours",
        retryAtMs: quietEnd.getTime(),
        detail: "quiet_hours",
      };
    }
  }

  const priority = resolvePriority(host);

  return host.withDatabase(async (db) => {
    const runId = runEntityId.parse(host.meta.runId);
    const generation = host.meta.generation;
    const params = { runId, attempt: generation, purpose };

    const before = await readRun(db, runId);
    if (
      !before ||
      before.purpose !== purpose ||
      before.deletedAt ||
      before.retiredAt
    ) {
      return {
        kind: "terminal",
        status: "cancelled",
        detail: "run_missing_or_retired",
        neonTerminalConfirmed: true,
      };
    }
    if (before.commitSeq === null) {
      return {
        kind: "terminal",
        status: "cancelled",
        detail: "not_run_actor_hosted",
        neonTerminalConfirmed: true,
      };
    }

    const alreadyTerminal = mapTerminalStatus(before);
    if (alreadyTerminal) return alreadyTerminal;

    const storedAttempt = progressAttemptSchema.safeParse(before.progress).data
      ?.attempt;
    if (storedAttempt && storedAttempt > generation) {
      host.adoptGeneration(storedAttempt);
      return {
        kind: "continue",
        delayMs: 0,
        detail: "adopted_generation",
      };
    }
    if (storedAttempt && storedAttempt > 0 && storedAttempt < generation) {
      return {
        kind: "terminal",
        status: "cancelled",
        detail: "superseded",
        neonTerminalConfirmed: true,
      };
    }

    const ctx: StepTurnContext = {
      db,
      host,
      runId,
      purpose,
      generation,
      priority,
      params,
    };

    return withHostedRunExecution(
      {
        runId: host.meta.runId,
        generation,
        memberRequested: host.meta.memberRequested,
        attempts: host.meta.attempts,
        isCancelled: () => host.isCancelled(),
      },
      async (): Promise<RunTurnOutcome> => {
        try {
          const preOutcome = await resolvePreAdvanceWaitOrResume(ctx, before);
          if (preOutcome) return preOutcome;

          if (purpose === "sweep" && (await scheduledSweepAhead(db, runId))) {
            return {
              kind: "wait",
              cause: "sweep_turn",
              retryAtMs: Date.now() + SWEEP_TURN_RETRY_MS,
              detail: "waiting_for_earlier_sweep",
            };
          }

          const latestOwner =
            purpose === "sweep" || before.status !== "running"
              ? await readRun(db, runId)
              : before;
          const liveOwner =
            latestOwner &&
            latestOwner.status === "running" &&
            !latestOwner.deletedAt &&
            !latestOwner.retiredAt
              ? latestOwner
              : undefined;
          const next = liveOwner
            ? await withHostedRunInputSnapshot(runId, liveOwner.input, () =>
                advanceHostedStepRun(db, params, liveOwner),
              )
            : await advanceHostedStepRun(db, params, undefined);

          if (next.kind === "finished" || next.kind === "lost") {
            return resolveFinishedOrLostOutcome(ctx, next.kind);
          }

          if (next.kind === "paused") {
            const paused = (await listRunSteps(db, runId)).find(
              (step) => step.state === "paused",
            );
            await wakeNextSweepIfNeeded(db, purpose, runId);
            if (paused?.pausedUntil) {
              if (!next.waitReason) {
                return {
                  kind: "paused",
                  retryAtMs: paused.pausedUntil.getTime(),
                  detail: paused.pausedReason ?? null,
                };
              }
              const cause = mapWaitReason(next.waitReason);
              if (cause === "funding") {
                const pausedUntil = paused.pausedUntil;
                await withTransactionDatabase(db, async (tx) => {
                  await getDb(tx)
                    .update(runTable)
                    .set({
                      progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('fundingWaitUntil', ${pausedUntil.toISOString()}::text)`,
                    })
                    .where(eq(runTable.id, runId));
                  await parkRelayPass(tx, {
                    runId,
                    purpose,
                    generation,
                    availableAt: pausedUntil,
                    waitCause: "funding",
                  });
                });
                return parkOnProviderGate(host, AI_GATEWAY_KEY, {
                  priority,
                  readyAtMs: pausedUntil.getTime(),
                  cause: "funding",
                  detail: paused.pausedReason ?? null,
                });
              }
              return {
                kind: "wait",
                cause,
                retryAtMs: paused.pausedUntil.getTime(),
                detail: paused.pausedReason ?? null,
              };
            }
            await holdStepRunForMember(db, runId, paused?.pausedReason ?? null);
            return {
              kind: "paused",
              retryAtMs: null,
              detail: paused?.pausedReason ?? null,
            };
          }

          const seconds = next.waitSeconds ?? 0;
          if (next.awaitsAnswers && seconds > 0) {
            const recoveryMs = Math.max(
              ANSWER_WAIT_RECOVERY_MS,
              seconds * 1000,
            );
            const recoveryAt = new Date(Date.now() + recoveryMs);
            await withTransactionDatabase(db, async (tx) => {
              await parkRelayPass(tx, {
                runId,
                purpose,
                generation,
                availableAt: recoveryAt,
                waitCause: "in_flight",
              });
              if (purpose === "sweep") {
                await wakeNextScheduledSweep(tx, runId);
              }
            });
            return {
              kind: "wait",
              cause: "in_flight",
              retryAtMs: recoveryAt.getTime(),
              detail: "awaiting_answers",
            };
          }

          if (seconds > 0) {
            await wakeNextSweepIfNeeded(db, purpose, runId);
            return {
              kind: "wait",
              cause: "provider_capacity",
              retryAtMs: Date.now() + seconds * 1000,
              detail: "step_wait",
            };
          }

          return { kind: "continue", delayMs: 50 };
        } catch (error) {
          return handleTurnError(ctx, error);
        }
      },
    );
  });
}
