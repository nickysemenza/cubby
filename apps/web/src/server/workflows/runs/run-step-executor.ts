import { AsyncLocalStorage } from "node:async_hooks";

import { buildActorContext } from "@cubby/schemas/context";
import {
  runEntityId,
  userId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  agentImportRunPurpose,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import { MAIL_DISCOVERY_ADMISSION_WAIT } from "@cubby/schemas/mailbox-research";
import {
  purchaseAgentEvent,
  type ExtractedPurchaseLine,
} from "@cubby/schemas/purchase-import";
import {
  isMemberStartedRun,
  mailReclassifyRunInput,
  runStatus,
  runWorkClass,
  shopSyncInput,
} from "@cubby/schemas/run-fields";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import * as Sentry from "@sentry/cloudflare";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import type {
  CoordinatorPage,
  PurchaseCoordinatorClaim,
} from "~/domains/purchase-agent/server/service/environment";
import { attachShopOrderLineThumbnails } from "~/domains/purchase-import/server/operations/line-thumbnails";
import { hasEmailReadyForMailImport } from "~/domains/purchase-import/server/repo/mail-import-run";
import {
  readRun,
  writeRunningAttemptProgress,
  type RunRow,
} from "~/domains/run/server/repo/ai-work-state";
import { pendingFundingResumeAt } from "~/domains/run/server/repo/execution-context";
import { markRunFailed } from "~/domains/run/server/repo/run-control";
import { withRunPage } from "~/domains/run/server/repo/run-page";
import {
  runStepStarted,
  sameRunInput,
  scheduledSweepAhead,
  wakeNextScheduledSweep,
  withHostedRunInputSnapshot,
} from "~/domains/run/server/repo/run-step";
import { queueRunSummary } from "~/domains/run/server/repo/run-summary-job";
import { PASS_MEMBER_KEY } from "~/domains/run/server/repo/run-timing";
import { checkpointRunWorkProgress } from "~/domains/run/server/repo/work-progress";
import { mapShopOrder } from "~/domains/shop/server/policy/order";
import {
  SHOP_PACING_DETAIL,
  type ShopOrders,
  type ShopOrderSearch,
  type ShopPrefetchState,
  type ShopRead,
  type ShopSyncMode,
} from "~/domains/shop/server/policy/read";
import { findErrorCause } from "~/lib/error-diagnostics";
import { householdDateTime, shiftPlainDate } from "~/lib/household-date";
import { findFundingWait } from "~/server/ai/budget";
import { resumeFundingPausedRuns } from "~/server/ai/funding-wait";
import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import { getCoordinatorHostEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withInvocationDbReleased } from "~/server/db/request-scope";
import { run as runTable, shopSyncWindowReceipt } from "~/server/db/schema";
import { recordChange } from "~/server/generic/changes/repo/change";
import { externalAccountStub } from "~/server/generic/external-account/client";
import { isMaintenanceMode } from "~/server/http/maintenance";
import { retryDoCall } from "~/server/lib/do-retry";
import {
  acquireCronGateSlot,
  COORDINATOR_SLOT_POOL,
  checkCronProviderGate,
  getCronGateStubFromNamespace,
  recordCronProviderOutcome,
  releaseCronGateSlot,
} from "~/server/machinery/cron-gate/client";
import { quietHoursEndAt } from "~/server/machinery/cron-gate/policy";
import {
  memoryCheckpoint,
  memorySnapshot,
} from "~/server/observability/isolate-activity";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  DIRECT_RUN_STEP_REASON,
  enqueueBackgroundJob,
  hostedRunStepPurposeSchema,
  type HostedRunStepPurpose,
  wakePurchaseDiscovery,
} from "~/server/worker/background-jobs";
import {
  WorkflowInterruptedError,
  isWorkflowInterrupted,
  withWorkflowExecution,
} from "~/server/workflows/runs/execution";
import { loadCoordinatorRuntime } from "~/server/workflows/runs/hosted-coordinator";
import {
  mailDiscoveryBackpressure,
  MailDiscoveryBackpressureError,
  parkHistoricalMailDiscovery,
  recheckRunningMailDiscoveryAdmission,
  releaseRoutineMailDiscovery,
  resumeClaimedWorkflowRun,
} from "~/server/workflows/runs/lifecycle";

const log = createLogger("workflows.runs.step-executor");

const AI_GATEWAY_PROVIDER = "ai:gateway";
/** One pool for all coordinator purposes. */
const MAX_COORDINATOR_SLOTS = 4;
const COORDINATOR_SLOT_LEASE_MS = 180_000;
/** Consecutive failed coordinator pages before the Run fails. */
const MAX_COORDINATOR_ATTEMPTS = 8;
/**
 * Isolate memory resets before the Run fails. A coordinator whose durable
 * context outgrew the 128 MiB isolate fails the same way on every resume, and
 * a page that makes progress between resets clears the consecutive count, so
 * these are counted for the Run's whole life (Sentry CUBBY-383 looped 125x).
 */
const MAX_COORDINATOR_MEMORY_RESETS = 2;

/** Cloudflare's reset of an isolate that crossed its memory limit. */
export function isIsolateMemoryLimitError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current !== undefined && depth < 5; depth++) {
    const message =
      current instanceof Error
        ? current.message
        : typeof current === "string"
          ? current
          : undefined;
    if (
      message &&
      /(?:durable object(?:'s)? isolate|worker) exceeded (?:its )?memory limit/iu.test(
        message,
      )
    )
      return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}
/** Backoff before the nth retry of a failed coordinator page: 15s, 30s, 60s, then 120s. */
const coordinatorRetryDelaySeconds = (failures: number) =>
  15 * 2 ** Math.min(Math.max(failures - 1, 0), 3);
const SLOT_UNAVAILABLE_RETRY_SECONDS = 15;
const COORDINATOR_SEND_WINDOW_MS = 120_000;
const SWEEP_TURN_DELAY_SECONDS = 60;
const SHOP_BACKFILL_PACE_MS = 60_000;
const SHOP_BACKFILL_RATE_LIMIT_YIELD_MS = 5_000;
const SHOP_PREFETCH_BACKSTOP_MS = 15_000;
/** A pending fetch this far past due means the account alarm stalled; fetch directly. */
const SHOP_PREFETCH_STALL_MS = 5 * 60_000;
const SHOP_REJECTED_INCREMENTAL_RETRY_MS = 10_000;
const MS_PER_DAY = 86_400_000;

export type ExecuteRunStepJobInput = {
  runId: string;
  purpose: HostedRunStepPurpose;
  reason?: string;
};

export type ExecuteRunStepJobResult =
  | { status: "skipped"; detail: string }
  | { status: "continued"; delaySeconds?: number; detail?: string }
  | { status: "waiting"; delaySeconds?: number; detail?: string }
  | { status: "paused"; detail?: string }
  | { status: "terminal"; runStatus: string; detail?: string };

const progressAttemptSchema = z.object({
  attempt: z.number().int().nonnegative(),
});

const coordinatorFailuresSchema = z.object({
  coordinatorFailures: z.number().int().nonnegative(),
});

function coordinatorFailuresOf(progress: unknown): number {
  return (
    coordinatorFailuresSchema.safeParse(progress).data?.coordinatorFailures ?? 0
  );
}

const discoveryStepProgressSchema = z.object({
  discoveryStepCursor: z.json().nullable().optional(),
});

const shopWindowCountsSchema = z.object({
  nativeOrders: z.int().default(0),
  emailOrders: z.int().default(0),
  standaloneShipments: z.int().default(0),
  pagesFetched: z.int().default(0),
  upstream429Count: z.int().default(0),
  localDeferralCount: z.int().default(0),
});

const skippedShopDaySchema = z.object({
  day: z.iso.date(),
  detail: z.string().nullable(),
});

const shopSyncCursorSchema = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  recent: z.boolean().optional(),
  rejectedOnce: z.boolean().optional(),
  cursor: z.string().optional(),
  counts: shopWindowCountsSchema.optional(),
  windowOrderIds: z.array(z.string()).optional(),
  skippedDays: z.array(skippedShopDaySchema).optional(),
  lastCoveredTo: z.iso.date().optional(),
  done: z.boolean().optional(),
});
type ShopSyncCursor = z.infer<typeof shopSyncCursorSchema>;

