import { AsyncLocalStorage } from "node:async_hooks";

import { buildActorContext } from "@cubby/schemas/context";
import {
  parseEntityId,
  runEntityId,
  userId,
  type PurchaseId,
  type RunId,
} from "@cubby/schemas/identifiers";
import {
  agentImportRunPurpose,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import {
  hostedRunExecutionProgress,
  mailboxDiscoveryProgress,
  MAIL_DISCOVERY_ADMISSION_WAIT,
} from "@cubby/schemas/mailbox-research";
import {
  purchaseAgentEvent,
  type ExtractedPurchaseLine,
} from "@cubby/schemas/purchase-import";
import {
  isFullHistoryShopBackfill,
  isMemberStartedRun,
  mailReclassifyRunInput,
  runStatus,
  runWorkClass,
  type ShopBackfillSummary,
  type ShopBackfillUnresolvedSample,
  shopSyncInput,
  type ShopSyncInput,
} from "@cubby/schemas/run-fields";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import * as Sentry from "@sentry/cloudflare";
import { and, eq, inArray, isNull, lte, ne, sql } from "drizzle-orm";
import { z } from "zod";

import type {
  CoordinatorPage,
  PurchaseCoordinatorClaim,
} from "~/domains/purchase-agent/server/service/environment";
import { attachShopOrderLineThumbnails } from "~/domains/purchase-import/server/operations/line-thumbnails";
import {
  hasEmailReadyForMailImport,
  hasPrioritySenderRecheckCandidates,
} from "~/domains/purchase-import/server/repo/mail-import-run";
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
import {
  mapShopOrder,
  rawShopRecordIdentity,
  tryMapSourceOnlyShopOrder,
  type MappedShopOrder,
} from "~/domains/shop/server/policy/order";
import {
  SHOP_PACING_DETAIL,
  type ShopOrders,
  type ShopOrderSearch,
  type ShopPrefetchState,
  type ShopRead,
} from "~/domains/shop/server/policy/read";
import { scrubText } from "~/domains/shop/server/policy/scrub";
import { sumShopSyncReceiptTotals } from "~/domains/shop/server/repo/sync-health";
import { findErrorCause } from "~/lib/error-diagnostics";
import { householdDateTime, shiftPlainDate } from "~/lib/household-date";
import { nextMailCheck } from "~/lib/household-schedule";
import { findFundingWait } from "~/server/ai/budget";
import { resumeFundingPausedRuns } from "~/server/ai/funding-wait";
import { GatewayProviderStopError } from "~/server/ai/gateway-egress-client";
import { getCoordinatorHostEnv } from "~/server/cf-env";
import type { Database } from "~/server/db";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { withInvocationDbReleased } from "~/server/db/request-scope";
import { run as runTable, shopSyncWindowReceipt } from "~/server/db/schema";
import { WorkDeferredError } from "~/server/errors/work-errors";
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
import {
  deferredWorkDelaySeconds,
  quietHoursEndAt,
} from "~/server/machinery/cron-gate/policy";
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
  MAX_QUEUE_DELAY_SECONDS,
  type HostedRunStepPurpose,
  wakePurchaseDiscovery,
} from "~/server/worker/background-jobs";
import {
  WorkflowInterruptedError,
  assertWorkflowCurrent,
  isWorkflowInterrupted,
  withWorkflowExecution,
} from "~/server/workflows/runs/execution";
import {
  getPlacedRunServiceCall,
  loadCoordinatorRuntime,
} from "~/server/workflows/runs/hosted-coordinator";
import {
  hasMemberRequestProgress,
  mailDiscoveryBackpressure,
  MailDiscoveryBackpressureError,
  mailDiscoveryCheckpointSnapshot,
  parkHistoricalMailDiscovery,
  recheckRunningMailDiscoveryAdmission,
  releaseRoutineMailDiscovery,
  resumeClaimedWorkflowRun,
  saveMonotonicMailDiscoveryCursor,
} from "~/server/workflows/runs/lifecycle";
import {
  buildNextShopSummary,
  buildShopSearchRequest,
  isShopAuthError,
  isShopExpiredCursorDetail,
  isTransientShopInfraError,
  MAX_FULL_HISTORY_CURSOR_RESETS,
  MAX_SHOP_SYNC_RETRIES,
  midpointPlainDate,
  minPlacedAtIso,
  parseFullHistoryPagination,
  planNextShopCursor,
  resetFullHistoryTraversal,
  resolveShopSyncState,
  shopRetryDelaySeconds,
  shopStepSeqOf,
  shopSyncProgressSchema,
  shopWindowBounded,
  shopWindowCountsSchema,
  type ShopSyncAllCursor,
  type ShopSyncCursor,
  type ShopWindowCounts,
  windowEndDate,
} from "~/server/workflows/runs/shop-sync-helpers";

const log = createLogger("workflows.runs.step-executor");

const AI_GATEWAY_PROVIDER = "ai:gateway";
/** One pool for all coordinator purposes. */
export const MAX_COORDINATOR_SLOTS = 4;

/**
 * Automatic mail import may hold at most `MAX_COORDINATOR_SLOTS - 1` slots so
 * one coordinator slot stays open for member-started or non-mail work.
 */
export function coordinatorMaxSlots(
  purpose: "mail_import" | "photo_inventory" | "purchase_repair",
  memberRequested: boolean,
): number {
  return purpose === "mail_import" && !memberRequested
    ? MAX_COORDINATOR_SLOTS - 1
    : MAX_COORDINATOR_SLOTS;
}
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

type ExecuteRunStepJobInput = {
  runId: string;
  purpose: HostedRunStepPurpose;
  reason?: string;
};

type ExecuteRunStepJobResult =
  | { status: "skipped"; detail: string }
  | { status: "continued"; delaySeconds?: number; detail?: string }
  | { status: "waiting"; delaySeconds?: number; detail?: string }
  | {
      status: "paused";
      detail?: string;
      /** The Run left `running` during this step, which frees its import slot. */
      stoppedRunning?: true;
    }
  | { status: "terminal"; runStatus: string; detail?: string };

/**
 * Whether the step ended its Run's hold on a Mail import slot. An idle or
 * continued step leaves the Run `running`, so nothing opened up.
 */
export const freesImportSlot = (outcome: ExecuteRunStepJobResult): boolean =>
  outcome.status === "terminal" ||
  (outcome.status === "paused" && outcome.stoppedRunning === true);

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
  fundingReleasedAt: mailboxDiscoveryProgress.shape.fundingReleasedAt,
  phase: mailboxDiscoveryProgress.shape.phase.optional(),
  hostedDiscoveryFinalizedAttempt: z.int().positive().optional(),
});

function isReleasedMailDiscovery(row: RunRow): boolean {
  return (
    row.purpose === "mail_discovery" &&
    row.status === "paused_auth" &&
    row.failureCode === "execution_limit" &&
    Boolean(
      discoveryStepProgressSchema.safeParse(row.progress).data
        ?.fundingReleasedAt,
    )
  );
}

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
  return hasMemberRequestProgress(row.progress);
}

function attemptFromProgress(progress: unknown): number {
  const parsed = progressAttemptSchema.safeParse(progress);
  return parsed.success && parsed.data.attempt > 0 ? parsed.data.attempt : 1;
}

const deferredUntilSchema = z.object({
  deferredUntil: hostedRunExecutionProgress.shape.deferredUntil.unwrap(),
});

/** The recorded start of this Run's queued continuation, or null. */
function deferredUntilOf(progress: unknown): string | null {
  return deferredUntilSchema.safeParse(progress).data?.deferredUntil ?? null;
}

const memberRequestedAtSchema = z.object({ [PASS_MEMBER_KEY]: z.string() });

/** When a member last asked for this Run to run now, or null. */
function memberRequestedAtOf(progress: unknown): string | null {
  return (
    memberRequestedAtSchema.safeParse(progress).data?.[PASS_MEMBER_KEY] ?? null
  );
}

/**
 * Orphan recovery ignores a Run that moved in the last two minutes, so a
 * shorter wait needs no recorded deadline.
 */
const RECORDED_DEFERRAL_MIN_SECONDS = 60;

/**
 * Deliveries that carry news a waiting Run must act on before its deadline: a
 * member's request, restored funding or sign-in, or the coordinator's and Shop
 * account's own alarms. Any other delivery before the deadline repeats one the
 * queue already holds.
 */
const EARLY_WAKE_REASONS: ReadonlySet<string> = new Set([
  DIRECT_RUN_STEP_REASON,
  "member_launch",
  "member_wake",
  "member_run_now",
  "member_prompt",
  "retry_failed_slice",
  "start",
  "resume",
  "funding_ready",
  "agent_alarm",
  "auth_recovered",
  "device_reconnected",
  "scheduled_recovery",
  "manual_start",
  "manual_resume",
  "rate_limit_cleared",
  "shop_prefetch",
]);

const routineStepStorage = new AsyncLocalStorage<boolean>();

