import type { ExecutionWaitReason } from "@cubby/schemas/execution";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import type { KernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
  mailReclassifyRunInput,
  RUN_ASK_OUTCOME_WAIT,
} from "@cubby/schemas/run-fields";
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
import { AskUnknownError, registerUnknownAskWait } from "~/server/kernel/api";
import { classifyWorkFailure } from "~/server/kernel/failure";
import { retryDoCall } from "~/server/lib/do-retry";
import type { ProviderGateAcquireResult } from "~/server/machinery/provider-gate/rpc";
import { isWorkflowInterrupted } from "~/server/workflows/runs/execution";
import {
  resumeClaimedWorkflowRun,
  runFailureText,
} from "~/server/workflows/runs/lifecycle";
import { advanceHostedReclassificationRun } from "~/server/workflows/runs/run-pass";

import { withHostedRunExecution } from "./fence";
import type { RunActorHost, RunTurnOutcome } from "./host";

const MAIN_CURSOR_KEY = "main";
const MACHINERY_LOCATION_HINT = "wnam" as const;
const AI_GATEWAY_KEY = "ai:gateway";
const MAX_RUNNER_ATTEMPTS = 8;
const PROBE_BACKSTOP_MS = 30 * 60_000;
const WAIT_BACKSTOP_MS = 30 * 60_000;

const progressAttemptSchema = z.object({
  attempt: z.number().int().nonnegative(),
});

interface MailReclassifyActorCursor {
  actorUserId?: string;
  retained?: boolean;
}

interface TurnContext {
  db: Database;
  host: RunActorHost;
  runId: RunId;
  generation: number;
  priority: number;
  effectiveActorUserId: string;
  retained: boolean;
  params: { runId: RunId; attempt: number; purpose: "mail_reclassify" };
}

function resolveActorUserId(
  host: RunActorHost,
  cursor: MailReclassifyActorCursor | null,
): string | null {
  const fromInput = host.meta.input.actorUserId;
  if (typeof fromInput === "string" && fromInput.length > 0) return fromInput;
  if (cursor?.actorUserId && cursor.actorUserId.length > 0) {
    return cursor.actorUserId;
  }
  return null;
}