const shopSyncProgressSchema = z.object({
  shopCursor: shopSyncCursorSchema.optional(),
  /** When the one queued backstop step for this Run is due. */
  shopBackstopAt: z.iso.datetime({ offset: true }).optional(),
});

const shopPaginationSchema = z.object({
  has_next_page: z.boolean(),
  cursor: z.string().nullish(),
  end_cursor: z.string().nullish(),
  next_cursor: z.string().nullish(),
});

function getCronGateStub() {
  const env = getCoordinatorHostEnv();
  return getCronGateStubFromNamespace(env?.CRON_GATE);
}

function secondsUntil(targetMs: number, minSeconds = 1): number {
  return Math.max(minSeconds, Math.ceil((targetMs - Date.now()) / 1_000));
}

function isMemberRequestedRun(row: RunRow): boolean {
  if (
    row.cause === "member_request" ||
    row.trigger === "manual" ||
    row.trigger === "foreground" ||
    runWorkClass(row) === "immediate"
  ) {
    return true;
  }
  const progress =
    typeof row.progress === "object" && row.progress !== null
      ? row.progress
      : null;
  return Boolean(
    progress &&
    PASS_MEMBER_KEY in progress &&
    progress[PASS_MEMBER_KEY] !== null &&
    progress[PASS_MEMBER_KEY] !== undefined,
  );
}

function attemptFromProgress(progress: unknown): number {
  const parsed = progressAttemptSchema.safeParse(progress);
  return parsed.success && parsed.data.attempt > 0 ? parsed.data.attempt : 1;
}

const routineStepStorage = new AsyncLocalStorage<boolean>();

async function requeueRunStep(
  runId: string,
  purpose: HostedRunStepPurpose,
  options?: { delaySeconds?: number; reason?: string; routine?: boolean },
): Promise<void> {
  const routine = options?.routine ?? routineStepStorage.getStore() ?? false;
  let delaySeconds = options?.delaySeconds;
  if (routine) {
    const targetMs = Date.now() + (delaySeconds ?? 0) * 1_000;
    const quietEnd = quietHoursEndAt(targetMs);
    if (quietEnd !== null) {
      delaySeconds = Math.max(delaySeconds ?? 0, secondsUntil(quietEnd, 60));
    }
  }
  await enqueueBackgroundJob(
    {
      version: BACKGROUND_JOB_MESSAGE_VERSION,
      kind: "run_step",
      runId,
      purpose,
      ...(options?.reason ? { reason: options.reason } : {}),
      ...(routine ? { routine: true } : {}),
    },
    delaySeconds !== undefined ? { delaySeconds } : undefined,
  );
}

/**
 * Direct Postgres execution fence for a hosted run step (zero `RunDO` / `commitSeq`).
 */
export function withDirectRunExecution<T>(
  db: Database,
  runId: RunId,
  generation: number,
  work: () => Promise<T>,
  options?: {
    isCancelled?: () => boolean;
    /** A redelivered job recovering its own Run after a failed attempt. */
    recovered?: boolean;
  },
): Promise<T> {
  const liveSql = sql<boolean>`EXISTS (
    SELECT 1 FROM "Run" r
    WHERE r.id = ${runId}::uuid
      AND r.status IN (${runStatus.enum.running}, ${runStatus.enum.paused}, ${runStatus.enum.paused_auth})
      AND coalesce((r.progress->>'attempt')::int, 1) = ${generation}
      AND ${notDeleted("r")}
      AND r."retiredAt" IS NULL
  )`;

  const assertLive = async (targetDb: Database) => {
    if (options?.isCancelled?.()) {
      throw new WorkflowInterruptedError("cancelled");
    }
    const { rows } = await getDb(targetDb).execute<{ ok: boolean }>(
      sql`SELECT ${liveSql} AS ok`,
    );
    if (!rows[0]?.ok) {
      throw new WorkflowInterruptedError("superseded");
    }
  };

  return withRunPage(() =>
    withWorkflowExecution(
      {
        runId,
        attempt: generation,
        database: db,
        live: liveSql,
        recovered: options?.recovered,
        claim: {
          fence: (tx) => assertLive(tx),
          check: () => assertLive(db),
        },
      },
      work,
    ),
  );
}

async function handleProviderDelayError(
  error: unknown,
  runId: RunId,
  purpose: HostedRunStepPurpose,
): Promise<ExecuteRunStepJobResult | null> {
  const funding = findFundingWait(error);
  const providerStop = findErrorCause(
    error,
    (cause): cause is GatewayProviderStopError =>
      cause instanceof GatewayProviderStopError,
  );
  if (!funding && !providerStop) return null;

  const waitUntil = funding?.until ?? providerStop!.until;
  const retryAfterMs = Math.max(5_000, waitUntil.getTime() - Date.now());
  const cronGate = getCronGateStub();
  await recordCronProviderOutcome(cronGate, AI_GATEWAY_PROVIDER, {
    kind:
      funding || providerStop?.kind === "funding" ? "funding" : "rate_limited",
    retryAfterMs,
    upstream: true,
  });

  const delaySeconds = secondsUntil(waitUntil.getTime(), 5);
  const reason = funding ? "funding_wait" : "provider_backoff";
  log.info("run step waits for its provider", {
    runId,
    purpose,
    reason,
    delaySeconds,
  });
  await requeueRunStep(runId, purpose, { delaySeconds, reason });
  return {
    status: "waiting",
    delaySeconds,
    detail: funding?.message ?? providerStop?.message ?? "provider_wait",
  };
}

/**
 * Count one failed coordinator page on its Run's live generation. Below
 * `MAX_COORDINATOR_ATTEMPTS` the step retries itself with backoff (acked, so
 * the queue never redelivers a twin); at the cap the Run fails.
 */