async function requeueRunStep(
  runId: string,
  purpose: HostedRunStepPurpose,
  options?: {
    delaySeconds?: number;
    reason?: string;
    routine?: boolean;
    requireDelivery?: boolean;
    deferQuietHours?: boolean;
  },
): Promise<number> {
  const routine = options?.routine ?? routineStepStorage.getStore() ?? false;
  let delaySeconds = options?.delaySeconds;
  if (routine || options?.deferQuietHours) {
    const nowMs = Date.now();
    const targetMs = nowMs + (delaySeconds ?? 0) * 1_000;
    const quietEnd = quietHoursEndAt(nowMs) ?? quietHoursEndAt(targetMs);
    if (quietEnd !== null) {
      delaySeconds = Math.max(delaySeconds ?? 0, secondsUntil(quietEnd, 60));
    }
  }
  if (delaySeconds !== undefined) {
    delaySeconds = Math.min(
      MAX_QUEUE_DELAY_SECONDS,
      Math.max(0, Math.ceil(delaySeconds)),
    );
  }
  const sent = await enqueueBackgroundJob(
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
  if (!sent) throw new Error(`Could not enqueue the ${purpose} Run step.`);
  return delaySeconds ?? 0;
}

/**
 * Queue this Run's next step for later and record when it runs, so orphan
 * recovery, the reaper and `Stuck` leave the waiting Run alone and an early
 * duplicate is dropped. The message goes first: a failed send records nothing
 * and the queue redelivers this step. The record applies only while the Run is
 * still in the generation that waits, and never over a member's request made
 * since. So `row` is the Run as this step claimed it, not a later read. Returns
 * the delay used.
 */
async function deferRunStep(
  db: Database,
  row: RunRow,
  purpose: HostedRunStepPurpose,
  options: NonNullable<Parameters<typeof requeueRunStep>[2]> & {
    delaySeconds: number;
  },
): Promise<number> {
  // Timed from before the send, so the queue never delivers early.
  const sentAt = Date.now();
  const delaySeconds = await requeueRunStep(row.id, purpose, options);
  if (delaySeconds >= RECORDED_DEFERRAL_MIN_SECONDS)
    await getDb(db)
      .update(runTable)
      .set({
        progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || ${JSON.stringify(
          {
            deferredUntil: new Date(
              sentAt + delaySeconds * 1_000,
            ).toISOString(),
          },
        )}::jsonb`,
      })
      .where(
        and(
          eq(runTable.id, row.id),
          inArray(runTable.status, [
            runStatus.enum.running,
            runStatus.enum.paused,
            runStatus.enum.paused_auth,
          ]),
          sql`coalesce((${runTable.progress}->>'attempt')::int, 1) = ${attemptFromProgress(row.progress)}`,
          sql`${runTable.dispatchEventId} IS NOT DISTINCT FROM ${row.dispatchEventId}`,
          sql`${runTable.progress}->>${PASS_MEMBER_KEY} IS NOT DISTINCT FROM ${memberRequestedAtOf(row.progress)}`,
          notDeleted(runTable),
          isNull(runTable.retiredAt),
        ),
      );
  return delaySeconds;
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
  db: Database,
  error: unknown,
  row: RunRow,
  purpose: HostedRunStepPurpose,
): Promise<ExecuteRunStepJobResult | null> {
  const funding = findFundingWait(error);
  const providerStop = findErrorCause(
    error,
    (cause): cause is GatewayProviderStopError =>
      cause instanceof GatewayProviderStopError,
  );
  const backpressure = findErrorCause(
    error,
    (cause): cause is MailDiscoveryBackpressureError =>
      cause instanceof MailDiscoveryBackpressureError,
  );
  if (!funding && !providerStop && backpressure) {
    // Preserve specialized MailDiscoveryBackpressureError handling (e.g.
    // completed-discovery continuation retry).
    return null;
  }
  const deferred =
    funding ??
    providerStop ??
    findErrorCause(
      error,
      (cause): cause is WorkDeferredError => cause instanceof WorkDeferredError,
    );
  if (!deferred) return null;

  const nowMs = Date.now();
  const waitSeconds = deferredWorkDelaySeconds(deferred, {
    nowMs,
    probeFallbackAtMs: nextMailCheck(new Date(nowMs)).getTime(),
  });
  if (funding || providerStop?.kind === "funding") {
    const retryAfterMs = Math.max(5_000, deferred.until.getTime() - nowMs);
    const cronGate = getCronGateStub();
    await recordCronProviderOutcome(cronGate, AI_GATEWAY_PROVIDER, {
      kind: "funding",
      retryAfterMs,
      upstream: true,
    });
  }

  const reason = funding
    ? "funding_wait"
    : providerStop
      ? providerStop.kind === "configuration"
        ? "deferred_configuration"
        : "provider_backoff"
      : deferred.probe
        ? `deferred_${deferred.probe}`
        : deferred.reason;
  const delaySeconds = await deferRunStep(db, row, purpose, {
    delaySeconds: waitSeconds,
    reason,
    deferQuietHours: true,
    requireDelivery: true,
  });
  log.info("run step deferred", {
    runId: row.id,
    purpose,
    reason,
    delaySeconds,
    ...(deferred.probe ? { probe: deferred.probe } : {}),
  });
  return {
    status: "waiting",
    delaySeconds,
    detail: deferred.message || reason,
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
  // Exhausted coordinator pages fail cleanly without raw error detail so
  // transient-looking text never causes the Mail import lifecycle to spawn a
  // successor and restart the ladder.
  const exhausted =
    memoryReset && memoryResets >= MAX_COORDINATOR_MEMORY_RESETS
      ? {
          detail: `Coordinator isolate exceeded its memory limit ${memoryResets} times`,
          resultDetail: "coordinator_memory_exhausted",
        }
      : failures >= MAX_COORDINATOR_ATTEMPTS
        ? {
            detail: `Coordinator page failed ${failures} consecutive times`,
            resultDetail: "coordinator_retry_exhausted",
          }
        : null;
  if (exhausted) {
    const { failed } = await markRunFailed(db, {
      runId: row.id,
      failureCode: "coordinator_retry_exhausted",
      detail: exhausted.detail,
      dispatchEventId: row.dispatchEventId,
    });
    if (!failed)
      return { status: "skipped", detail: "coordinator_failure_superseded" };
    return {
      status: "terminal",
      runStatus: "failed",
      detail: exhausted.resultDetail,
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
    {
      maxSlots: coordinatorMaxSlots(purpose, memberRequested),
      leaseMs: COORDINATOR_SLOT_LEASE_MS,
    },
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
    // A page frees its slot when it ends, long before its lease expires. A
    // full pool overnight is a capacity wait, so a member's Run releases its
    // admission too (ADR 0030).
    const delaySeconds = await deferRunStep(db, row, parsedPurpose, {
      delaySeconds: SLOT_UNAVAILABLE_RETRY_SECONDS,
      reason: "slot_unavailable",
      deferQuietHours: true,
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
      const delaySeconds = await deferRunStep(db, row, parsedPurpose, {
        delaySeconds: deferredWorkDelaySeconds({
          until: new Date(gate.retryAtMs),
        }),
        reason: gate.cause,
        deferQuietHours: true,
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

    const callService = getPlacedRunServiceCall();
    if (
      purpose === "purchase_repair" &&
      callService &&
      row.coordinatorStartedAt === null
    ) {
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- only the first placed repair step warms the repair executor graph (#5075).
      void import("~/domains/purchase-import/server/operations/run-service-executor")
        .then(({ prepareRepairServices }) => prepareRepairServices())
        .catch(() => {
          // SILENT: the first call loads the same modules if warm-up fails.
        });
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
        await deliverPurchaseDispatch(event, hostEnv, callService);
      }

      memoryCheckpoint("worker.coordinator.start", {}, row.id);
      const agentId = importRunAgentIdentity(row.id, parsedPurpose);
      // A page can run for minutes: hold no Postgres pool across the RPC.
      outcome = await withInvocationDbReleased(() =>
        hostEnv.coordinator(agentId).work(hostedClaim, callService),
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
        db,
        error,
        row,
        parsedPurpose,
      );
      if (providerDelay) return providerDelay;
      return await recordCoordinatorFailure(db, row, parsedPurpose, error);
    }
    if (outcome.state === "busy") {
      const heartbeatAgeMs = Math.max(
        0,
        Date.now() - (row.heartbeatAt ?? row.updatedAt).getTime(),
      );
      if (stepReason === COORDINATOR_LEASE_RECOVERY_REASON) {
        log.info("coordinator busy probe skipped", {
          runId: row.id,
          purpose: parsedPurpose,
          reason: stepReason,
          heartbeatAgeMs,
        });
        return { status: "skipped", detail: "coordinator_already_active" };
      }
      const delaySeconds = Math.ceil(COORDINATOR_SLOT_LEASE_MS / 1000);
      log.info("coordinator busy probe deferred", {
        runId: row.id,
        purpose: parsedPurpose,
        reason: stepReason ?? "unknown",
        heartbeatAgeMs,
        delaySeconds,
      });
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
      return {
        status: "paused",
        detail: `run_status_${latest.status}`,
        stoppedRunning: true,
      };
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
      const delaySeconds = await deferRunStep(db, row, parsedPurpose, {
        delaySeconds: quietEnd ? secondsUntil(quietEnd, 60) : 60,
        reason: "daylight",
      });
      return { status: "waiting", delaySeconds, detail: "daylight" };
    }
    if (outcome.state === "waiting") {
      const delaySeconds = await deferRunStep(db, row, parsedPurpose, {
        delaySeconds: secondsUntil(outcome.at, 5),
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
    const { advanceStepRun } =
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only step Runs need the step driver registry in the queue isolate (#5075).
      await import("~/domains/run/server/service/step-run");
    const outcome = await withDirectRunExecution(db, row.id, generation, () =>
      withHostedRunInputSnapshot(row.id, row.input, () =>
        advanceStepRun(
          db,
          { runId: row.id, attempt: generation },
          undefined,
          row,
        ),
      ),
    );
    if (outcome.kind === "continue") {
      const waitSeconds =
        outcome.waitSeconds && outcome.waitSeconds > 0
          ? outcome.waitSeconds
          : undefined;
      let delaySeconds = waitSeconds;
      if (waitSeconds !== undefined && !outcome.awaitsAnswers)
        delaySeconds = await deferRunStep(db, row, purpose, {
          delaySeconds: waitSeconds,
          reason: "next_step",
        });
      // An Answer may settle, and wake the Run, before its recovery check.
      else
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
        const delaySeconds = await deferRunStep(db, row, purpose, {
          delaySeconds: secondsUntil(outcome.until.getTime(), 5),
          reason: outcome.reason,
          deferQuietHours: true,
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
      db,
      error,
      row,
      purpose,
    );
    if (providerDelay) return providerDelay;
    throw error;
  }
}

function mailDiscoveryAttemptWhere(
  runId: RunId,
  generation: number,
  status: "running" | "completed",
) {
  return and(
    eq(runTable.id, runId),
    eq(runTable.purpose, "mail_discovery"),
    eq(runTable.status, status),
    sql`coalesce((${runTable.progress}->>'attempt')::int, 1) = ${generation}`,
    notDeleted(runTable),
    isNull(runTable.retiredAt),
  );
}

async function finishHostedMailDiscovery(
  db: Database,
  runId: RunId,
  generation: number,
): Promise<boolean> {
  return withTransactionDatabase(db, async (tx) => {
    const [completed] = await getDb(tx)
      .update(runTable)
      .set({
        progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'discoveryStepCursor' - 'discoveryStepSeq') || jsonb_build_object('hostedDiscoveryFinalizedAttempt', ${generation}::int)`,
      })
      .where(
        and(
          mailDiscoveryAttemptWhere(runId, generation, "completed"),
          sql`${runTable.progress}->>'phase' = ${mailboxDiscoveryProgress.shape.phase.enum.completed}`,
        ),
      )
      .returning({
        ledgerPartyId: runTable.ledgerPartyId,
        mailboxId: sql<string | null>`${runTable.input}->>'mailboxId'`,
        endedAt: runTable.endedAt,
      });
    if (!completed) return false;
    const { ledgerPartyId, mailboxId, endedAt } = completed;
    // This completion only proves OAuth worked for pauses predating it.
    if (ledgerPartyId && mailboxId && endedAt) {
      await getDb(tx)
        .update(runTable)
        .set({ retiredAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            notDeleted(runTable),
            eq(runTable.purpose, "mail_discovery"),
            eq(runTable.ledgerPartyId, ledgerPartyId),
            eq(runTable.status, "paused_auth"),
            eq(runTable.failureCode, "gmail_reconnect_required"),
            isNull(runTable.retiredAt),
            ne(runTable.id, runId),
            lte(runTable.updatedAt, endedAt),
            sql`${runTable.input}->>'mailboxId' = ${mailboxId}`,
          ),
        );
    }
    return true;
  });
}

