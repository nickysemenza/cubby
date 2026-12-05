import type { ExecutionWaitReason } from "@cubby/schemas/execution";
import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import type { KernelWaitCause } from "@cubby/schemas/kernel/machinery";
import {
  HISTORICAL_MAIL_IMPORT_OFF,
  MAIL_DISCOVERY_ADMISSION_WAIT,
  mailboxDiscoveryProgress,
  type MailboxDiscoveryProgress,
} from "@cubby/schemas/mailbox-research";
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
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run as runTable } from "~/server/db/retained-tables";
import { historyDisabledForRun } from "~/server/domains/purchase-import/repo/gmail/discovery-admission";
import {
  readRun,
  writeRunningAttemptProgress,
  type RunRow,
} from "~/server/domains/run/repo/ai-work-state";
import { pendingFundingResumeAt } from "~/server/domains/run/repo/execution-context";
import { RUN_EXECUTE_PASS } from "~/server/domains/run/repo/run-execution";
import {
  AskUnknownError,
  registerUnknownAskWait,
  startPass,
} from "~/server/kernel/api";
import type { Json } from "~/server/kernel/define";
import { classifyWorkFailure } from "~/server/kernel/failure";
import { workAdmissionQuietHoursEnd } from "~/server/kernel/quiet-hours";
import { retryDoCall } from "~/server/lib/do-retry";
import type { ProviderGateAcquireResult } from "~/server/machinery/provider-gate/rpc";
import { isWorkflowInterrupted } from "~/server/workflows/runs/execution";
import {
  announceMailDiscoveryVacancy,
  mailAdmissionRecoveryAt,
  mailDiscoveryBackpressure,
  MailDiscoveryBackpressureError,
  parkHistoricalMailDiscovery,
  recheckRunningMailDiscoveryAdmission,
  releaseRoutineMailDiscovery,
  resumeClaimedWorkflowRun,
  runFailureText,
} from "~/server/workflows/runs/lifecycle";
import {
  advanceHostedMailDiscoveryPage,
  computeBroadMailDelayMs,
  continueHostedMailDiscovery,
} from "~/server/workflows/runs/run-pass";

import { withHostedRunExecution } from "./fence";
import type { RunActorHost, RunTurnOutcome } from "./host";

const MAIN_CURSOR_KEY = "main";
const MACHINERY_LOCATION_HINT = "wnam" as const;
const AI_GATEWAY_KEY = "ai:gateway";
const MAX_RUNNER_ATTEMPTS = 8;
const WAIT_BACKSTOP_MS = 30 * 60_000;
const nextMailPage = z.object({ phase: z.literal("list") });

interface MailDiscoveryActorCursor {
  actorUserId?: string;
  broadMail?: boolean;
  page?: Json | null;
  vacancyChecks?: number;
}

interface TurnContext {
  db: Database;
  host: RunActorHost;
  runId: RunId;
  generation: number;
  params: { runId: RunId; attempt: number; purpose: "mail_discovery" };
  priority: number;
  effectiveActorUserId: string;
  broadMail: boolean;
  initialCursor: MailDiscoveryActorCursor | null;
}

function resolveActorUserId(
  host: RunActorHost,
  cursor: MailDiscoveryActorCursor | null,
): string | null {
  const fromInput = host.meta.input.actorUserId;
  if (typeof fromInput === "string" && fromInput.length > 0) return fromInput;
  if (cursor?.actorUserId && cursor.actorUserId.length > 0) {
    return cursor.actorUserId;
  }
  return null;
}