async function recordCoordinatorFailure(
  db: Database,
  row: RunRow,
  purpose: "mail_import" | "photo_inventory" | "purchase_repair",
  error: unknown,
): Promise<ExecuteRunStepJobResult> {
  const memoryReset = isIsolateMemoryLimitError(error);
  const [counted] = await getDb(db)
    .update(runTable)
    .set({
      progress: memoryReset
        ? sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('coordinatorFailures', coalesce((${runTable.progress}->>'coordinatorFailures')::int, 0) + 1, 'coordinatorMemoryResets', coalesce((${runTable.progress}->>'coordinatorMemoryResets')::int, 0) + 1)`
        : sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('coordinatorFailures', coalesce((${runTable.progress}->>'coordinatorFailures')::int, 0) + 1)`,
    })
    .where(
      and(
        eq(runTable.id, row.id),
        eq(runTable.status, "running"),
        row.dispatchEventId === null
          ? isNull(runTable.dispatchEventId)
          : eq(runTable.dispatchEventId, row.dispatchEventId),
      ),
    )
    .returning({
      failures: sql<number>`(${runTable.progress}->>'coordinatorFailures')::int`,
      memoryResets: sql<
        number | null
      >`(${runTable.progress}->>'coordinatorMemoryResets')::int`,
    });
  if (!counted) {
    // The Run ended or moved to another generation while this page failed.
    return { status: "skipped", detail: "coordinator_failure_superseded" };
  }
  const failures = counted.failures;
  const memoryResets = counted.memoryResets ?? 0;
  log.warn("coordinator page failed", {
    ...memorySnapshot(),
    runId: row.id,
    purpose,
    failures,
    memoryResets,
    error: getErrorMessage(error),
  });
  Sentry.withScope((scope) => {
    scope.setTag("cubby.run.purpose", purpose);
    scope.setContext("coordinator", { runId: row.id, failures, memoryResets });
    Sentry.captureException(error);
  });
  if (memoryReset && memoryResets >= MAX_COORDINATOR_MEMORY_RESETS) {
    // Resuming reloads the same oversized context. Fail cleanly; the detail
    // names no raw error so it never reads as a transient write fault.
    const { failed } = await markRunFailed(db, {
      runId: row.id,
      failureCode: "coordinator_retry_exhausted",
      detail: `Coordinator isolate exceeded its memory limit ${memoryResets} times`,
      dispatchEventId: row.dispatchEventId,
    });
    if (!failed)
      return { status: "skipped", detail: "coordinator_failure_superseded" };
    return {
      status: "terminal",
      runStatus: "failed",
      detail: "coordinator_memory_exhausted",
    };
  }
  if (failures >= MAX_COORDINATOR_ATTEMPTS) {
    // The detail names no raw error: a transient-looking one would make the
    // Mail import lifecycle spawn a successor and restart the ladder.
    const { failed } = await markRunFailed(db, {
      runId: row.id,
      failureCode: "coordinator_retry_exhausted",
      detail: `Coordinator page failed ${failures} consecutive times`,
      dispatchEventId: row.dispatchEventId,
    });
    if (!failed)
      return { status: "skipped", detail: "coordinator_failure_superseded" };
    return {
      status: "terminal",
      runStatus: "failed",
      detail: "coordinator_retry_exhausted",
    };
  }
  const delaySeconds = coordinatorRetryDelaySeconds(failures);
  await requeueRunStep(row.id, purpose, {
    delaySeconds,
    reason: "coordinator_retry",
  });
  return { status: "waiting", delaySeconds, detail: "coordinator_retry" };
}

const COORDINATOR_MAINTENANCE_DELAY_SECONDS = 300;
const COORDINATOR_LEASE_RECOVERY_REASON = "lease_recovery";

export function heldCoordinatorRetry(
  purpose: HostedRunStepPurpose,
  reason: string | undefined,
  expiry: number | null | undefined,
) {
  if (reason === COORDINATOR_LEASE_RECOVERY_REASON) return null;
  // A browser reply may race the page's final signal drain and release.
  // Retry once before falling back to the ordinary expiry probe.
  if (purpose === "purchase_repair" && reason === "member_prompt")
    return { reason: "browser_handoff", delaySeconds: 1 };
  const limit = Math.ceil(COORDINATOR_SLOT_LEASE_MS / 1000) + 5;
  return {
    reason: COORDINATOR_LEASE_RECOVERY_REASON,
    delaySeconds: expiry ? Math.min(limit, secondsUntil(expiry, 5)) : limit,
  };
}

async function executeCoordinatorStep(
  db: Database,
  row: RunRow,
  purpose: "mail_import" | "photo_inventory" | "purchase_repair",
  memberRequested: boolean,
  stepReason?: string,
): Promise<ExecuteRunStepJobResult> {
  const cronGate = getCronGateStub();
  const parsedPurpose = agentImportRunPurpose.parse(purpose);

  // Non-reentrant per Run: a duplicate delivery never enters `work()` beside
  // its twin. Schedule one delayed `lease_recovery` probe past the live lease
  // expiry so a dead Worker's Run recovers promptly instead of waiting for
  // daily maintenance; if the probe still sees `already_held`, a new holder is
  // actively running so the probe drops cleanly with no twin chain.
  const lease = { runId: row.id, token: crypto.randomUUID() };
  const slot = await acquireCronGateSlot(
    cronGate,
    COORDINATOR_SLOT_POOL,
    lease.runId,
    lease.token,
    { maxSlots: MAX_COORDINATOR_SLOTS, leaseMs: COORDINATOR_SLOT_LEASE_MS },
  );
  if (!slot.acquired) {
    if (stepReason === DIRECT_RUN_STEP_REASON)
      return { status: "skipped", detail: "left_to_queued_step" };
    if (slot.reason === "already_held") {
      const retry = heldCoordinatorRetry(
        purpose,
        stepReason,
        slot.earliestExpiryMs,
      );
      if (!retry)
        return { status: "skipped", detail: "coordinator_already_active" };
      await requeueRunStep(row.id, parsedPurpose, retry);
      return {
        status: "waiting",
        delaySeconds: retry.delaySeconds,
        detail:
          retry.reason === "browser_handoff"
            ? retry.reason
            : "coordinator_lease_recovery",
      };
    }
    // A page frees its slot when it ends, long before its lease expires.
    const delaySeconds = SLOT_UNAVAILABLE_RETRY_SECONDS;
    await requeueRunStep(row.id, parsedPurpose, {
      delaySeconds,
      reason: "slot_unavailable",
    });
    return {
      status: "waiting",
      delaySeconds,
      detail: "coordinator_slot_unavailable",
    };
  }

  try {
    const gate = await checkCronProviderGate(cronGate, AI_GATEWAY_PROVIDER, {
      respectQuietHours: !memberRequested,
    });
    if (!gate.admitted) {
      const delaySeconds = secondsUntil(gate.retryAtMs, 5);
      await requeueRunStep(row.id, parsedPurpose, {
        delaySeconds,
        reason: gate.cause,
      });
      return {
        status: "waiting",
        delaySeconds,
        detail: gate.cause,
      };
    }

    if (!row.dispatchEventId) {
      return { status: "paused", detail: "no_dispatch_generation" };
    }

    const env = getCoordinatorHostEnv();
    if (!env) {
      return { status: "skipped", detail: "no_worker_env" };
    }
    if (isMaintenanceMode(env)) {
      await requeueRunStep(row.id, parsedPurpose, {
        delaySeconds: COORDINATOR_MAINTENANCE_DELAY_SECONDS,
        reason: "maintenance",
      });
      return {
        status: "waiting",
        delaySeconds: COORDINATOR_MAINTENANCE_DELAY_SECONDS,
        detail: "maintenance",
      };
    }

    const generation = row.dispatchEventId;
    const hostedClaim: PurchaseCoordinatorClaim = {
      mode: "run_actor",
      ...lease,
      generation,
      workClass: memberRequested ? "immediate" : runWorkClass(row),
      sendBefore: Date.now() + COORDINATOR_SEND_WINDOW_MS,
    };
    const { deliverPurchaseDispatch, coordinatorEnvironment } =
      await loadCoordinatorRuntime();
    const pending: Promise<unknown>[] = [];
    const hostEnv = coordinatorEnvironment(
      env,
      {
        waitUntil: (work) => {
          pending.push(work);
        },
      },
      hostedClaim,
    );

    let outcome: CoordinatorPage;
    try {
      if (row.coordinatorStartedAt === null) {
        const event = purchaseAgentEvent.parse({
          version: 1,
          runId: row.id,
          purpose: parsedPurpose,
          eventId: generation,
          generation,
          type: "start_or_resume",
        });
        await deliverPurchaseDispatch(event, hostEnv);
      }

      memoryCheckpoint("worker.coordinator.start", {}, row.id);
      const agentId = importRunAgentIdentity(row.id, parsedPurpose);
      // A page can run for minutes: hold no Postgres pool across the RPC.
      outcome = await withInvocationDbReleased(() =>
        hostEnv.coordinator(agentId).work(hostedClaim),
      );
      memoryCheckpoint("worker.coordinator.return", {}, row.id);
      await Promise.allSettled(pending);
    } catch (error) {
      if (isWorkflowInterrupted(error))
        return { status: "skipped", detail: "interrupted" };
      if (isMaintenanceMode(env)) {
        await requeueRunStep(row.id, parsedPurpose, {
          delaySeconds: COORDINATOR_MAINTENANCE_DELAY_SECONDS,
          reason: "maintenance",
        });
        return {
          status: "waiting",
          delaySeconds: COORDINATOR_MAINTENANCE_DELAY_SECONDS,
          detail: "maintenance",
        };
      }
      const providerDelay = await handleProviderDelayError(
        error,
        row.id,
        parsedPurpose,
      );
      if (providerDelay) return providerDelay;
      return await recordCoordinatorFailure(db, row, parsedPurpose, error);
    }
    if (outcome.state === "busy") {
      if (stepReason === COORDINATOR_LEASE_RECOVERY_REASON)
        return { status: "skipped", detail: "coordinator_already_active" };
      const delaySeconds = Math.ceil(COORDINATOR_SLOT_LEASE_MS / 1000);
      await requeueRunStep(row.id, parsedPurpose, {
        delaySeconds,
        reason: COORDINATOR_LEASE_RECOVERY_REASON,
      });
      return {
        status: "waiting",
        delaySeconds,
        detail: "coordinator_lease_recovery",
      };
    }

    const latest = await readRun(db, row.id);
    if (!latest || latest.deletedAt || latest.retiredAt) {
      return { status: "terminal", runStatus: "cancelled", detail: "retired" };
    }
    if (runStatusEnded(latest.status)) {
      return { status: "terminal", runStatus: latest.status };
    }
    if (latest.status !== "running") {
      return { status: "paused", detail: `run_status_${latest.status}` };
    }
    // The agent may already have freed the slot. Never clear a later
    // page's failure or the counter of a restarted Run.
    const priorFailures = coordinatorFailuresOf(row.progress);
    if (priorFailures > 0) {
      await getDb(db)
        .update(runTable)
        .set({ progress: sql`${runTable.progress} - 'coordinatorFailures'` })
        .where(
          and(
            eq(runTable.id, row.id),
            eq(runTable.status, "running"),
            eq(runTable.dispatchEventId, generation),
            sql`${runTable.progress}->>'coordinatorFailures' = ${String(priorFailures)}`,
          ),
        );
    }

    if (outcome.state === "checkpoint") {
      await requeueRunStep(row.id, parsedPurpose, { reason: "checkpoint" });
      return { status: "continued", detail: "checkpoint" };
    }
    if (outcome.state === "daylight") {
      const quietEnd = quietHoursEndAt(Date.now());
      const delaySeconds = quietEnd ? secondsUntil(quietEnd, 60) : 60;
      await requeueRunStep(row.id, parsedPurpose, {
        delaySeconds,
        reason: "daylight",
      });
      return { status: "waiting", delaySeconds, detail: "daylight" };
    }
    if (outcome.state === "waiting") {
      const delaySeconds = secondsUntil(outcome.at, 5);
      await requeueRunStep(row.id, parsedPurpose, {
        delaySeconds,
        reason: "waiting",
      });
      return { status: "waiting", delaySeconds, detail: "waiting" };
    }
    return { status: "paused", detail: "idle" };
  } finally {
    await releaseCronGateSlot(
      cronGate,
      COORDINATOR_SLOT_POOL,
      lease.runId,
      lease.token,
    );
  }
}