async function executeMailDiscoveryStep(
  db: Database,
  row: RunRow,
  generation: number,
  memberRequested: boolean,
): Promise<ExecuteRunStepJobResult> {
  const fundingReleased = isReleasedMailDiscovery(row);
  const cronGate = getCronGateStub();
  if (row.actorUserId) {
    const gate = await checkCronProviderGate(
      cronGate,
      `gmail:${row.actorUserId}`,
      { respectQuietHours: !memberRequested },
    );
    if (!gate.admitted) {
      const delaySeconds = await deferRunStep(db, row, "mail_discovery", {
        delaySeconds: deferredWorkDelaySeconds({
          until: new Date(gate.retryAtMs),
        }),
        reason: fundingReleased ? "funding_ready" : gate.cause,
        deferQuietHours: true,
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
    const runPage = async (): Promise<ExecuteRunStepJobResult> => {
      const parked = await parkHistoricalMailDiscovery(db, row.id, params);
      if (parked === true) {
        return { status: "paused", detail: "historical_mail_import_off" };
      }

      if (
        fundingReleased ||
        (row.status === "paused" &&
          row.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT)
      ) {
        const admissionReason = fundingReleased
          ? "funding_ready"
          : "mail_admission";
        const wait = await resumeClaimedWorkflowRun(
          db,
          params,
          admissionReason,
        );
        if (wait instanceof Date) {
          const delaySeconds = await deferRunStep(db, row, "mail_discovery", {
            delaySeconds: secondsUntil(wait.getTime(), 15),
            reason: "mail_admission",
            deferQuietHours: true,
          });
          return {
            status: "waiting",
            delaySeconds,
            detail: "mail_admission",
          };
        }
        if (fundingReleased && wait !== "funding_resumed")
          return { status: "skipped", detail: "funding_release_changed" };
      }

      const conflict = await recheckRunningMailDiscoveryAdmission(db, params);
      if (conflict instanceof Date) {
        const delaySeconds = await deferRunStep(db, row, "mail_discovery", {
          delaySeconds: secondsUntil(conflict.getTime(), 15),
          reason: "mail_admission_conflict",
          deferQuietHours: true,
        });
        return {
          status: "waiting",
          delaySeconds,
          detail: "mail_admission_conflict",
        };
      }

      const observed = mailDiscoveryCheckpointSnapshot(row.progress);

      const { advanceHostedMailDiscoveryPage } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only discovery needs mailbox paging in the queue isolate (#5075).
        await import("~/server/workflows/runs/hosted-mail-discovery");
      const page = await advanceHostedMailDiscoveryPage(
        db,
        params,
        observed.cursor,
      );
      if (page.done) {
        const completed = await finishHostedMailDiscovery(
          db,
          row.id,
          generation,
        );
        return completed
          ? { status: "terminal", runStatus: "completed" }
          : { status: "skipped", detail: "interrupted" };
      }

      const checkpoint = await saveMonotonicMailDiscoveryCursor(db, {
        runId: row.id,
        generation,
        observedCursor: observed.cursor,
        observedPagesDone: observed.pagesDone,
        observedStepSeq: observed.stepSeq,
        nextCursor: page.cursor ?? null,
      });
      if (!checkpoint.saved)
        return { status: "skipped", detail: checkpoint.reason };
      await requeueRunStep(row.id, "mail_discovery", { reason: "next_page" });
      return { status: "continued", detail: "next_page" };
    };

    return await withDirectRunExecution(db, row.id, generation, () =>
      runPage().catch(async (error: unknown) => {
        const backpressure = mailDiscoveryBackpressure(error);
        if (!(backpressure instanceof MailDiscoveryBackpressureError))
          throw error;
        const yielded = await releaseRoutineMailDiscovery(
          db,
          params,
          backpressure,
        );
        if (yielded === "failed") {
          return {
            status: "terminal",
            runStatus: "failed",
            detail: backpressure.message,
          };
        }
        if (!yielded) {
          const owner = await readRun(db, row.id);
          if (
            owner?.status === "completed" &&
            attemptFromProgress(owner.progress) === generation
          )
            throw error;
          await assertWorkflowCurrent();
        }
        const delaySeconds = await deferRunStep(db, row, "mail_discovery", {
          delaySeconds: deferredWorkDelaySeconds({
            until: yielded ?? backpressure.until,
          }),
          reason: "backpressure",
          deferQuietHours: true,
        });
        return {
          status: "waiting",
          delaySeconds,
          detail: backpressure.message,
        };
      }),
    );
  } catch (error) {
    if (isWorkflowInterrupted(error)) {
      return { status: "skipped", detail: "interrupted" };
    }
    const providerDelay = await handleProviderDelayError(
      db,
      error,
      row,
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
      const delaySeconds = await deferRunStep(db, row, "mail_reclassify", {
        delaySeconds: deferredWorkDelaySeconds({
          until: new Date(gate.retryAtMs),
        }),
        reason: gate.cause,
        deferQuietHours: true,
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
      db,
      error,
      row,
      "mail_reclassify",
    );
    if (providerDelay) return providerDelay;
    throw error;
  }
}

function shopRunCasWhere(
  runId: RunId,
  generation: number,
  expectedStepSeq: number,
) {
  return and(
    eq(runTable.id, runId),
    eq(runTable.status, "running"),
    isNull(runTable.deletedAt),
    isNull(runTable.retiredAt),
    sql`coalesce((${runTable.progress}->>'attempt')::int, 1) = ${generation}`,
    sql`coalesce((${runTable.progress}->>'shopStepSeq')::int, 0) = ${expectedStepSeq}`,
  );
}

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
  expectedStepSeq: number,
  readyAt: number,
  backstopAt: number | null,
): Promise<ExecuteRunStepJobResult> {
  const now = Date.now();
  if (backstopAt !== null && backstopAt > now + 1_000)
    return { status: "skipped", detail: "awaiting_shop_prefetch" };
  const nextBackstop = Math.max(readyAt, now) + SHOP_PREFETCH_BACKSTOP_MS;
  const [updated] = await getDb(db)
    .update(runTable)
    .set({
      progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('attempt', ${generation}::int, 'shopBackstopAt', ${new Date(nextBackstop).toISOString()}::text, 'waitingUntil', ${new Date(readyAt).toISOString()}::text)`,
      heartbeatAt: new Date(),
    })
    .where(
      and(
        shopRunCasWhere(row.id, generation, expectedStepSeq),
        sql`(${runTable.progress}->>'shopBackstopAt' IS NULL OR (${runTable.progress}->>'shopBackstopAt')::timestamptz <= ${new Date(now + 1_000).toISOString()}::timestamptz)`,
      ),
    )
    .returning({ id: runTable.id });
  if (!updated) {
    return { status: "skipped", detail: "awaiting_shop_prefetch" };
  }
  const delaySeconds = secondsUntil(nextBackstop, 5);
  await requeueRunStep(row.id, "shop_sync", {
    delaySeconds,
    reason: "shop_prefetch_backstop",
  });
  return { status: "waiting", delaySeconds, detail: "awaiting_shop_prefetch" };
}

function buildShopCursorProgressSql(
  generation: number,
  nextStepSeq: number,
  cursor: ShopSyncCursor,
  summary: ShopBackfillSummary | undefined,
  wait?: {
    waitingUntil: string | null;
    backstopAt?: string | null;
  },
) {
  const waitingUntil = wait?.waitingUntil ?? null;
  const backstopAt = wait?.backstopAt ?? null;
  const basePatch = {
    attempt: generation,
    shopStepSeq: nextStepSeq,
    shopCursor: cursor,
    ...(summary ? { shopSummary: summary } : {}),
    ...(waitingUntil ? { waitingUntil } : {}),
    ...(backstopAt ? { shopBackstopAt: backstopAt } : {}),
  };
  return sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'waitingUntil' - 'shopBackstopAt') || ${JSON.stringify(basePatch)}::jsonb`;
}

async function saveShopCursorCas(
  db: Database,
  runId: RunId,
  generation: number,
  expectedStepSeq: number,
  nextStepSeq: number,
  cursor: ShopSyncCursor,
  summary: ShopBackfillSummary | undefined,
  wait?: {
    failureCode: string | null;
    waitingUntil: string | null;
    backstopAt?: string | null;
  },
): Promise<boolean> {
  const [updated] = await getDb(db)
    .update(runTable)
    .set({
      progress: buildShopCursorProgressSql(
        generation,
        nextStepSeq,
        cursor,
        summary,
        wait,
      ),
      failureCode: wait?.failureCode ?? null,
      dispatchError: null,
      heartbeatAt: new Date(),
    })
    .where(shopRunCasWhere(runId, generation, expectedStepSeq))
    .returning({ id: runTable.id });
  return Boolean(updated);
}

/**
 * Post-transaction pacing metadata save: updates ONLY `waitingUntil`,
 * `shopBackstopAt`, `failureCode`, and `heartbeatAt` fenced on the exact
 * `(generation, expectedStepSeq)` committed by this step. Never overwrites
 * `shopCursor` or `shopSummary`, so a stale duplicate wake can never rewind a
 * newer checkpoint.
 */
async function saveShopWaitMetaCas(
  db: Database,
  runId: RunId,
  generation: number,
  expectedStepSeq: number,
  wait: {
    failureCode: string | null;
    waitingUntil: string;
    backstopAt: string;
  },
): Promise<boolean> {
  const [updated] = await getDb(db)
    .update(runTable)
    .set({
      progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('waitingUntil', ${wait.waitingUntil}::text, 'shopBackstopAt', ${wait.backstopAt}::text)`,
      failureCode: wait.failureCode,
      heartbeatAt: new Date(),
    })
    .where(shopRunCasWhere(runId, generation, expectedStepSeq))
    .returning({ id: runTable.id });
  return Boolean(updated);
}

async function pauseShopSyncRunCas(
  db: Database,
  runId: RunId,
  generation: number,
  expectedStepSeq: number,
  options: {
    status: "paused" | "paused_auth";
    failureCode: string;
    dispatchError: string;
    cursor: ShopSyncCursor;
    summary: ShopBackfillSummary;
  },
): Promise<boolean> {
  const nextStepSeq = expectedStepSeq + 1;
  const [paused] = await getDb(db)
    .update(runTable)
    .set({
      status: options.status,
      failureCode: options.failureCode,
      dispatchError: scrubText(options.dispatchError),
      heartbeatAt: new Date(),
      progress: buildShopCursorProgressSql(
        generation,
        nextStepSeq,
        options.cursor,
        options.summary,
      ),
    })
    .where(shopRunCasWhere(runId, generation, expectedStepSeq))
    .returning({
      id: runTable.id,
      purpose: runTable.purpose,
      trigger: runTable.trigger,
    });
  if (!paused) return false;
  await recordChange(db, {
    kind: "source",
    categories: ["run"],
    ringFromBackground: isMemberStartedRun(paused),
  });
  return true;
}

type ShopStepContext = {
  db: Database;
  row: RunRow;
  generation: number;
  expectedStepSeq: number;
  nextStepSeq: number;
  parsedInput: ShopSyncInput;
  fullHistory: boolean;
  account: NonNullable<ReturnType<typeof externalAccountStub>>;
  page: ShopSyncCursor;
  priorSummary: ShopBackfillSummary;
  priorCounts: ShopWindowCounts;
};

async function cancelPendingShopFetch(ctx: ShopStepContext) {
  await ctx.account.cancelPendingFetch(ctx.row.id, ctx.generation).catch(() => {
    // SILENT: Best-effort ShopAccountDO pending fetch cleanup.
  });
}

async function scheduleShopPendingFetchWithBackstop(
  ctx: ShopStepContext,
  request: ShopOrderSearch,
  readyAt: number,
  backstopAt: number,
  reason: string,
): Promise<number> {
  await retryDoCall(
    () =>
      ctx.account.schedulePendingFetch({
        runId: ctx.row.id,
        generation: ctx.generation,
        mode: ctx.parsedInput.mode,
        request,
        readyAt,
      }),
    { maxAttempts: 2 },
  );
  const delaySeconds = secondsUntil(backstopAt, 5);
  await requeueRunStep(ctx.row.id, "shop_sync", {
    delaySeconds,
    reason,
  });
  return delaySeconds;
}

async function retryOrPauseShopFailure(
  ctx: ShopStepContext,
  options: {
    failureCode: string;
    detail: string;
    reason: string;
    cursorExpired?: boolean;
  },
): Promise<ExecuteRunStepJobResult> {
  const nextFailures = (ctx.page.consecutiveFailures ?? 0) + 1;
  if (nextFailures <= MAX_SHOP_SYNC_RETRIES) {
    const delaySeconds = shopRetryDelaySeconds(nextFailures);
    const rawReadyAt = Date.now() + delaySeconds * 1_000;
    const quietEnd = routineStepStorage.getStore()
      ? quietHoursEndAt(rawReadyAt)
      : null;
    const readyAt = quietEnd ? Math.max(rawReadyAt, quietEnd) : rawReadyAt;
    const effectiveDelay = secondsUntil(readyAt, delaySeconds);
    const saved = await saveShopCursorCas(
      ctx.db,
      ctx.row.id,
      ctx.generation,
      ctx.expectedStepSeq,
      ctx.nextStepSeq,
      { ...ctx.page, consecutiveFailures: nextFailures },
      ctx.priorSummary,
      {
        failureCode: null,
        waitingUntil: new Date(readyAt).toISOString(),
      },
    );
    if (!saved) return { status: "skipped", detail: "checkpoint_advanced" };
    await requeueRunStep(ctx.row.id, "shop_sync", {
      delaySeconds: effectiveDelay,
      reason: options.reason,
    });
    return {
      status: "waiting",
      delaySeconds: effectiveDelay,
      detail: options.detail,
    };
  }
  const pausedCursor: ShopSyncCursor =
    ctx.page.scope === "all" && options.cursorExpired
      ? { ...ctx.page, consecutiveFailures: nextFailures, cursorExpired: true }
      : { ...ctx.page, consecutiveFailures: nextFailures };
  const paused = await pauseShopSyncRunCas(
    ctx.db,
    ctx.row.id,
    ctx.generation,
    ctx.expectedStepSeq,
    {
      status: "paused",
      failureCode: options.failureCode,
      dispatchError: options.detail,
      cursor: pausedCursor,
      summary: ctx.priorSummary,
    },
  );
  if (!paused) return { status: "skipped", detail: "checkpoint_advanced" };
  await cancelPendingShopFetch(ctx);
  return { status: "paused", detail: options.failureCode };
}

async function resetExpiredFullHistoryCursor(
  ctx: ShopStepContext,
  allPage: ShopSyncAllCursor,
  detail: string,
): Promise<ExecuteRunStepJobResult> {
  const fresh = resetFullHistoryTraversal(ctx.priorCounts, ctx.priorSummary);
  const resetCursor: ShopSyncAllCursor = {
    scope: "all",
    cursor: undefined,
    counts: fresh.counts,
    oldestPlacedAt: null,
    lastPageAt: null,
    consecutiveFailures: 0,
    cursorResets: (allPage.cursorResets ?? 0) + 1,
    lastCursorResetPages: Math.max(
      ctx.priorCounts.pagesFetched,
      allPage.lastCursorResetPages ?? 0,
    ),
  };
  const rawReadyAt = Date.now() + SHOP_BACKFILL_PACE_MS;
  const quietEnd = quietHoursEndAt(rawReadyAt);
  const readyAt = quietEnd ? Math.max(rawReadyAt, quietEnd) : rawReadyAt;
  const backstopAt = readyAt + SHOP_PREFETCH_BACKSTOP_MS;
  const saved = await saveShopCursorCas(
    ctx.db,
    ctx.row.id,
    ctx.generation,
    ctx.expectedStepSeq,
    ctx.nextStepSeq,
    resetCursor,
    fresh.summary,
    {
      failureCode: null,
      waitingUntil: new Date(readyAt).toISOString(),
      backstopAt: new Date(backstopAt).toISOString(),
    },
  );
  if (!saved) return { status: "skipped", detail: "checkpoint_advanced" };
  // Never schedule an unguarded DO prefetch on full-history cursor reset;
  // requeue through the step executor so daily allowance and refusal gates run.
  const delaySeconds = await requeueRunStep(ctx.row.id, "shop_sync", {
    delaySeconds: Math.min(secondsUntil(readyAt, 5), MAX_QUEUE_DELAY_SECONDS),
    reason: "shop_cursor_reset",
  });
  log.warn("shop_sync_cursor_reset", {
    runId: ctx.row.id,
    pagesFetched: ctx.priorCounts.pagesFetched,
    cursorResets: resetCursor.cursorResets,
    detail,
  });
  return { status: "waiting", delaySeconds, detail: "shop_cursor_reset" };
}

async function handleShopUpstreamRejected(
  ctx: ShopStepContext,
  detail: string | undefined,
): Promise<ExecuteRunStepJobResult> {
  if (ctx.page.scope === "all") {
    const message =
      detail ?? "Shop rejected the full-history backfill request.";
    if (ctx.page.cursor && isShopExpiredCursorDetail(detail)) {
      if ((ctx.page.cursorResets ?? 0) < MAX_FULL_HISTORY_CURSOR_RESETS) {
        return resetExpiredFullHistoryCursor(ctx, ctx.page, message);
      }
      const paused = await pauseShopSyncRunCas(
        ctx.db,
        ctx.row.id,
        ctx.generation,
        ctx.expectedStepSeq,
        {
          status: "paused",
          failureCode: "shop_cursor_expired",
          dispatchError: `Shop pagination cursor expired after ${ctx.priorCounts.pagesFetched} pages. Resume to restart full-history backfill from the newest orders.`,
          cursor: { ...ctx.page, cursorExpired: true },
          summary: ctx.priorSummary,
        },
      );
      if (!paused) return { status: "skipped", detail: "checkpoint_advanced" };
      await cancelPendingShopFetch(ctx);
      return { status: "paused", detail: "shop_cursor_expired" };
    }
    // Generic upstream rejections keep the exact cursor, retry boundedly,
    // and visibly pause without inventing date bounds or skipping pages.
    return retryOrPauseShopFailure(ctx, {
      failureCode: "shop_upstream_rejected",
      detail: message,
      reason: "shop_rejected_retry",
    });
  }

  const bounded = shopWindowBounded(ctx.parsedInput.mode, ctx.page);
  if (!bounded) {
    if (ctx.parsedInput.mode === "tracking" && ctx.page.rejectedOnce) {
      const completed = await completeShopSyncRun(
        ctx.db,
        ctx.row.id,
        ctx.generation,
        ctx.expectedStepSeq,
        ctx.nextStepSeq,
        {
          skippedDays: [],
          provenCoveredThrough: null,
          shopSummary: ctx.priorSummary,
          fullHistory: false,
        },
      );
      return completed
        ? { status: "terminal", runStatus: "completed" }
        : { status: "skipped", detail: "checkpoint_advanced" };
    }
    if (!ctx.page.rejectedOnce) {
      const saved = await saveShopCursorCas(
        ctx.db,
        ctx.row.id,
        ctx.generation,
        ctx.expectedStepSeq,
        ctx.nextStepSeq,
        { ...ctx.page, rejectedOnce: true },
        ctx.priorSummary,
      );
      if (!saved) return { status: "skipped", detail: "checkpoint_advanced" };
      const delaySeconds = Math.ceil(
        SHOP_REJECTED_INCREMENTAL_RETRY_MS / 1_000,
      );
      await requeueRunStep(ctx.row.id, "shop_sync", {
        delaySeconds,
        reason: "shop_rejected_retry",
      });
      return { status: "waiting", delaySeconds, detail };
    }
    const saved = await saveShopCursorCas(
      ctx.db,
      ctx.row.id,
      ctx.generation,
      ctx.expectedStepSeq,
      ctx.nextStepSeq,
      { from: ctx.parsedInput.from!, to: ctx.parsedInput.to!, recent: true },
      ctx.priorSummary,
    );
    if (!saved) return { status: "skipped", detail: "checkpoint_advanced" };
    await requeueRunStep(ctx.row.id, "shop_sync", {
      reason: "shop_fallback_recent",
    });
    return { status: "continued", detail: "fallback_recent" };
  }

  if (ctx.page.from < ctx.page.to) {
    const mid = midpointPlainDate(ctx.page.from, ctx.page.to);
    const saved = await saveShopCursorCas(
      ctx.db,
      ctx.row.id,
      ctx.generation,
      ctx.expectedStepSeq,
      ctx.nextStepSeq,
      {
        ...ctx.page,
        to: mid,
        cursor: undefined,
        counts: shopWindowCountsSchema.parse({}),
        windowOrderIds: [],
      },
      ctx.priorSummary,
    );
    if (!saved) return { status: "skipped", detail: "checkpoint_advanced" };
    await requeueRunStep(ctx.row.id, "shop_sync", {
      reason: "shop_window_bisect",
    });
    return { status: "continued", detail: "window_bisect" };
  }

  const skippedDays = [
    ...(ctx.page.skippedDays ?? []),
    { day: ctx.page.from, detail: detail ? scrubText(detail) : null },
  ];
  const nextFrom = shiftPlainDate(ctx.page.to, 1);
  if (nextFrom > ctx.parsedInput.to!) {
    const completed = await completeShopSyncRun(
      ctx.db,
      ctx.row.id,
      ctx.generation,
      ctx.expectedStepSeq,
      ctx.nextStepSeq,
      {
        skippedDays,
        provenCoveredThrough: ctx.page.lastCoveredTo ?? null,
        shopSummary: ctx.priorSummary,
        fullHistory: false,
      },
    );
    return completed
      ? { status: "terminal", runStatus: "completed" }
      : { status: "skipped", detail: "checkpoint_advanced" };
  }
  const saved = await saveShopCursorCas(
    ctx.db,
    ctx.row.id,
    ctx.generation,
    ctx.expectedStepSeq,
    ctx.nextStepSeq,
    {
      from: nextFrom,
      to: windowEndDate(ctx.parsedInput.mode, nextFrom, ctx.parsedInput.to!),
      recent: ctx.page.recent,
      skippedDays,
      lastCoveredTo: ctx.page.lastCoveredTo,
    },
    ctx.priorSummary,
  );
  if (!saved) return { status: "skipped", detail: "checkpoint_advanced" };
  await requeueRunStep(ctx.row.id, "shop_sync", { reason: "shop_day_skipped" });
  return { status: "continued", detail: "day_skipped" };
}

async function handleShopRateLimited(
  ctx: ShopStepContext,
  request: ShopOrderSearch,
  response: Extract<ShopRead<ShopOrders>, { code: "shop_rate_limited" }>,
): Promise<ExecuteRunStepJobResult> {
  const pacing =
    response.source === "local_gate" && response.detail === SHOP_PACING_DETAIL;
  const yieldExtra =
    ctx.parsedInput.mode === "backfill" ? SHOP_BACKFILL_RATE_LIMIT_YIELD_MS : 0;
  const rawReadyAt = Date.now() + response.retryAfterMs + yieldExtra;
  const quietEnd = quietHoursEndAt(rawReadyAt);
  const readyAt = quietEnd ? Math.max(rawReadyAt, quietEnd) : rawReadyAt;
  const added429 = response.source === "local_gate" ? 0 : 1;
  const addedDeferral = response.source === "local_gate" && !pacing ? 1 : 0;
  const updatedCounts = {
    ...ctx.priorCounts,
    upstream429Count: ctx.priorCounts.upstream429Count + added429,
    localDeferralCount: ctx.priorCounts.localDeferralCount + addedDeferral,
  };
  const updatedSummary: ShopBackfillSummary = {
    ...ctx.priorSummary,
    upstream429Count: ctx.priorSummary.upstream429Count + added429,
    localDeferralCount: ctx.priorSummary.localDeferralCount + addedDeferral,
  };
  const backstopAt = readyAt + SHOP_PREFETCH_BACKSTOP_MS;
  const saved = await saveShopCursorCas(
    ctx.db,
    ctx.row.id,
    ctx.generation,
    ctx.expectedStepSeq,
    ctx.nextStepSeq,
    { ...ctx.page, counts: updatedCounts },
    updatedSummary,
    {
      failureCode: pacing ? null : "rate_limited",
      waitingUntil: new Date(readyAt).toISOString(),
      backstopAt: new Date(backstopAt).toISOString(),
    },
  );
  if (!saved) return { status: "skipped", detail: "checkpoint_advanced" };
  if (ctx.parsedInput.mode === "backfill") {
    const delaySeconds = await requeueRunStep(ctx.row.id, "shop_sync", {
      delaySeconds: Math.min(secondsUntil(readyAt, 5), MAX_QUEUE_DELAY_SECONDS),
      reason: "shop_rate_limited_backfill",
    });
    return {
      status: "waiting",
      delaySeconds,
      detail: response.detail ?? "shop_rate_limited",
    };
  }
  const delaySeconds = await scheduleShopPendingFetchWithBackstop(
    ctx,
    request,
    readyAt,
    backstopAt,
    "shop_rate_limited_backstop",
  );
  return {
    status: "waiting",
    delaySeconds,
    detail: response.detail ?? "shop_rate_limited",
  };
}

async function pauseShopSyncForAuth(
  ctx: ShopStepContext,
  dispatchError: string,
): Promise<{ kind: "result"; result: ExecuteRunStepJobResult }> {
  const paused = await pauseShopSyncRunCas(
    ctx.db,
    ctx.row.id,
    ctx.generation,
    ctx.expectedStepSeq,
    {
      status: "paused_auth",
      failureCode: "shop_auth_required",
      dispatchError,
      cursor: ctx.page,
      summary: ctx.priorSummary,
    },
  );
  if (!paused) {
    return {
      kind: "result",
      result: { status: "skipped", detail: "checkpoint_advanced" },
    };
  }
  await cancelPendingShopFetch(ctx);
  return {
    kind: "result",
    result: { status: "paused", detail: "shop_auth_required" },
  };
}

async function fetchShopPage(
  ctx: ShopStepContext,
  request: ShopOrderSearch,
  backstopAtIso: string | undefined,
  waitingUntilIso: string | undefined,
): Promise<
  | { kind: "response"; response: ShopRead<ShopOrders>; fetchedAt: Date }
  | { kind: "result"; result: ExecuteRunStepJobResult }
> {
  const prefetch: ShopPrefetchState = await retryDoCall(
    async (): Promise<ShopPrefetchState> =>
      ctx.account.consumePrefetchedOrders(ctx.row.id, request, ctx.generation),
    { maxAttempts: 2 },
  ).catch((): ShopPrefetchState => ({ state: "none" }));
  if (prefetch.state === "pending") {
    if (
      ctx.parsedInput.mode !== "backfill" &&
      prefetch.readyAt > Date.now() - SHOP_PREFETCH_STALL_MS
    ) {
      return {
        kind: "result",
        result: await awaitShopPrefetch(
          ctx.db,
          ctx.row,
          ctx.generation,
          ctx.expectedStepSeq,
          prefetch.readyAt,
          backstopAtIso ? Date.parse(backstopAtIso) : null,
        ),
      };
    }
    await cancelPendingShopFetch(ctx);
  }
  if (
    prefetch.state === "none" &&
    (ctx.page.consecutiveFailures ?? 0) > 0 &&
    waitingUntilIso
  ) {
    const waitingUntilMs = Date.parse(waitingUntilIso);
    if (
      Number.isFinite(waitingUntilMs) &&
      waitingUntilMs > Date.now() + 1_000
    ) {
      return {
        kind: "result",
        result: { status: "skipped", detail: "awaiting_shop_retry" },
      };
    }
  }
  const ready = prefetch.state === "ready" ? prefetch : null;
  if (ready === null && ctx.parsedInput.mode === "backfill") {
    const accountStatus = await ctx.account.status().catch(() => null);
    if (accountStatus?.connected === false) {
      return pauseShopSyncForAuth(
        ctx,
        accountStatus.issue ?? "Shop authorization expired. Connect again.",
      );
    }
    const { claimShopHistoryPageAttempt } =
      // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only Shop backfill checks daily history allowance (#5075).
      await import("~/domains/shop/server/repo/history-allowance");
    const claim = await claimShopHistoryPageAttempt(
      ctx.db,
      ctx.row.ledgerPartyId!,
      {
        attemptKey: `${ctx.row.id}:${ctx.generation}:${ctx.expectedStepSeq}:${ctx.page.consecutiveFailures ?? 0}`,
      },
    );
    if (!claim.allowed) {
      if (claim.reason === "attempt_in_flight") {
        return {
          kind: "result",
          result: { status: "skipped", detail: "attempt_in_flight" },
        };
      }
      const retryAtMs = claim.retryAt.getTime();
      const existingWaitMs = waitingUntilIso
        ? Date.parse(waitingUntilIso)
        : Number.NaN;
      if (
        Number.isFinite(existingWaitMs) &&
        existingWaitMs > Date.now() + 1_000 &&
        Math.abs(existingWaitMs - retryAtMs) < 60_000
      ) {
        return {
          kind: "result",
          result: { status: "skipped", detail: claim.reason },
        };
      }
      const saved = await saveShopWaitMetaCas(
        ctx.db,
        ctx.row.id,
        ctx.generation,
        ctx.expectedStepSeq,
        {
          failureCode: null,
          waitingUntil: claim.retryAt.toISOString(),
          backstopAt: new Date(
            retryAtMs + SHOP_PREFETCH_BACKSTOP_MS,
          ).toISOString(),
        },
      );
      if (!saved) {
        return {
          kind: "result",
          result: { status: "skipped", detail: "checkpoint_advanced" },
        };
      }
      const delaySeconds = await requeueRunStep(ctx.row.id, "shop_sync", {
        delaySeconds: Math.min(
          secondsUntil(retryAtMs, 5),
          MAX_QUEUE_DELAY_SECONDS,
        ),
        reason: `shop_history_${claim.reason}`,
      });
      return {
        kind: "result",
        result: { status: "waiting", delaySeconds, detail: claim.reason },
      };
    }
  }
  let fetchedAt = new Date(ready?.fetchedAt ?? Date.now());
  try {
    const response =
      ready?.response ??
      (await retryDoCall(
        async (): Promise<ShopRead<ShopOrders>> => {
          fetchedAt = new Date();
          return ctx.account.searchOrders(request, {
            paced: ctx.parsedInput.mode === "backfill",
          });
        },
        { maxAttempts: 2 },
      ));
    return { kind: "response", response, fetchedAt };
  } catch (error) {
    const accountStatus = await ctx.account.status().catch(() => null);
    if (accountStatus?.connected === false || isShopAuthError(error)) {
      return pauseShopSyncForAuth(
        ctx,
        accountStatus?.issue ?? getErrorMessage(error),
      );
    }
    return {
      kind: "result",
      result: await retryOrPauseShopFailure(ctx, {
        failureCode: "shop_sync_error",
        detail: getErrorMessage(error),
        reason: "shop_fetch_retry",
      }),
    };
  }
}

class ShopPageSuperseded extends Error {
  override name = "ShopPageSuperseded";
}

/**
 * Commit each order of a page on its own, so a member's edit waits for one
 * order, then the receipt and checkpoint together. The checkpoint is the only
 * record that a page is done: a crash or a duplicate wake before it repeats
 * the page, which each order's intake absorbs, and every commit first proves
 * that this step still owns the Run.
 */
async function commitShopSyncPage(
  ctx: ShopStepContext,
  input: {
    fetchedAt: Date;
    mappedRecords: readonly MappedShopOrder[];
    parseFallbacks: readonly { mapped: MappedShopOrder; reason: string }[];
    unretainableFailures: readonly ShopBackfillUnresolvedSample[];
    counts: ShopWindowCounts;
    pageDelta: {
      nativeOrders: number;
      emailOrders: number;
      standaloneShipments: number;
    };
    windowOrderIds: string[];
    oldestPlacedAt: string | null;
    pageNowIso: string;
    nextCursor: ShopSyncCursor;
    writeReceipt: boolean;
    completeRun: boolean;
    provenCoveredThrough: string | null;
  },
): Promise<{
  committed: boolean;
  thumbnailTasks: Array<{
    purchaseId: PurchaseId;
    lines: readonly ExtractedPurchaseLine[];
  }>;
}> {
  const {
    attemptShopOrder,
    countLinkedShopPurchases,
    reintakeUnlinkedShopifyOrders,
    retainUnresolvedShopOrder,
    unlessStoredNewer,
  } =
    // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only Shop needs its intake writers in the queue isolate (#5075).
    await import("~/domains/shop/server/operations/order-intake");
  const actor = buildActorContext(
    userId.parse(ctx.row.actorUserId),
    ctx.row.channel,
    { runId: ctx.row.id },
  );
  const ledgerPartyId = ctx.row.ledgerPartyId!;
  const thumbnailTasks: Array<{
    purchaseId: PurchaseId;
    lines: readonly ExtractedPurchaseLine[];
  }> = [];
  const unresolvedAdditions: ShopBackfillUnresolvedSample[] = [
    ...input.unretainableFailures,
  ];
  const noteUnresolved = (
    mapped: MappedShopOrder,
    shopOrderCode: string,
    reason: string,
  ) => {
    unresolvedAdditions.push({
      shopOrder: shopOrderCode,
      sellerName: mapped.row.sellerName,
      reason: reason.slice(0, 240),
    });
    log.warn("shop_sync_order_retained_unresolved", {
      runId: ctx.row.id,
      shopOrderId: mapped.row.shopOrderId,
      shopOrder: shopOrderCode,
      error: reason,
    });
  };

  const inOwnedStep = <T>(write: (tx: Database) => Promise<T>) =>
    withTransactionDatabase(ctx.db, async (tx) => {
      const [locked] = await getDb(tx)
        .select({
          status: runTable.status,
          deletedAt: runTable.deletedAt,
          retiredAt: runTable.retiredAt,
          progress: runTable.progress,
        })
        .from(runTable)
        .where(eq(runTable.id, ctx.row.id))
        .for("update");
      if (
        !locked ||
        locked.deletedAt ||
        locked.retiredAt ||
        locked.status !== "running" ||
        attemptFromProgress(locked.progress) !== ctx.generation ||
        shopStepSeqOf(locked.progress) !== ctx.expectedStepSeq
      )
        throw new ShopPageSuperseded();
      return write(tx);
    });

  const commitOrder = <T>(
    mapped: MappedShopOrder,
    write: (tx: Database) => Promise<T>,
  ) =>
    inOwnedStep((tx) =>
      unlessStoredNewer(tx, ledgerPartyId, mapped, input.fetchedAt, write),
    );

  const commitPage = async () => {
    for (const mapped of input.mappedRecords) {
      const attempt = await commitOrder(mapped, (tx) =>
        attemptShopOrder(
          tx,
          actor,
          ledgerPartyId,
          ctx.row.id,
          mapped,
          input.fetchedAt,
        ),
      );
      if (attempt?.refusal)
        noteUnresolved(mapped, attempt.shopOrder, attempt.refusal);
      if (attempt?.thumbnails) thumbnailTasks.push(attempt.thumbnails);
    }
    for (const { mapped, reason } of input.parseFallbacks) {
      const retained = await commitOrder(mapped, (tx) =>
        retainUnresolvedShopOrder(
          tx,
          actor,
          ledgerPartyId,
          ctx.row.id,
          mapped,
          input.fetchedAt,
        ),
      );
      if (retained) noteUnresolved(mapped, retained.shortcode, reason);
    }
    if (input.completeRun && ctx.parsedInput.mode !== "tracking")
      await reintakeUnlinkedShopifyOrders(
        ctx.db,
        actor,
        ledgerPartyId,
        ctx.row.id,
        new Set(
          [
            ...input.mappedRecords,
            ...input.parseFallbacks.map(({ mapped }) => mapped),
          ].map(({ row }) => row.shopOrderId),
        ),
        inOwnedStep,
        thumbnailTasks,
      );

    return inOwnedStep(async (tx) => {
      const nextSummary = buildNextShopSummary({
        priorSummary: ctx.priorSummary,
        fullHistory: ctx.fullHistory,
        pageCounts: input.counts,
        pageDelta: input.pageDelta,
        oldestPlacedAt: input.oldestPlacedAt,
        lastPageAt: input.pageNowIso,
        unresolvedAdditions,
      });

      if (input.writeReceipt && ctx.page.scope !== "all") {
        const linkedPurchases = await countLinkedShopPurchases(
          tx,
          ledgerPartyId,
          input.windowOrderIds,
        );
        await getDb(tx)
          .insert(shopSyncWindowReceipt)
          .values({
            ...input.counts,
            linkedPurchases,
            runId: ctx.row.id,
            ledgerPartyId,
            mode: ctx.parsedInput.mode,
            windowFrom: householdDateTime(ctx.page.from),
            windowTo: householdDateTime(shiftPlainDate(ctx.page.to, 1)),
          })
          .onConflictDoNothing();
      }

      if (input.completeRun) {
        return completeShopSyncRun(
          tx,
          ctx.row.id,
          ctx.generation,
          ctx.expectedStepSeq,
          ctx.nextStepSeq,
          {
            skippedDays:
              input.nextCursor.scope === "all"
                ? []
                : (input.nextCursor.skippedDays ?? []),
            provenCoveredThrough: ctx.fullHistory
              ? null
              : input.provenCoveredThrough,
            shopSummary: nextSummary,
            fullHistory: ctx.fullHistory,
          },
        );
      }
      return saveShopCursorCas(
        tx,
        ctx.row.id,
        ctx.generation,
        ctx.expectedStepSeq,
        ctx.nextStepSeq,
        input.nextCursor,
        nextSummary,
      );
    });
  };

  const committed = await withDirectRunExecution(
    ctx.db,
    ctx.row.id,
    ctx.generation,
    commitPage,
  ).catch((error: unknown) => {
    if (error instanceof ShopPageSuperseded) return false;
    throw error;
  });
  return { committed, thumbnailTasks };
}

async function scheduleShopBackfillPace(
  ctx: ShopStepContext,
  _nextCursor: ShopSyncCursor,
): Promise<ExecuteRunStepJobResult> {
  const rawReadyAt = Date.now() + SHOP_BACKFILL_PACE_MS;
  const quietEnd = quietHoursEndAt(rawReadyAt);
  const readyAt = quietEnd ? Math.max(rawReadyAt, quietEnd) : rawReadyAt;
  const backstopAt = readyAt + SHOP_PREFETCH_BACKSTOP_MS;
  const waitSaved = await saveShopWaitMetaCas(
    ctx.db,
    ctx.row.id,
    ctx.generation,
    ctx.nextStepSeq,
    {
      failureCode: null,
      waitingUntil: new Date(readyAt).toISOString(),
      backstopAt: new Date(backstopAt).toISOString(),
    },
  );
  if (!waitSaved) {
    return { status: "skipped", detail: "checkpoint_advanced" };
  }
  // Requeue through the step executor rather than scheduling an unguarded DO
  // prefetch so the daily Shop history allowance and household refusal cutoff
  // gate every older-page attempt.
  const delaySeconds = await requeueRunStep(ctx.row.id, "shop_sync", {
    delaySeconds: Math.min(secondsUntil(readyAt, 5), MAX_QUEUE_DELAY_SECONDS),
    reason: "shop_backfill_pace",
  });
  return { status: "waiting", delaySeconds, detail: "shop_backfill_pace" };
}

async function resolveShopStepContext(
  db: Database,
  row: RunRow,
  generation: number,
): Promise<
  | {
      kind: "ctx";
      ctx: ShopStepContext;
      backstopAtIso: string | undefined;
      waitingUntilIso: string | undefined;
    }
  | { kind: "skip"; result: ExecuteRunStepJobResult }
> {
  const parsedInput = shopSyncInput.safeParse(row.input).data;
  if (!parsedInput || !row.ledgerPartyId || !row.actorUserId) {
    return {
      kind: "skip",
      result: { status: "skipped", detail: "invalid_shop_sync_input" },
    };
  }
  const account = externalAccountStub("shop", row.ledgerPartyId);
  if (!account) {
    return {
      kind: "skip",
      result: { status: "skipped", detail: "no_shop_account_binding" },
    };
  }
  const parsedProgress = shopSyncProgressSchema.safeParse(row.progress).data;
  const expectedStepSeq = parsedProgress?.shopStepSeq ?? 0;
  const fullHistory = isFullHistoryShopBackfill(parsedInput);
  const resolved = resolveShopSyncState(
    parsedInput,
    parsedProgress?.shopCursor,
    parsedProgress?.shopSummary,
  );
  const priorCounts = shopWindowCountsSchema.parse(resolved.page.counts ?? {});
  let priorSummary = resolved.priorSummary;
  if (
    parsedInput.mode === "backfill" &&
    !fullHistory &&
    !parsedProgress?.shopSummary
  ) {
    // Seed legacy in-flight dated Runs from completed window receipts plus
    // current in-progress window counts (skipping counts if window is done).
    const receipts = await sumShopSyncReceiptTotals(
      db,
      row.ledgerPartyId,
      row.id,
    );
    const current = resolved.page.done ? null : priorCounts;
    priorSummary = {
      ...priorSummary,
      pagesFetched: receipts.pagesFetched + (current?.pagesFetched ?? 0),
      nativeOrders: receipts.nativeOrders + (current?.nativeOrders ?? 0),
      emailOrders: receipts.emailOrders + (current?.emailOrders ?? 0),
      standaloneShipments:
        receipts.standaloneShipments + (current?.standaloneShipments ?? 0),
      upstream429Count:
        receipts.upstream429Count + (current?.upstream429Count ?? 0),
      localDeferralCount:
        receipts.localDeferralCount + (current?.localDeferralCount ?? 0),
    };
  }
  return {
    kind: "ctx",
    backstopAtIso: parsedProgress?.shopBackstopAt,
    waitingUntilIso: parsedProgress?.waitingUntil,
    ctx: {
      db,
      row,
      generation,
      expectedStepSeq,
      nextStepSeq: expectedStepSeq + 1,
      parsedInput,
      fullHistory,
      account,
      page: resolved.page,
      priorSummary,
      priorCounts,
    },
  };
}

type MappedShopPage = {
  records: MappedShopOrder[];
  parseFallbacks: Array<{ mapped: MappedShopOrder; reason: string }>;
  unretainableFailures: ShopBackfillUnresolvedSample[];
};

async function mapShopPageRecords(
  runId: RunId,
  data: ShopOrders,
): Promise<MappedShopPage> {
  const entries = [
    ...(data.orders ?? []).map((raw) => ({ raw, standalone: false })),
    ...(data.shipments ?? []).map((raw) => ({ raw, standalone: true })),
  ];
  const records: MappedShopOrder[] = [];
  const parseFallbacks: Array<{ mapped: MappedShopOrder; reason: string }> = [];
  const unretainableFailures: ShopBackfillUnresolvedSample[] = [];
  for (const { raw, standalone } of entries) {
    try {
      records.push(await mapShopOrder(raw, standalone));
    } catch (error) {
      const reason = scrubText(
        `Failed to parse Shop order payload: ${getErrorMessage(error)}`,
      );
      const fallback = tryMapSourceOnlyShopOrder(raw, standalone);
      if (fallback) {
        parseFallbacks.push({ mapped: fallback, reason });
        continue;
      }
      const identity = rawShopRecordIdentity(raw);
      unretainableFailures.push({
        shopOrder: identity.recordId,
        sellerName: identity.sellerName,
        reason: reason.slice(0, 240),
      });
      log.warn("shop_sync_record_unmappable", {
        runId,
        recordId: identity.recordId,
        sellerName: identity.sellerName,
        standalone,
        error: reason,
      });
    }
  }
  return { records, parseFallbacks, unretainableFailures };
}

async function executeShopSyncStep(
  db: Database,
  row: RunRow,
  generation: number,
): Promise<ExecuteRunStepJobResult> {
  const setup = await resolveShopStepContext(db, row, generation);
  if (setup.kind === "skip") return setup.result;
  const { ctx, backstopAtIso, waitingUntilIso } = setup;
  if (ctx.page.done) {
    await cancelPendingShopFetch(ctx);
    return { status: "terminal", runStatus: "completed" };
  }

  const request = buildShopSearchRequest(ctx.parsedInput.mode, ctx.page);
  const fetched = await fetchShopPage(
    ctx,
    request,
    backstopAtIso,
    waitingUntilIso,
  );
  if (fetched.kind === "result") return fetched.result;
  const { response } = fetched;
  if (!response.ok) {
    if (
      response.code === "upstream_response_rejected" ||
      (response.code === "shop_rate_limited" &&
        response.source !== "local_gate")
    ) {
      const { recordShopHistoryRefusal } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only Shop refusals record daily history cutoff (#5075).
        await import("~/domains/shop/server/repo/history-allowance");
      await recordShopHistoryRefusal(ctx.db);
    }
    return response.code === "upstream_response_rejected"
      ? handleShopUpstreamRejected(ctx, response.detail)
      : handleShopRateLimited(ctx, request, response);
  }

  const pagination = parseFullHistoryPagination(
    response.data.pagination,
    ctx.page.cursor,
  );
  if (pagination.kind === "invalid") {
    return retryOrPauseShopFailure(ctx, {
      failureCode: "shop_pagination_invalid",
      detail: pagination.detail,
      reason: `shop_${pagination.reason}`,
      cursorExpired: pagination.reason === "repeated_cursor",
    });
  }

  const mapped = await mapShopPageRecords(row.id, response.data);
  const retainableRecords = [
    ...mapped.records,
    ...mapped.parseFallbacks.map((entry) => entry.mapped),
  ];

  const pageDelta = {
    nativeOrders: retainableRecords.filter((r) => r.row.source === "shopify")
      .length,
    emailOrders: retainableRecords.filter((r) => r.row.source === "email")
      .length,
    standaloneShipments: retainableRecords.filter(
      (r) => r.row.source === "shipment",
    ).length,
  };
  const counts: ShopWindowCounts = {
    ...ctx.priorCounts,
    pagesFetched: ctx.priorCounts.pagesFetched + 1,
    nativeOrders: ctx.priorCounts.nativeOrders + pageDelta.nativeOrders,
    emailOrders: ctx.priorCounts.emailOrders + pageDelta.emailOrders,
    standaloneShipments:
      ctx.priorCounts.standaloneShipments + pageDelta.standaloneShipments,
  };
  const pageNowIso = new Date().toISOString();
  const oldestPlacedAt = minPlacedAtIso(
    ctx.page.scope === "all"
      ? (ctx.page.oldestPlacedAt ?? ctx.priorSummary.oldestPlacedAt)
      : ctx.priorSummary.oldestPlacedAt,
    retainableRecords.map((r) => r.row.placedAt),
  );
  const windowOrderIds =
    ctx.page.scope === "all"
      ? []
      : [
          ...new Set([
            ...(ctx.page.windowOrderIds ?? []),
            ...retainableRecords.map((r) => r.row.shopOrderId),
          ]),
        ];
  const transition = planNextShopCursor({
    parsedInput: ctx.parsedInput,
    page: ctx.page,
    counts,
    windowOrderIds,
    oldestPlacedAt,
    pageNowIso,
    rawPagination: response.data.pagination,
    fullHistoryExhausted: pagination.kind === "exhausted",
    fullHistoryNextCursor:
      pagination.kind === "next" ? pagination.cursor : undefined,
  });

  let txResult: Awaited<ReturnType<typeof commitShopSyncPage>>;
  try {
    txResult = await commitShopSyncPage(ctx, {
      fetchedAt: fetched.fetchedAt,
      mappedRecords: mapped.records,
      parseFallbacks: mapped.parseFallbacks,
      unretainableFailures: mapped.unretainableFailures,
      counts,
      pageDelta,
      windowOrderIds,
      oldestPlacedAt,
      pageNowIso,
      ...transition,
    });
  } catch (error) {
    if (isWorkflowInterrupted(error)) {
      return { status: "skipped", detail: "interrupted" };
    }
    const providerDelay = await handleProviderDelayError(
      db,
      error,
      row,
      "shop_sync",
    );
    if (providerDelay) return providerDelay;
    if (isTransientShopInfraError(error)) {
      const outcome = await retryOrPauseShopFailure(ctx, {
        failureCode: "shop_sync_error",
        detail: getErrorMessage(error),
        reason: "shop_db_retry",
      });
      // If commit already advanced the checkpoint before throwing (e.g. an
      // after-commit effect or commit-ack disconnect), our CAS misses. Rethrow
      // so the queue retries instead of stranding the Run.
      if (outcome.status === "skipped") throw error;
      return outcome;
    }
    const paused = await pauseShopSyncRunCas(
      db,
      row.id,
      generation,
      ctx.expectedStepSeq,
      {
        status: "paused",
        failureCode: "shop_record_error",
        dispatchError: getErrorMessage(error),
        cursor: ctx.page,
        summary: ctx.priorSummary,
      },
    );
    if (!paused) throw error;
    await cancelPendingShopFetch(ctx);
    return { status: "paused", detail: "shop_record_error" };
  }

  // Orders this wake committed keep their thumbnails even if another wake
  // finished the page.
  for (const task of txResult.thumbnailTasks) {
    await attachShopOrderLineThumbnails(db, task).catch((error: unknown) => {
      log.warn("shop_sync_thumbnail_failed", {
        runId: row.id,
        purchaseId: task.purchaseId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  if (!txResult.committed) {
    return { status: "skipped", detail: "checkpoint_advanced" };
  }
  if (transition.completeRun) {
    await cancelPendingShopFetch(ctx);
    return { status: "terminal", runStatus: "completed" };
  }
  if (ctx.parsedInput.mode === "backfill") {
    return scheduleShopBackfillPace(ctx, transition.nextCursor);
  }
  await requeueRunStep(row.id, "shop_sync", { reason: "next_page" });
  return { status: "continued", detail: "next_page" };
}

async function completeShopSyncRun(
  db: Database,
  runId: RunId,
  generation: number,
  expectedStepSeq: number,
  nextStepSeq: number,
  meta: {
    skippedDays: Array<{ day: string; detail: string | null }>;
    provenCoveredThrough: string | null;
    shopSummary: ShopBackfillSummary;
    fullHistory: boolean;
  },
): Promise<boolean> {
  const progressPatch = {
    attempt: generation,
    shopStepSeq: nextStepSeq,
    shopSummary: meta.shopSummary,
    partialCoverage: meta.skippedDays.length > 0,
    ...(meta.skippedDays.length > 0 ? { skippedDays: meta.skippedDays } : {}),
    ...(meta.fullHistory
      ? {}
      : { provenCoveredThrough: meta.provenCoveredThrough }),
  };
  const [completed] = await getDb(db)
    .update(runTable)
    .set({
      status: "completed",
      failureCode: null,
      dispatchError: null,
      endedAt: new Date(),
      progress: sql`(coalesce(${runTable.progress}, '{}'::jsonb) - 'shopCursor' - 'waitingUntil' - 'shopBackstopAt') || ${JSON.stringify(progressPatch)}::jsonb`,
    })
    .where(shopRunCasWhere(runId, generation, expectedStepSeq))
    .returning({
      id: runTable.id,
      shortcode: runTable.shortcode,
      purpose: runTable.purpose,
      trigger: runTable.trigger,
    });
  if (!completed) return false;
  await checkpointRunWorkProgress(db, completed.shortcode);
  await recordChange(db, {
    kind: "source",
    categories: ["run"],
    ringFromBackground: isMemberStartedRun(completed),
  });
  return true;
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
  // A funding delivery owns a page only if it restores the paused Run.
  // If that winner stops after restoring it, the running-Run reconciliation
  // sends a normal step at the saved checkpoint.
  if (
    purpose === "mail_discovery" &&
    input.reason === "funding_ready" &&
    row.status === "running"
  )
    return { status: "skipped", detail: "funding_release_changed" };

  const deferredUntil = runStatusEnded(row.status)
    ? null
    : deferredUntilOf(row.progress);
  if (
    deferredUntil !== null &&
    // The queue counts a delay in whole seconds.
    Date.parse(deferredUntil) > Date.now() + 1_000 &&
    !EARLY_WAKE_REASONS.has(input.reason ?? "")
  )
    return { status: "skipped", detail: "deferred" };

  const replayTerminalEffects =
    row.status === "completed" ||
    (purpose === "mail_discovery" &&
      row.status === "failed" &&
      row.failureCode === "mail_discovery_connection_failed");
  const memberRequested = isMemberRequestedRun(row);
  const routine = !memberRequested;
  const fundingReleased = isReleasedMailDiscovery(row);
  // A funding stop released even a member Run's overnight admission (ADR 0030);
  // a member's restart clears the release, so it never waits here.
  if (
    (routine || fundingReleased) &&
    (!runStatusEnded(row.status) || replayTerminalEffects)
  ) {
    const quietEnd = quietHoursEndAt(Date.now());
    if (quietEnd !== null) {
      const delaySeconds = await deferRunStep(db, row, purpose, {
        delaySeconds: secondsUntil(quietEnd, 60),
        reason: fundingReleased ? "funding_ready" : "quiet_hours",
        routine,
        requireDelivery: replayTerminalEffects,
      });
      return { status: "waiting", delaySeconds, detail: "quiet_hours" };
    }
  }

  if (runStatusEnded(row.status)) {
    if (row.status === "completed" && purpose === "mail_discovery") {
      const generation = attemptFromProgress(row.progress);
      const discovery = discoveryStepProgressSchema.safeParse(
        row.progress,
      ).data;
      // The final Gmail checkpoint can replace the page cursor. Replay until
      // the completed attempt has recorded its successful handoff and cleanup.
      if (
        discovery?.phase === "completed" &&
        discovery.hostedDiscoveryFinalizedAttempt !== generation
      ) {
        const { continueMailDiscovery } =
          // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- Only mailbox completion replay needs the discovery implementation.
          await import("~/domains/purchase-import/server/operations/gmail/discovery");
        await withDirectRunExecution(db, runId, generation, () =>
          continueMailDiscovery(db, { runId, attempt: generation }),
        );
        if (!(await finishHostedMailDiscovery(db, runId, generation)))
          return { status: "skipped", detail: "interrupted" };
      }
    }
    // Queue delivery is at least once. Analysis reuses a stored Answer for
    // the same input, including the ended generation.
    if (replayTerminalEffects)
      await queueRunSummary(db, runId, { requireDelivery: true });
    return {
      status: "terminal",
      runStatus: row.status,
      detail: "already_terminal",
    };
  }

  if (deferredUntil !== null)
    await getDb(db)
      .update(runTable)
      .set({ progress: sql`${runTable.progress} - 'deferredUntil'` })
      .where(
        and(
          eq(runTable.id, runId),
          sql`${runTable.progress}->>'deferredUntil' = ${deferredUntil}`,
        ),
      );

  return routineStepStorage.run(routine, async () => {
    if (
      !fundingReleased &&
      row.status === "paused_auth" &&
      row.failureCode === "execution_limit"
    ) {
      const resumeAt = await pendingFundingResumeAt(db, runId);
      // Overnight a funding pause waits for morning, as a released one does.
      const quietEnd = quietHoursEndAt(Date.now());
      if (
        quietEnd === null &&
        (!resumeAt || resumeAt.getTime() <= Date.now())
      ) {
        await resumeFundingPausedRuns(db);
        const refreshed = await readRun(db, runId);
        if (refreshed?.status === "running") {
          await requeueRunStep(runId, purpose, { reason: "funding_resumed" });
          return { status: "continued", detail: "funding_resumed" };
        }
        return { status: "paused", detail: "funding_paused" };
      }
      const delaySeconds = await deferRunStep(db, row, purpose, {
        delaySeconds: secondsUntil(
          Math.max(resumeAt?.getTime() ?? 0, quietEnd ?? 0),
          30,
        ),
        reason: "funding_wait",
        deferQuietHours: true,
      });
      return { status: "waiting", delaySeconds, detail: "funding_wait" };
    }

    const isMailAdmissionWait =
      purpose === "mail_discovery" &&
      row.status === "paused" &&
      row.failureCode === MAIL_DISCOVERY_ADMISSION_WAIT;
    if (row.status !== "running" && !isMailAdmissionWait && !fundingReleased) {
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
    if (completed) await queueRunSummary(db, runId, { requireDelivery: true });
    // A freed Mail import slot takes the next ready Email or confirmed sender now.
    // The Run has ended, so a redelivery repeats nothing here: a failed look
    // must not cost the receipts below, and the next sweep finds that mail.
    if (purpose === "mail_import" && freesImportSlot(outcome))
      try {
        if (
          (await hasEmailReadyForMailImport(db)) ||
          (await hasPrioritySenderRecheckCandidates(db))
        )
          await wakePurchaseDiscovery("mail_import_settled");
      } catch (error) {
        log.warn("mail_import_settled_wake_check_failed", {
          runId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    // An import may have linked a receipt (scoped to its touched Purchases),
    // and a receipt-gap repair that ended leaves room to read the next.
    if (completed && purpose === "mail_import") {
      const { rows: linkedPurchases } = await getDb(db).execute<{
        purchase_id: string;
      }>(sql`
        SELECT DISTINCT src."purchaseId"::text AS purchase_id
        FROM (
          SELECT epl."purchaseId"
          FROM "Email" e
          JOIN "EmailPurchaseLink" epl ON epl."emailId" = e.id
          WHERE e."runId" = ${runId}::uuid
            AND ${notDeleted("e")}
          UNION
          SELECT obs."purchaseId"
          FROM "SourceOrderObservation" obs
          WHERE obs."purchaseId" IS NOT NULL
            AND (
              obs."runId" = ${runId}::uuid
              OR obs."emailId" IN (
                SELECT e.id FROM "Email" e
                WHERE e."runId" = ${runId}::uuid AND ${notDeleted("e")}
              )
            )
        ) src
      `);
      const purchaseIds = linkedPurchases.map((entry) =>
        parseEntityId("purchase", entry.purchase_id),
      );
      const { admitReceipts } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- isolates that finish no such Run skip the browser repair graph (#5075).
        await import("~/domains/retailer-capture/server/operations/admit-purchase-gap");
      await admitReceipts(db, false, {
        purchaseIds,
        ...(row.ledgerPartyId ? { ledgerPartyIds: [row.ledgerPartyId] } : {}),
      });
    } else if (
      outcome.status === "terminal" &&
      purpose === "purchase_repair" &&
      row.clientKey?.startsWith("receipt-gap:")
    ) {
      const { admitReceipts } =
        // oxlint-disable-next-line cubby/no-arbitrary-dynamic-import -- isolates that finish no such Run skip the browser repair graph (#5075).
        await import("~/domains/retailer-capture/server/operations/admit-purchase-gap");
      await admitReceipts(
        db,
        !completed,
        row.ledgerPartyId ? { ledgerPartyIds: [row.ledgerPartyId] } : undefined,
      );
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