function resolveRetained(
  host: RunActorHost,
  cursor: MailReclassifyActorCursor | null,
): boolean {
  if (host.meta.input.retained === true) return true;
  if (cursor?.retained === true) return true;
  return false;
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

async function cancelGmailGateWaiter(
  host: RunActorHost,
  actorUserId: string | null,
  retained: boolean,
): Promise<void> {
  if (retained || !actorUserId) return;
  const gate = getGateStub(host, `gmail:${actorUserId}`);
  if (!gate) return;
  await gate.cancelWaiter(host.meta.runId).catch(() => {
    // SILENT: Gate waiter cleanup is best-effort when parking off the gate.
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

async function checkGmailGateBeforeNeon(
  host: RunActorHost,
  actorUserId: string | null,
  priority: number,
): Promise<RunTurnOutcome | null> {
  if (!actorUserId || !host.env.PROVIDER_GATE) return null;
  const gateKey = `gmail:${actorUserId}`;
  const gate = getGateStub(host, gateKey);
  if (!gate) return null;
  const enforcedIso: string | null = await retryDoCall(
    async (): Promise<string | null> => gate.enforcedRetryAt(),
    { maxAttempts: 2 },
  ).catch(() => null);
  const blocked = enforcedIso !== null && Date.parse(enforcedIso) > Date.now();
  const inQuietHours = !host.meta.memberRequested && quietHoursEnd() !== null;
  if (!blocked && !inQuietHours) return null;
  const acquired: ProviderGateAcquireResult | null = await retryDoCall(
    async (): Promise<ProviderGateAcquireResult> =>
      gate.acquireOrPark({
        runId: host.meta.runId,
        priority,
        respectQuietHours: !host.meta.memberRequested,
        host: "run",
      }),
    { maxAttempts: 2 },
  ).catch(() => null);
  if (!acquired || acquired.ok) return null;
  const parsedRetryAt = acquired.retryAt
    ? Date.parse(acquired.retryAt)
    : Number.NaN;
  return {
    kind: "wait",
    cause: acquired.cause,
    retryAtMs: Number.isFinite(parsedRetryAt)
      ? parsedRetryAt
      : Date.now() + WAIT_BACKSTOP_MS,
    gateKey,
    detail: acquired.detail,
  };
}

async function parkRelayPass(
  tx: Database,
  input: {
    runId: RunId;
    generation: number;
    availableAt: Date | "infinity";
    waitCause: KernelWaitCause | null;
  },
): Promise<void> {
  const cursor = {
    runId: input.runId,
    purpose: "mail_reclassify",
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

async function failExhaustedRun(
  db: Database,
  runId: RunId,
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
    return Boolean(failed);
  });
}

async function resolvePreAdvanceStatus(
  ctx: TurnContext,
  before: RunRow,
): Promise<RunTurnOutcome | null> {
  if (before.status === "completed") {
    return {
      kind: "terminal",
      status: "completed",
      neonTerminalConfirmed: true,
    };
  }
  if (before.status === "failed" && before.failureCode !== "job_failed") {
    return {
      kind: "terminal",
      status: before.failureCode === "user_cancelled" ? "cancelled" : "failed",
      detail: before.dispatchError ?? before.failureCode,
      neonTerminalConfirmed: true,
    };
  }
  if (before.status === "dispatch_failed" || before.status === "needs_review") {
    return {
      kind: "terminal",
      status: "failed",
      detail: before.dispatchError ?? before.failureCode,
      neonTerminalConfirmed: true,
    };
  }
  if (
    before.status === "paused" &&
    before.failureCode !== RUN_ASK_OUTCOME_WAIT
  ) {
    await cancelGmailGateWaiter(
      ctx.host,
      ctx.effectiveActorUserId,
      ctx.retained,
    );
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
    await cancelGmailGateWaiter(
      ctx.host,
      ctx.effectiveActorUserId,
      ctx.retained,
    );
    return {
      kind: "paused",
      retryAtMs: null,
      detail: before.dispatchError ?? before.failureCode,
    };
  }
  if (before.status === "paused_offline") {
    await cancelGmailGateWaiter(
      ctx.host,
      ctx.effectiveActorUserId,
      ctx.retained,
    );
    return {
      kind: "paused",
      retryAtMs: null,
      detail: before.dispatchError ?? before.failureCode,
    };
  }
  return null;
}

async function resolveResumeBeforeAdvance(
  ctx: TurnContext,
  before: RunRow,
): Promise<RunTurnOutcome | null> {
  if (
    before.status === "paused" &&
    before.failureCode === RUN_ASK_OUTCOME_WAIT
  ) {
    await resumeClaimedWorkflowRun(ctx.db, ctx.params, "ask_outcome");
    return null;
  }
  if (before.status === "failed" && before.failureCode === "job_failed") {
    await resumeClaimedWorkflowRun(ctx.db, ctx.params, "job_failed");
    return null;
  }
  if (
    before.status === "paused_auth" &&
    before.failureCode === "execution_limit"
  ) {
    const pending = await pendingFundingResumeAt(ctx.db, ctx.runId);
    if (pending && pending.getTime() > Date.now()) {
      return parkOnProviderGate(ctx.host, AI_GATEWAY_KEY, {
        priority: ctx.priority,
        readyAtMs: pending.getTime(),
        cause: "funding",
        detail: before.dispatchError,
      });
    }
    await resumeClaimedWorkflowRun(ctx.db, ctx.params, "funding_ready");
  }
  return null;
}

async function resolvePostDoneOutcome(
  ctx: TurnContext,
): Promise<RunTurnOutcome> {
  const after = await readRun(ctx.db, ctx.runId);
  if (!after || after.deletedAt || after.retiredAt) {
    return {
      kind: "terminal",
      status: "cancelled",
      neonTerminalConfirmed: true,
    };
  }
  if (after.status === "completed") {
    return {
      kind: "terminal",
      status: "completed",
      neonTerminalConfirmed: true,
    };
  }
  if (
    after.status === "failed" ||
    after.status === "dispatch_failed" ||
    after.status === "needs_review"
  ) {
    return {
      kind: "terminal",
      status: after.failureCode === "user_cancelled" ? "cancelled" : "failed",
      detail: after.dispatchError ?? after.failureCode,
      neonTerminalConfirmed: true,
    };
  }
  if (
    after.status === "paused" ||
    after.status === "paused_auth" ||
    after.status === "paused_offline"
  ) {
    await cancelGmailGateWaiter(
      ctx.host,
      ctx.effectiveActorUserId,
      ctx.retained,
    );
    return {
      kind: "paused",
      retryAtMs:
        after.status === "paused" && after.failureCode === RUN_ASK_OUTCOME_WAIT
          ? Date.now() + WAIT_BACKSTOP_MS
          : null,
      detail: after.dispatchError ?? after.failureCode,
    };
  }
  const storedAttempt = progressAttemptSchema.safeParse(after.progress).data
    ?.attempt;
  if (storedAttempt && storedAttempt > ctx.generation) {
    ctx.host.adoptGeneration(storedAttempt);
    return { kind: "continue", delayMs: 0, detail: "adopted_generation" };
  }
  // Neon still reports the Run live after done:true; recheck instead of tearing down.
  return { kind: "continue", delayMs: 250, detail: "post_done_recheck" };
}

async function handleUnknownAskError(
  ctx: TurnContext,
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
        generation: ctx.generation,
        availableAt: "infinity",
        waitCause: null,
      });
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
  await cancelGmailGateWaiter(ctx.host, ctx.effectiveActorUserId, ctx.retained);
  return {
    kind: "paused",
    retryAtMs: Date.now() + WAIT_BACKSTOP_MS,
    detail: RUN_ASK_OUTCOME_WAIT,
  };
}

async function handleFundingOrProviderStop(
  ctx: TurnContext,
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
    // Park a relay Pass with `waitCause: "funding"` (do not stamp extra keys onto
    // `Run.progress` because `mailReclassificationCheckpoint` is a strict Zod object).
    await withTransactionDatabase(ctx.db, async (tx) => {
      await parkRelayPass(tx, {
        runId: ctx.runId,
        generation: ctx.generation,
        availableAt: funding.until,
        waitCause: "funding",
      });
    });
  }
  if (providerStop?.probe === "configuration") {
    await withTransactionDatabase(ctx.db, async (tx) => {
      await parkRelayPass(tx, {
        runId: ctx.runId,
        generation: ctx.generation,
        availableAt: "infinity",
        waitCause: "configuration",
      });
    });
    return {
      kind: "wait",
      cause: "configuration",
      retryAtMs: probeBackstopMs(ctx.host),
      gateKey: AI_GATEWAY_KEY,
      detail: providerStop.message,
    };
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
  ctx: TurnContext,
  error: unknown,
): Promise<RunTurnOutcome> {
  if (isWorkflowInterrupted(error)) {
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
    await cancelGmailGateWaiter(
      ctx.host,
      ctx.effectiveActorUserId,
      ctx.retained,
    );
    return { kind: "paused", retryAtMs: null, detail };
  }
  if (failure.kind === "deferred") {
    const probe = failure.probe;
    if (probe === "configuration" || probe === "rendition") {
      await withTransactionDatabase(ctx.db, async (tx) => {
        await parkRelayPass(tx, {
          runId: ctx.runId,
          generation: ctx.generation,
          availableAt: "infinity",
          waitCause: probe,
        });
      });
      return {
        kind: "wait",
        cause: probe,
        retryAtMs: probeBackstopMs(ctx.host),
        detail,
      };
    }
    if (failure.reason === "rate_limit") {
      if (!ctx.retained && ctx.effectiveActorUserId) {
        return parkOnProviderGate(
          ctx.host,
          `gmail:${ctx.effectiveActorUserId}`,
          {
            priority: ctx.priority,
            readyAtMs: failure.until.getTime(),
            cause: "rate_limit",
            detail,
          },
        );
      }
      return {
        kind: "wait",
        cause: "rate_limit",
        retryAtMs: failure.until.getTime(),
        detail,
      };
    }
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

export async function executeMailReclassifyTurn(
  host: RunActorHost,
): Promise<RunTurnOutcome> {
  const initialCursor =
    host.readCursor<MailReclassifyActorCursor>(MAIN_CURSOR_KEY);
  const priority = resolvePriority(host);
  const knownRetained = resolveRetained(host, initialCursor);
  const knownActorUserId = resolveActorUserId(host, initialCursor);

  if (!knownRetained && knownActorUserId) {
    const gateWait = await checkGmailGateBeforeNeon(
      host,
      knownActorUserId,
      priority,
    );
    if (gateWait) return gateWait;
  } else if (!host.meta.memberRequested) {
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

  return host.withDatabase(async (db) => {
    const runId = runEntityId.parse(host.meta.runId);
    const generation = host.meta.generation;
    const params = {
      runId,
      attempt: generation,
      purpose: "mail_reclassify" as const,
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
        const before = await readRun(db, runId);
        if (
          !before ||
          before.purpose !== "mail_reclassify" ||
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

        const isTerminalStatus =
          before.status === "completed" ||
          before.status === "dispatch_failed" ||
          before.status === "needs_review" ||
          (before.status === "failed" && before.failureCode !== "job_failed");
        const storedAttempt = progressAttemptSchema.safeParse(before.progress)
          .data?.attempt;
        if (!isTerminalStatus && storedAttempt && storedAttempt > generation) {
          host.adoptGeneration(storedAttempt);
          return {
            kind: "continue",
            delayMs: 0,
            detail: "adopted_generation",
          };
        }
        if (
          !isTerminalStatus &&
          storedAttempt &&
          storedAttempt > 0 &&
          storedAttempt < generation
        ) {
          return {
            kind: "terminal",
            status: "cancelled",
            detail: "superseded",
            neonTerminalConfirmed: true,
          };
        }

        const effectiveActorUserId = before.actorUserId;
        const parsedInput = mailReclassifyRunInput.safeParse(before.input).data;
        const effectiveRetained = parsedInput?.retained === true;

        if (
          initialCursor?.actorUserId !== effectiveActorUserId ||
          initialCursor?.retained !== effectiveRetained
        ) {
          host.writeCursor(MAIN_CURSOR_KEY, {
            actorUserId: effectiveActorUserId,
            retained: effectiveRetained,
          });
        }

        const ctx: TurnContext = {
          db,
          host,
          runId,
          generation,
          priority,
          effectiveActorUserId,
          retained: effectiveRetained,
          params,
        };

        const preOutcome = await resolvePreAdvanceStatus(ctx, before);
        if (preOutcome) return preOutcome;

        try {
          const resumeOutcome = await resolveResumeBeforeAdvance(ctx, before);
          if (resumeOutcome) return resumeOutcome;

          const pending = await advanceHostedReclassificationRun(db, params);
          if (!pending) {
            return resolvePostDoneOutcome(ctx);
          }

          return { kind: "continue", delayMs: 50 };
        } catch (error) {
          return handleTurnError(ctx, error);
        }
      },
    );
  });
}