async function executeStepLedgerStep(
  db: Database,
  row: RunRow,
  purpose: "maintenance" | "sweep",
  generation: number,
): Promise<ExecuteRunStepJobResult> {
  if (purpose === "sweep" && (await scheduledSweepAhead(db, row.id))) {
    await requeueRunStep(row.id, purpose, {
      delaySeconds: SWEEP_TURN_DELAY_SECONDS,
      reason: "sweep_turn",
    });
    return {
      status: "waiting",
      delaySeconds: SWEEP_TURN_DELAY_SECONDS,
      detail: "sweep_turn",
    };
  }

  try {
    const { advanceHostedStepRun } =
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only step Runs need the step driver registry in the queue isolate (#5075).
      await import("~/server/workflows/runs/hosted-step-run");
    const outcome = await withDirectRunExecution(db, row.id, generation, () =>
      withHostedRunInputSnapshot(row.id, row.input, () =>
        advanceHostedStepRun(db, { runId: row.id, attempt: generation }, row),
      ),
    );
    if (outcome.kind === "continue") {
      const delaySeconds =
        outcome.waitSeconds && outcome.waitSeconds > 0
          ? outcome.waitSeconds
          : undefined;
      await requeueRunStep(row.id, purpose, {
        delaySeconds,
        reason: outcome.awaitsAnswers ? "awaits_answers" : "next_step",
      });
      return {
        status: "continued",
        ...(delaySeconds !== undefined ? { delaySeconds } : {}),
      };
    }
    if (outcome.kind === "paused") {
      if (outcome.until) {
        const delaySeconds = secondsUntil(outcome.until.getTime(), 5);
        await requeueRunStep(row.id, purpose, {
          delaySeconds,
          reason: outcome.reason,
        });
        return { status: "waiting", delaySeconds, detail: outcome.reason };
      }
      return { status: "paused", detail: outcome.reason };
    }
    if (outcome.kind === "finished") {
      if (purpose === "sweep") {
        await wakeNextScheduledSweep(db, row.id);
      }
      return { status: "terminal", runStatus: "completed" };
    }
    // A refresh widened the Run after this job read it, and nothing else will
    // wake it, unless another job already started its step.
    const latest = purpose === "sweep" ? await readRun(db, row.id) : null;
    if (
      latest?.status === "running" &&
      !sameRunInput(latest.input, row.input) &&
      !(await runStepStarted(db, row.id))
    ) {
      await requeueRunStep(row.id, purpose, { reason: "next_step" });
      return { status: "continued", detail: "input_changed" };
    }
    return { status: "skipped", detail: "claim_lost" };
  } catch (error) {
    if (isWorkflowInterrupted(error)) {
      return { status: "skipped", detail: "interrupted" };
    }
    const providerDelay = await handleProviderDelayError(
      error,
      row.id,
      purpose,
    );
    if (providerDelay) return providerDelay;
    throw error;
  }
}

async function executeMailDiscoveryStep(
  db: Database,
  row: RunRow,
  generation: number,
  memberRequested: boolean,
): Promise<ExecuteRunStepJobResult> {
  const cronGate = getCronGateStub();
  if (row.actorUserId) {
    const gate = await checkCronProviderGate(
      cronGate,
      `gmail:${row.actorUserId}`,
      { respectQuietHours: !memberRequested },
    );
    if (!gate.admitted) {
      const delaySeconds = secondsUntil(gate.retryAtMs, 5);
      await requeueRunStep(row.id, "mail_discovery", {
        delaySeconds,
        reason: gate.cause,
      });
      return { status: "waiting", delaySeconds, detail: gate.cause };
    }
  }

  const params = {
    runId: row.id,
    attempt: generation,
    purpose: "mail_discovery" as const,
  };

  try {
    return await withDirectRunExecution(db, row.id, generation, async () => {
      const parked = await parkHistoricalMailDiscovery(db, row.id, params);
      if (parked === true) {
        return { status: "paused", detail: "historical_mail_import_off" };
      }

      if (
        row.status === "paused" &&
        row.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT
      ) {
        const wait = await resumeClaimedWorkflowRun(
          db,
          params,
          "mail_admission",
        );
        if (wait instanceof Date) {
          const delaySeconds = secondsUntil(wait.getTime(), 15);
          await requeueRunStep(row.id, "mail_discovery", {
            delaySeconds,
            reason: "mail_admission",
          });
          return {
            status: "waiting",
            delaySeconds,
            detail: "mail_admission",
          };
        }
      }

      const conflict = await recheckRunningMailDiscoveryAdmission(db, params);
      if (conflict instanceof Date) {
        const delaySeconds = secondsUntil(conflict.getTime(), 15);
        await requeueRunStep(row.id, "mail_discovery", {
          delaySeconds,
          reason: "mail_admission_conflict",
        });
        return {
          status: "waiting",
          delaySeconds,
          detail: "mail_admission_conflict",
        };
      }

      const savedCursor: z.JSONType | null =
        discoveryStepProgressSchema.safeParse(row.progress).data
          ?.discoveryStepCursor ?? null;

      const { advanceHostedMailDiscoveryPage } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only discovery needs mailbox paging in the queue isolate (#5075).
        await import("~/server/workflows/runs/hosted-mail-discovery");
      const page = await advanceHostedMailDiscoveryPage(
        db,
        params,
        savedCursor,
      );
      if (page.done) {
        await getDb(db)
          .update(runTable)
          .set({
            progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) - 'discoveryStepCursor'`,
          })
          .where(eq(runTable.id, row.id));
        // A clean mailbox discovery proves OAuth is healthy; retire older paused_auth runs for the same mailbox.
        const mailboxId =
          typeof row.input === "object" &&
          row.input !== null &&
          "mailboxId" in row.input &&
          typeof row.input.mailboxId === "string"
            ? row.input.mailboxId
            : null;
        if (row.ledgerPartyId && mailboxId) {
          await getDb(db)
            .update(runTable)
            .set({ retiredAt: new Date(), updatedAt: new Date() })
            .where(
              and(
                notDeleted(runTable),
                eq(runTable.purpose, "mail_discovery"),
                eq(runTable.ledgerPartyId, row.ledgerPartyId),
                eq(runTable.status, "paused_auth"),
                isNull(runTable.retiredAt),
                ne(runTable.id, row.id),
                sql`${runTable.input}->>'mailboxId' = ${mailboxId}`,
              ),
            );
        }
        return { status: "terminal", runStatus: "completed" };
      }

      await getDb(db)
        .update(runTable)
        .set({
          progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('discoveryStepCursor', ${JSON.stringify(page.cursor ?? null)}::jsonb)`,
          heartbeatAt: new Date(),
        })
        .where(eq(runTable.id, row.id));
      await requeueRunStep(row.id, "mail_discovery", { reason: "next_page" });
      return { status: "continued", detail: "next_page" };
    });
  } catch (error) {
    if (isWorkflowInterrupted(error)) {
      return { status: "skipped", detail: "interrupted" };
    }
    const backpressure = mailDiscoveryBackpressure(error);
    if (backpressure instanceof MailDiscoveryBackpressureError) {
      const yielded = await releaseRoutineMailDiscovery(
        db,
        params,
        backpressure,
      ).catch(() => null);
      if (yielded === "failed") {
        return {
          status: "terminal",
          runStatus: "failed",
          detail: backpressure.message,
        };
      }
      const delaySeconds = secondsUntil(
        (yielded ?? backpressure.until).getTime(),
        15,
      );
      await requeueRunStep(row.id, "mail_discovery", {
        delaySeconds,
        reason: "backpressure",
      });
      return { status: "waiting", delaySeconds, detail: backpressure.message };
    }
    const providerDelay = await handleProviderDelayError(
      error,
      row.id,
      "mail_discovery",
    );
    if (providerDelay) return providerDelay;
    throw error;
  }
}

async function executeMailReclassifyStep(
  db: Database,
  row: RunRow,
  generation: number,
  memberRequested: boolean,
): Promise<ExecuteRunStepJobResult> {
  const cronGate = getCronGateStub();
  const parsedInput = mailReclassifyRunInput.safeParse(row.input).data;
  const gatesToCheck = [
    AI_GATEWAY_PROVIDER,
    ...(!parsedInput?.retained && row.actorUserId
      ? [`gmail:${row.actorUserId}`]
      : []),
  ];
  for (const provider of gatesToCheck) {
    const gate = await checkCronProviderGate(cronGate, provider, {
      respectQuietHours: !memberRequested,
    });
    if (!gate.admitted) {
      const delaySeconds = secondsUntil(gate.retryAtMs, 5);
      await requeueRunStep(row.id, "mail_reclassify", {
        delaySeconds,
        reason: gate.cause,
      });
      return { status: "waiting", delaySeconds, detail: gate.cause };
    }
  }

  try {
    const { advanceHostedReclassificationRun } =
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only reclassification needs the classifier in the queue isolate (#5075).
      await import("~/server/workflows/runs/hosted-reclassification");
    const remaining = await withDirectRunExecution(db, row.id, generation, () =>
      advanceHostedReclassificationRun(db, {
        runId: row.id,
        attempt: generation,
      }),
    );
    if (remaining === null) {
      return { status: "skipped", detail: "claim_lost" };
    }
    if (remaining > 0) {
      await requeueRunStep(row.id, "mail_reclassify", {
        reason: "next_email",
      });
      return { status: "continued", detail: `${remaining}_remaining` };
    }
    return { status: "terminal", runStatus: "completed" };
  } catch (error) {
    if (isWorkflowInterrupted(error)) {
      return { status: "skipped", detail: "interrupted" };
    }
    const providerDelay = await handleProviderDelayError(
      error,
      row.id,
      "mail_reclassify",
    );
    if (providerDelay) return providerDelay;
    throw error;
  }
}

function windowEndDate(mode: ShopSyncMode, from: string, to: string): string {
  return mode === "backfill" ? [shiftPlainDate(from, 13), to].sort()[0]! : to;
}

function midpointPlainDate(from: string, to: string): string {
  const start = Date.parse(`${from}T00:00:00Z`);
  const end = Date.parse(`${to}T00:00:00Z`);
  const days = Math.floor((end - start) / MS_PER_DAY);
  return shiftPlainDate(from, Math.floor(days / 2));
}

/**
 * `tracking` polls only Shop's in-progress orders (no date window) so active
 * packages refresh cheaply; `incremental` and `backfill` page date windows of
 * every order. The two never share a pagination cursor.
 */
function buildShopSearchRequest(
  mode: ShopSyncMode,
  page: Pick<ShopSyncCursor, "from" | "to" | "recent" | "cursor">,
): ShopOrderSearch {
  const bounded = shopWindowBounded(mode, page);
  return {
    filters: {
      status: bounded ? "all" : "in_progress",
      ...(bounded && { date: { from: page.from, to: page.to } }),
    },
    pagination: { limit: 10, ...(page.cursor && { cursor: page.cursor }) },
  };
}

const shopWindowBounded = (
  mode: ShopSyncMode,
  page: Pick<ShopSyncCursor, "recent">,
) => mode === "backfill" || (mode === "incremental" && page.recent !== false);

/**
 * Keep one backstop step per Run while the account DO owns its next fetch.
 * Every DO wake and every backstop otherwise starts another step chain, and
 * the extra chains re-hit Shop, record false local deferrals and keep pushing
 * the pending fetch forward until the Run stalls.
 */
async function awaitShopPrefetch(
  db: Database,
  row: RunRow,
  generation: number,
  readyAt: number,
  backstopAt: number | null,
): Promise<ExecuteRunStepJobResult> {
  const now = Date.now();
  if (backstopAt !== null && backstopAt > now + 1_000)
    return { status: "skipped", detail: "awaiting_shop_prefetch" };
  const nextBackstop = Math.max(readyAt, now) + SHOP_PREFETCH_BACKSTOP_MS;
  await getDb(db)
    .update(runTable)
    .set({
      progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('attempt', ${generation}::int, 'shopBackstopAt', ${new Date(nextBackstop).toISOString()}::text, 'waitingUntil', ${new Date(readyAt).toISOString()}::text)`,
      heartbeatAt: new Date(),
    })
    .where(and(eq(runTable.id, row.id), eq(runTable.status, "running")));
  const delaySeconds = secondsUntil(nextBackstop, 5);
  await requeueRunStep(row.id, "shop_sync", {
    delaySeconds,
    reason: "shop_prefetch_backstop",
  });
  return { status: "waiting", delaySeconds, detail: "awaiting_shop_prefetch" };
}

function nextShopCursorToken(rawPagination: unknown): string | undefined {
  const parsed = shopPaginationSchema.safeParse(rawPagination).data;
  if (!parsed?.has_next_page) return undefined;
  return parsed.next_cursor ?? parsed.end_cursor ?? parsed.cursor ?? undefined;
}

async function saveShopCursor(
  db: Database,
  runId: RunId,
  generation: number,
  cursor: ShopSyncCursor,
  wait?: {
    failureCode: string | null;
    waitingUntil: string | null;
    backstopAt?: string | null;
  },
): Promise<void> {
  const waitingUntil = wait?.waitingUntil ?? null;
  const backstopAt = wait?.backstopAt ?? null;
  const progressSql = waitingUntil
    ? sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'shopBackstopAt') || jsonb_build_object('attempt', ${generation}::int, 'shopCursor', ${JSON.stringify(cursor)}::jsonb, 'waitingUntil', ${waitingUntil}::text)${backstopAt ? sql` || jsonb_build_object('shopBackstopAt', ${backstopAt}::text)` : sql``}`
    : sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'waitingUntil' - 'shopBackstopAt') || jsonb_build_object('attempt', ${generation}::int, 'shopCursor', ${JSON.stringify(cursor)}::jsonb)${backstopAt ? sql` || jsonb_build_object('shopBackstopAt', ${backstopAt}::text)` : sql``}`;
  await getDb(db)
    .update(runTable)
    .set({
      progress: progressSql,
      failureCode: wait?.failureCode ?? null,
      heartbeatAt: new Date(),
    })
    .where(and(eq(runTable.id, runId), eq(runTable.status, "running")));
}

async function executeShopSyncStep(
  db: Database,
  row: RunRow,
  generation: number,
): Promise<ExecuteRunStepJobResult> {
  const parsedInput = shopSyncInput.safeParse(row.input).data;
  if (!parsedInput || !row.ledgerPartyId || !row.actorUserId) {
    return { status: "skipped", detail: "invalid_shop_sync_input" };
  }
  const account = externalAccountStub("shop", row.ledgerPartyId);
  if (!account) {
    return { status: "skipped", detail: "no_shop_account_binding" };
  }
  const parsedProgress = shopSyncProgressSchema.safeParse(row.progress).data;
  const page = shopSyncCursorSchema.parse(
    parsedProgress?.shopCursor ?? {
      from: parsedInput.from,
      to: windowEndDate(parsedInput.mode, parsedInput.from, parsedInput.to),
      // Incremental Runs page the recent date window; in-progress orders are
      // the separate `tracking` poll.
      ...(parsedInput.mode === "incremental" && { recent: true }),
      ...(parsedInput.mode === "tracking" && { recent: false }),
    },
  );
  if (page.done) {
    await account.cancelPendingFetch(row.id, generation).catch(() => {
      // SILENT: Best-effort ShopAccountDO pending fetch cleanup on completion.
    });
    return { status: "terminal", runStatus: "completed" };
  }

  const request = buildShopSearchRequest(parsedInput.mode, page);
  const prefetch: ShopPrefetchState = await retryDoCall(
    async (): Promise<ShopPrefetchState> =>
      account.consumePrefetchedOrders(row.id, request, generation),
    { maxAttempts: 2 },
  ).catch((): ShopPrefetchState => ({ state: "none" }));
  if (prefetch.state === "pending") {
    if (prefetch.readyAt > Date.now() - SHOP_PREFETCH_STALL_MS)
      return awaitShopPrefetch(
        db,
        row,
        generation,
        prefetch.readyAt,
        parsedProgress?.shopBackstopAt
          ? Date.parse(parsedProgress.shopBackstopAt)
          : null,
      );
    // The account alarm never ran this fetch; take it over directly.
    await account.cancelPendingFetch(row.id, generation).catch(() => {
      // SILENT: a stale pending entry is fenced by generation and request key.
    });
  }
  const response: ShopRead<ShopOrders> =
    (prefetch.state === "ready" ? prefetch.response : null) ??
    (await retryDoCall(
      async (): Promise<ShopRead<ShopOrders>> =>
        account.searchOrders(request, {
          paced: parsedInput.mode === "backfill",
        }),
      { maxAttempts: 2 },
    ));

  const bounded = shopWindowBounded(parsedInput.mode, page);
  const priorCounts = shopWindowCountsSchema.parse(page.counts ?? {});

  if (!response.ok) {
    if (response.code === "upstream_response_rejected") {
      if (!bounded) {
        if (parsedInput.mode === "tracking" && page.rejectedOnce) {
          await completeShopSyncRun(db, row.id, generation, {
            skippedDays: [],
            provenCoveredThrough: null,
          });
          return { status: "terminal", runStatus: "completed" };
        }
        if (!page.rejectedOnce) {
          const nextCursor: ShopSyncCursor = { ...page, rejectedOnce: true };
          await saveShopCursor(db, row.id, generation, nextCursor);
          const delaySeconds = Math.ceil(
            SHOP_REJECTED_INCREMENTAL_RETRY_MS / 1_000,
          );
          await requeueRunStep(row.id, "shop_sync", {
            delaySeconds,
            reason: "shop_rejected_retry",
          });
          return { status: "waiting", delaySeconds, detail: response.detail };
        }
        const nextCursor: ShopSyncCursor = {
          from: parsedInput.from,
          to: parsedInput.to,
          recent: true,
        };
        await saveShopCursor(db, row.id, generation, nextCursor);
        await requeueRunStep(row.id, "shop_sync", {
          reason: "shop_fallback_recent",
        });
        return { status: "continued", detail: "fallback_recent" };
      }

      if (page.from < page.to) {
        const mid = midpointPlainDate(page.from, page.to);
        const nextCursor: ShopSyncCursor = {
          ...page,
          to: mid,
          cursor: undefined,
          counts: shopWindowCountsSchema.parse({}),
          windowOrderIds: [],
        };
        await saveShopCursor(db, row.id, generation, nextCursor);
        await requeueRunStep(row.id, "shop_sync", {
          reason: "shop_window_bisect",
        });
        return { status: "continued", detail: "window_bisect" };
      }

      const skippedDays = [
        ...(page.skippedDays ?? []),
        { day: page.from, detail: response.detail ?? null },
      ];
      const nextFrom = shiftPlainDate(page.to, 1);
      if (nextFrom > parsedInput.to) {
        await completeShopSyncRun(db, row.id, generation, {
          skippedDays,
          provenCoveredThrough: page.lastCoveredTo ?? null,
        });
        return { status: "terminal", runStatus: "completed" };
      }
      const nextCursor: ShopSyncCursor = {
        from: nextFrom,
        to: windowEndDate(parsedInput.mode, nextFrom, parsedInput.to),
        recent: page.recent,
        skippedDays,
        lastCoveredTo: page.lastCoveredTo,
      };
      await saveShopCursor(db, row.id, generation, nextCursor);
      await requeueRunStep(row.id, "shop_sync", { reason: "shop_day_skipped" });
      return { status: "continued", detail: "day_skipped" };
    }

    // Rate-limited: delegate prefetch to ShopAccountDO and schedule a backstop job.
    // Admission pacing is only the short pace interval: it neither counts as
    // a deferral nor marks the Run rate-limited.
    const pacing =
      response.source === "local_gate" &&
      response.detail === SHOP_PACING_DETAIL;
    const yieldExtra =
      parsedInput.mode === "backfill" ? SHOP_BACKFILL_RATE_LIMIT_YIELD_MS : 0;
    const rawReadyAt = Date.now() + response.retryAfterMs + yieldExtra;
    const quietEnd = quietHoursEndAt(rawReadyAt);
    const readyAt = quietEnd ? Math.max(rawReadyAt, quietEnd) : rawReadyAt;
    const updatedCounts = {
      ...priorCounts,
      upstream429Count:
        priorCounts.upstream429Count +
        (response.source === "local_gate" ? 0 : 1),
      localDeferralCount:
        priorCounts.localDeferralCount +
        (response.source === "local_gate" && !pacing ? 1 : 0),
    };
    const backstopAt = readyAt + SHOP_PREFETCH_BACKSTOP_MS;
    await saveShopCursor(
      db,
      row.id,
      generation,
      {
        ...page,
        counts: updatedCounts,
      },
      {
        failureCode: pacing ? null : "rate_limited",
        waitingUntil: new Date(readyAt).toISOString(),
        backstopAt: new Date(backstopAt).toISOString(),
      },
    );
    await retryDoCall(
      () =>
        account.schedulePendingFetch({
          runId: row.id,
          generation,
          mode: parsedInput.mode,
          request,
          readyAt,
        }),
      { maxAttempts: 2 },
    );
    const delaySeconds = secondsUntil(backstopAt, 5);
    await requeueRunStep(row.id, "shop_sync", {
      delaySeconds,
      reason: "shop_rate_limited_backstop",
    });
    return {
      status: "waiting",
      delaySeconds,
      detail: response.detail ?? "shop_rate_limited",
    };
  }

  const orders = response.data.orders ?? [];
  const shipments = response.data.shipments ?? [];
  const mappedRecords = await Promise.all([
    ...orders.map((raw) => mapShopOrder(raw)),
    ...shipments.map((raw) => mapShopOrder(raw, true)),
  ]);
  const actor = buildActorContext(userId.parse(row.actorUserId), row.channel, {
    runId: row.id,
  });

  const nextToken = nextShopCursorToken(response.data.pagination);
  const counts = {
    ...priorCounts,
    pagesFetched: priorCounts.pagesFetched + 1,
    nativeOrders:
      priorCounts.nativeOrders +
      mappedRecords.filter((r) => r.row.source === "shopify").length,
    emailOrders:
      priorCounts.emailOrders +
      mappedRecords.filter((r) => r.row.source === "email").length,
    standaloneShipments:
      priorCounts.standaloneShipments +
      mappedRecords.filter((r) => r.row.source === "shipment").length,
  };
  const windowOrderIds = [
    ...new Set([
      ...(page.windowOrderIds ?? []),
      ...mappedRecords.map((r) => r.row.shopOrderId),
    ]),
  ];

  let nextCursor: ShopSyncCursor;
  let writeReceipt = false;
  let completeRun = false;
  let provenCoveredThrough: string | null | undefined;

  if (nextToken) {
    nextCursor = { ...page, cursor: nextToken, counts, windowOrderIds };
  } else if (parsedInput.mode === "tracking") {
    completeRun = true;
    nextCursor = { ...page, done: true, cursor: undefined, counts };
  } else if (!bounded) {
    nextCursor = {
      from: parsedInput.from,
      to: parsedInput.to,
      recent: true,
      skippedDays: page.skippedDays,
      lastCoveredTo: page.lastCoveredTo,
    };
  } else {
    writeReceipt = true;
    const nextFrom = shiftPlainDate(page.to, 1);
    const covered = page.to;
    if (nextFrom > parsedInput.to) {
      completeRun = true;
      provenCoveredThrough = covered;
      nextCursor = {
        ...page,
        done: true,
        cursor: undefined,
        counts,
        windowOrderIds,
        lastCoveredTo: covered,
      };
    } else {
      nextCursor = {
        from: nextFrom,
        to: windowEndDate(parsedInput.mode, nextFrom, parsedInput.to),
        recent: page.recent,
        skippedDays: page.skippedDays,
        lastCoveredTo: covered,
      };
    }
  }

  const {
    countLinkedShopPurchases,
    intakeShopOrder,
    reintakeUnlinkedShopifyOrders,
  } =
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only Shop needs its intake writers in the queue isolate (#5075).
    await import("~/domains/shop/server/operations/order-intake");
  const thumbnailTasks: Array<{
    purchaseId: PurchaseId;
    lines: readonly ExtractedPurchaseLine[];
  }> = [];

  await withDirectRunExecution(db, row.id, generation, () =>
    withTransactionDatabase(db, async (tx) => {
      for (const mapped of mappedRecords) {
        const result = await intakeShopOrder(
          tx,
          actor,
          row.ledgerPartyId!,
          row.id,
          mapped,
        );
        if (
          result.purchaseId &&
          mapped.candidate?.lines.some((line) => line.imageUrl)
        ) {
          thumbnailTasks.push({
            purchaseId: result.purchaseId,
            lines: mapped.candidate.lines,
          });
        }
      }
      if (completeRun && parsedInput.mode !== "tracking") {
        thumbnailTasks.push(
          ...(await reintakeUnlinkedShopifyOrders(
            tx,
            actor,
            row.ledgerPartyId!,
            row.id,
            new Set(mappedRecords.map((mapped) => mapped.row.shopOrderId)),
          )),
        );
      }

      const q = getDb(tx);
      if (writeReceipt) {
        const linkedPurchases = await countLinkedShopPurchases(
          tx,
          row.ledgerPartyId!,
          windowOrderIds,
        );
        await q
          .insert(shopSyncWindowReceipt)
          .values({
            ...counts,
            linkedPurchases,
            runId: row.id,
            ledgerPartyId: row.ledgerPartyId!,
            mode: parsedInput.mode,
            windowFrom: householdDateTime(page.from),
            windowTo: householdDateTime(shiftPlainDate(page.to, 1)),
          })
          .onConflictDoNothing();
      }

      if (completeRun) {
        await completeShopSyncRun(tx, row.id, generation, {
          skippedDays: nextCursor.skippedDays ?? [],
          provenCoveredThrough: provenCoveredThrough ?? null,
        });
      } else {
        await saveShopCursor(tx, row.id, generation, nextCursor);
      }
    }),
  );

  for (const task of thumbnailTasks) {
    await attachShopOrderLineThumbnails(db, task).catch((error: unknown) => {
      log.warn("shop_sync_thumbnail_failed", {
        runId: row.id,
        purchaseId: task.purchaseId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  if (completeRun) {
    await account.cancelPendingFetch(row.id, generation).catch(() => {
      // SILENT: Best-effort ShopAccountDO pending fetch cleanup on completion.
    });
    return { status: "terminal", runStatus: "completed" };
  }

  if (parsedInput.mode === "backfill") {
    const rawReadyAt = Date.now() + SHOP_BACKFILL_PACE_MS;
    const quietEnd = quietHoursEndAt(rawReadyAt);
    const readyAt = quietEnd ? Math.max(rawReadyAt, quietEnd) : rawReadyAt;
    const backstopAt = readyAt + SHOP_PREFETCH_BACKSTOP_MS;
    await saveShopCursor(db, row.id, generation, nextCursor, {
      failureCode: null,
      waitingUntil: new Date(readyAt).toISOString(),
      backstopAt: new Date(backstopAt).toISOString(),
    });
    await retryDoCall(
      () =>
        account.schedulePendingFetch({
          runId: row.id,
          generation,
          mode: parsedInput.mode,
          request: buildShopSearchRequest(parsedInput.mode, nextCursor),
          readyAt,
        }),
      { maxAttempts: 2 },
    );
    const delaySeconds = secondsUntil(backstopAt, 5);
    await requeueRunStep(row.id, "shop_sync", {
      delaySeconds,
      reason: "shop_backfill_pace",
    });
    return { status: "waiting", delaySeconds, detail: "shop_backfill_pace" };
  }

  await requeueRunStep(row.id, "shop_sync", { reason: "next_page" });
  return { status: "continued", detail: "next_page" };
}

async function completeShopSyncRun(
  db: Database,
  runId: RunId,
  generation: number,
  meta: {
    skippedDays: Array<{ day: string; detail: string | null }>;
    provenCoveredThrough: string | null;
  },
): Promise<void> {
  const progressPatch = {
    attempt: generation,
    partialCoverage: meta.skippedDays.length > 0,
    ...(meta.skippedDays.length > 0 ? { skippedDays: meta.skippedDays } : {}),
    provenCoveredThrough: meta.provenCoveredThrough,
  };
  const [completed] = await getDb(db)
    .update(runTable)
    .set({
      status: "completed",
      failureCode: null,
      endedAt: new Date(),
      progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'shopCursor' - 'waitingUntil') || ${JSON.stringify(progressPatch)}::jsonb`,
    })
    .where(and(eq(runTable.id, runId), eq(runTable.status, "running")))
    .returning({
      id: runTable.id,
      shortcode: runTable.shortcode,
      purpose: runTable.purpose,
      trigger: runTable.trigger,
    });
  if (completed) {
    await checkpointRunWorkProgress(db, completed.shortcode);
    await recordChange(db, {
      kind: "source",
      categories: ["run"],
      ringFromBackground: isMemberStartedRun(completed),
    });
  }
}

/**
 * Idempotent direct `BACKGROUND_QUEUE` step executor for all hosted Run purposes.
 * Executes one bounded step against Postgres and re-enqueues the next `run_step`
 * message when more work remains, using `CronGateDO` for quiet hours, provider
 * rate limits, and the 4-slot coordinator concurrency lease.
 */
export async function executeRunStepJob(
  db: Database,
  input: ExecuteRunStepJobInput,
): Promise<ExecuteRunStepJobResult> {
  const purpose = hostedRunStepPurposeSchema.parse(input.purpose);
  const runId = runEntityId.parse(input.runId);
  const row = await readRun(db, runId);
  if (!row || row.deletedAt || row.retiredAt) {
    return { status: "skipped", detail: "run_missing_or_retired" };
  }
  if (row.purpose !== purpose) {
    return { status: "skipped", detail: "purpose_mismatch" };
  }
  if (runStatusEnded(row.status)) {
    return {
      status: "terminal",
      runStatus: row.status,
      detail: "already_terminal",
    };
  }

  const memberRequested = isMemberRequestedRun(row);
  const routine = !memberRequested;
  if (routine) {
    const quietEnd = quietHoursEndAt(Date.now());
    if (quietEnd !== null) {
      const delaySeconds = secondsUntil(quietEnd, 60);
      await requeueRunStep(runId, purpose, {
        delaySeconds,
        reason: "quiet_hours",
        routine: true,
      });
      return { status: "waiting", delaySeconds, detail: "quiet_hours" };
    }
  }

  return routineStepStorage.run(routine, async () => {
    if (row.status === "paused_auth" && row.failureCode === "execution_limit") {
      const resumeAt = await pendingFundingResumeAt(db, runId);
      if (!resumeAt || resumeAt.getTime() <= Date.now()) {
        await resumeFundingPausedRuns(db);
        const refreshed = await readRun(db, runId);
        if (refreshed?.status === "running") {
          await requeueRunStep(runId, purpose, { reason: "funding_resumed" });
          return { status: "continued", detail: "funding_resumed" };
        }
        return { status: "paused", detail: "funding_paused" };
      }
      const delaySeconds = secondsUntil(resumeAt.getTime(), 30);
      await requeueRunStep(runId, purpose, {
        delaySeconds,
        reason: "funding_wait",
      });
      return { status: "waiting", delaySeconds, detail: "funding_wait" };
    }

    const isMailAdmissionWait =
      purpose === "mail_discovery" &&
      row.status === "paused" &&
      row.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT;
    if (row.status !== "running" && !isMailAdmissionWait) {
      return { status: "paused", detail: `run_status_${row.status}` };
    }

    const generation = attemptFromProgress(row.progress);
    if (
      row.status === "running" &&
      progressAttemptSchema.safeParse(row.progress).data?.attempt !==
        generation &&
      purpose !== "mail_reclassify"
    ) {
      await withDirectRunExecution(db, runId, generation, () =>
        writeRunningAttemptProgress(db, runId, generation, {
          progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('attempt', ${generation}::int)`,
        }),
      );
    }

    const outcome = await executePurposeStep(
      db,
      row,
      purpose,
      generation,
      memberRequested,
      input.reason,
    );
    const completed =
      outcome.status === "terminal" && outcome.runStatus === "completed";
    // A completed Run owes its summary (ADR 0036): one `record_analysis` job.
    if (completed) await queueRunSummary(db, runId);
    // A freed Mail import slot takes the next ready Email now; the singleton
    // sweep ignores the wake while a chain already runs.
    if (
      purpose === "mail_import" &&
      outcome.status === "terminal" &&
      (await hasEmailReadyForMailImport(db))
    )
      await wakePurchaseDiscovery("mail_import_settled");
    // A completed Run may have linked a receipt or left room to read the next. A
    // failed one starts none, so a spent allowance does not use up every purchase.
    if (
      completed &&
      (purpose === "mail_import" || purpose === "purchase_repair")
    ) {
      const { admitReceipts } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- isolates that finish no such Run skip the browser repair graph (#5075).
        await import("~/domains/retailer-capture/server/operations/admit-purchase-gap");
      await admitReceipts(db);
    }
    return outcome;
  });
}

function executePurposeStep(
  db: Database,
  row: RunRow,
  purpose: HostedRunStepPurpose,
  generation: number,
  memberRequested: boolean,
  stepReason?: string,
): Promise<ExecuteRunStepJobResult> {
  switch (purpose) {
    case "mail_import":
    case "photo_inventory":
    case "purchase_repair":
      return executeCoordinatorStep(
        db,
        row,
        purpose,
        memberRequested,
        stepReason,
      );
    case "maintenance":
    case "sweep":
      return executeStepLedgerStep(db, row, purpose, generation);
    case "mail_discovery":
      return executeMailDiscoveryStep(db, row, generation, memberRequested);
    case "mail_reclassify":
      return executeMailReclassifyStep(db, row, generation, memberRequested);
    case "shop_sync":
      return executeShopSyncStep(db, row, generation);
  }
}