function resolvePriority(host: RunActorHost): number {
  if (host.meta.memberRequested) return 100;
  if (host.meta.trigger === "backfill") return 10;
  return 50;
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
): Promise<void> {
  if (!actorUserId) return;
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

function mapWaitReason(reason: ExecutionWaitReason): KernelWaitCause {
  if (reason === "ai_funding_window") return "funding";
  return reason;
}

async function broadMailPageDelayMs(db: Database): Promise<number> {
  const { rows } = await repositoryQueries(db).execute<{ count: number }>(sql`
    SELECT count(*)::int AS count FROM (
      SELECT 1 FROM "ScopeDirty" LIMIT 512
    ) backlog`);
  return computeBroadMailDelayMs(Number(rows[0]?.count ?? 0));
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
    purpose: "mail_discovery",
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
): Promise<void> {
  await withTransactionDatabase(db, async (tx) => {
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
      await announceMailDiscoveryVacancy(tx, runId);
    }
  });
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

function toAdmissionOutcome(
  ctx: TurnContext,
  at: Date | "vacancy",
): RunTurnOutcome {
  if (at === "vacancy") {
    const nextChecks = Math.min(4, (ctx.initialCursor?.vacancyChecks ?? 0) + 1);
    ctx.host.writeCursor(MAIN_CURSOR_KEY, {
      ...ctx.initialCursor,
      actorUserId: ctx.effectiveActorUserId,
      broadMail: ctx.broadMail,
      vacancyChecks: nextChecks,
    });
    return {
      kind: "paused",
      retryAtMs: mailAdmissionRecoveryAt(nextChecks).getTime(),
      detail: "mail_admission_vacancy",
    };
  }
  const quietEnd = !ctx.host.meta.memberRequested
    ? workAdmissionQuietHoursEnd()
    : null;
  if (quietEnd) {
    return {
      kind: "wait",
      cause: "quiet_hours",
      retryAtMs: Math.max(at.getTime(), quietEnd.getTime()),
      detail: "mail_admission",
    };
  }
  return {
    kind: "wait",
    cause: "gate_contention",
    retryAtMs: at.getTime(),
    detail: "mail_admission",
  };
}

async function resolvePreAdvanceStatus(
  ctx: TurnContext,
  before: RunRow,
): Promise<RunTurnOutcome | null> {
  if (before.status === "completed") {
    await continueHostedMailDiscovery(ctx.db, ctx.params);
    return { kind: "terminal", status: "completed" };
  }
  if (before.status === "failed" && before.failureCode !== "job_failed") {
    return {
      kind: "terminal",
      status: before.failureCode === "user_cancelled" ? "cancelled" : "failed",
      detail: before.dispatchError ?? before.failureCode,
    };
  }
  if (
    before.status === "paused" &&
    before.failureCode !== MAIL_DISCOVERY_ADMISSION_WAIT &&
    before.failureCode !== RUN_ASK_OUTCOME_WAIT &&
    before.failureCode !== HISTORICAL_MAIL_IMPORT_OFF
  ) {
    await cancelGmailGateWaiter(ctx.host, ctx.effectiveActorUserId);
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
    await cancelGmailGateWaiter(ctx.host, ctx.effectiveActorUserId);
    return {
      kind: "paused",
      retryAtMs: null,
      detail: before.dispatchError ?? before.failureCode,
    };
  }
  return null;
}

async function resolveAdmissionAndFunding(
  ctx: TurnContext,
  before: RunRow,
  parsedProgress: MailboxDiscoveryProgress | undefined,
): Promise<RunTurnOutcome | null> {
  if (
    (await historyDisabledForRun(ctx.db, ctx.runId)) &&
    (await parkHistoricalMailDiscovery(ctx.db, ctx.runId, ctx.params)) !==
      "enabled"
  ) {
    const { mailboxDiscoveryPass } =
      await import("~/server/workflows/purchase-discovery-pass");
    await startPass(ctx.db, mailboxDiscoveryPass, {
      memberRequested: true,
    }).catch(() => undefined);
    await cancelGmailGateWaiter(ctx.host, ctx.effectiveActorUserId);
    return {
      kind: "paused",
      retryAtMs: null,
      detail: HISTORICAL_MAIL_IMPORT_OFF,
    };
  }

  if (
    before.status === "paused" &&
    before.failureCode === RUN_ASK_OUTCOME_WAIT
  ) {
    const wait = await resumeClaimedWorkflowRun(
      ctx.db,
      ctx.params,
      "ask_outcome",
    );
    if (wait) return toAdmissionOutcome(ctx, wait);
  }

  const admissionWait =
    before.status === "running"
      ? await recheckRunningMailDiscoveryAdmission(ctx.db, ctx.params)
      : before.status === "paused" &&
          before.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT
        ? await resumeClaimedWorkflowRun(ctx.db, ctx.params, "mail_admission")
        : before.status === "failed" && before.failureCode === "job_failed"
          ? await resumeClaimedWorkflowRun(ctx.db, ctx.params)
          : null;
  if (admissionWait) return toAdmissionOutcome(ctx, admissionWait);

  if (
    before.status === "paused_auth" &&
    before.failureCode === "execution_limit"
  ) {
    const pending = await pendingFundingResumeAt(ctx.db, ctx.runId);
    if (pending && !parsedProgress?.fundingReleasedAt) {
      return parkOnProviderGate(ctx.host, AI_GATEWAY_KEY, {
        priority: ctx.priority,
        readyAtMs: pending.getTime(),
        cause: "funding",
        detail: before.dispatchError,
      });
    }
    const wait = await resumeClaimedWorkflowRun(
      ctx.db,
      ctx.params,
      "funding_ready",
    );
    if (wait) return toAdmissionOutcome(ctx, wait);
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
  if (after.status === "paused" || after.status === "paused_auth") {
    await cancelGmailGateWaiter(ctx.host, ctx.effectiveActorUserId);
    return {
      kind: "paused",
      retryAtMs:
        after.status === "paused" && after.failureCode === RUN_ASK_OUTCOME_WAIT
          ? Date.now() + WAIT_BACKSTOP_MS
          : null,
      detail: after.dispatchError ?? after.failureCode,
    };
  }
  if (after.status === "failed") {
    return {
      kind: "terminal",
      status: after.failureCode === "user_cancelled" ? "cancelled" : "failed",
      detail: after.dispatchError ?? after.failureCode,
      neonTerminalConfirmed: true,
    };
  }
  const afterProgress = mailboxDiscoveryProgress.safeParse(after.progress).data;
  if (afterProgress && afterProgress.attempt > ctx.generation) {
    ctx.host.adoptGeneration(afterProgress.attempt);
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
      await announceMailDiscoveryVacancy(tx, ctx.runId);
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
  await cancelGmailGateWaiter(ctx.host, ctx.effectiveActorUserId);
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
    await withTransactionDatabase(ctx.db, async (tx) => {
      await getDb(tx)
        .update(runTable)
        .set({
          progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('fundingWaitUntil', ${funding.until.toISOString()}::text)`,
        })
        .where(eq(runTable.id, ctx.runId));
      await parkRelayPass(tx, {
        runId: ctx.runId,
        generation: ctx.generation,
        availableAt: funding.until,
        waitCause: "funding",
      });
      await announceMailDiscoveryVacancy(tx, ctx.runId);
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
      await announceMailDiscoveryVacancy(tx, ctx.runId);
    });
    return {
      kind: "wait",
      cause: "configuration",
      retryAtMs: Date.now() + 30 * 60_000,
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

  const backpressure = mailDiscoveryBackpressure(error);
  if (backpressure instanceof MailDiscoveryBackpressureError) {
    const yielded = await releaseRoutineMailDiscovery(
      ctx.db,
      ctx.params,
      backpressure,
      ctx.broadMail,
    ).catch(() => null);
    if (yielded === "failed") {
      return {
        kind: "terminal",
        status: "failed",
        detail: backpressure.message,
      };
    }
    return {
      kind: "wait",
      cause: "provider_capacity",
      retryAtMs: (yielded ?? backpressure.until).getTime(),
      detail: backpressure.message,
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
    await cancelGmailGateWaiter(ctx.host, ctx.effectiveActorUserId);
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
        await announceMailDiscoveryVacancy(tx, ctx.runId);
      });
      return {
        kind: "wait",
        cause: probe,
        retryAtMs: Date.now() + 30 * 60_000,
        detail,
      };
    }
    if (failure.reason === "rate_limit") {
      return parkOnProviderGate(ctx.host, `gmail:${ctx.effectiveActorUserId}`, {
        priority: ctx.priority,
        readyAtMs: failure.until.getTime(),
        cause: "rate_limit",
        detail,
      });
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
    await failExhaustedRun(ctx.db, ctx.runId, ctx.generation, message);
    return { kind: "terminal", status: "failed", error: message };
  }

  throw error;
}

export async function executeMailDiscoveryTurn(
  host: RunActorHost,
): Promise<RunTurnOutcome> {
  const initialCursor =
    host.readCursor<MailDiscoveryActorCursor>(MAIN_CURSOR_KEY);
  const priority = resolvePriority(host);
  const knownActorUserId = resolveActorUserId(host, initialCursor);

  const gateWait = await checkGmailGateBeforeNeon(
    host,
    knownActorUserId,
    priority,
  );
  if (gateWait) return gateWait;

  return host.withDatabase(async (db) => {
    const runId = runEntityId.parse(host.meta.runId);
    const generation = host.meta.generation;
    const params = {
      runId,
      attempt: generation,
      purpose: "mail_discovery" as const,
    };
    const abortController = new AbortController();

    return withHostedRunExecution(
      {
        runId: host.meta.runId,
        generation,
        memberRequested: host.meta.memberRequested,
        attempts: host.meta.attempts,
        isCancelled: () => {
          if (host.isCancelled()) {
            abortController.abort();
            return true;
          }
          return false;
        },
      },
      async (): Promise<RunTurnOutcome> => {
        const before = await readRun(db, runId);
        if (
          !before ||
          before.purpose !== "mail_discovery" ||
          before.deletedAt ||
          before.retiredAt
        ) {
          return {
            kind: "terminal",
            status: "cancelled",
            detail: "run_missing_or_retired",
          };
        }

        const parsedProgress = mailboxDiscoveryProgress.safeParse(
          before.progress,
        ).data;
        const isTerminalStatus =
          before.status === "completed" ||
          before.status === "dispatch_failed" ||
          before.status === "needs_review" ||
          (before.status === "failed" && before.failureCode !== "job_failed");
        if (
          !isTerminalStatus &&
          parsedProgress &&
          parsedProgress.attempt > generation
        ) {
          host.adoptGeneration(parsedProgress.attempt);
          return {
            kind: "continue",
            delayMs: 0,
            detail: "adopted_generation",
          };
        }
        if (
          !isTerminalStatus &&
          parsedProgress &&
          parsedProgress.attempt > 0 &&
          parsedProgress.attempt < generation
        ) {
          return {
            kind: "terminal",
            status: "cancelled",
            detail: "superseded",
            neonTerminalConfirmed: true,
          };
        }

        const effectiveActorUserId = before.actorUserId;
        const broadMail =
          initialCursor?.broadMail ??
          (parsedProgress?.discoveryScope?.kind === "mailbox" &&
            parsedProgress.discoveryScope.mode === "broad");

        if (
          initialCursor?.actorUserId !== effectiveActorUserId ||
          initialCursor?.broadMail !== broadMail
        ) {
          host.writeCursor(MAIN_CURSOR_KEY, {
            ...initialCursor,
            actorUserId: effectiveActorUserId,
            broadMail,
          });
        }

        const ctx: TurnContext = {
          db,
          host,
          runId,
          generation,
          params,
          priority,
          effectiveActorUserId,
          broadMail,
          initialCursor,
        };

        const preOutcome = await resolvePreAdvanceStatus(ctx, before);
        if (preOutcome) return preOutcome;

        try {
          const waitOutcome = await resolveAdmissionAndFunding(
            ctx,
            before,
            parsedProgress,
          );
          if (waitOutcome) return waitOutcome;

          const page = await advanceHostedMailDiscoveryPage(
            db,
            params,
            initialCursor?.page ?? null,
            { signal: abortController.signal },
          );

          host.writeCursor(MAIN_CURSOR_KEY, {
            actorUserId: effectiveActorUserId,
            broadMail,
            page: page.cursor ?? null,
            vacancyChecks: 0,
          });

          if (page.done) {
            return resolvePostDoneOutcome(ctx);
          }

          const delayMs =
            broadMail && nextMailPage.safeParse(page.cursor).success
              ? await broadMailPageDelayMs(db)
              : 50;
          return { kind: "continue", delayMs };
        } catch (error) {
          return handleTurnError(ctx, error);
        }
      },
    );
  });
}
