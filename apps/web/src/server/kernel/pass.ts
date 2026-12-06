/**
 * Machinery passes: scheduled, fenced, and settled in HouseholdMachineryDO,
 * dispatched over BACKGROUND_QUEUE for execution in consumer slices.
 */
import type { ExecutionWaitReason } from "@cubby/schemas/execution";
import {
  kernelWaitCause,
  type KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import { createLogger } from "@cubby/worker-tracing";
import { sql } from "drizzle-orm";

import type { UnparsedError } from "~/lib/error-utils";
import { quietHoursEnd } from "~/lib/household-date";
import type { Database } from "~/server/db/database";
import { withDatabaseRequestMetrics } from "~/server/db/db-observability";
import {
  repositoryAfterCommit,
  repositoryParentDatabase,
  repositoryQueries,
  repositoryTransactionDatabase,
} from "~/server/db/repository-access.boundary";
import { databaseWriteFailure } from "~/server/errors/db-errors";
import { reportServerError } from "~/server/errors/report-error";
import { classifyWorkFailure, stopsPage } from "~/server/kernel/failure";
import {
  checkpointMachineryPassRpc,
  getHouseholdMachineryStub,
  getScheduledMachineryPassRpc,
  renewMachineryPassClaimRpc,
  scheduleMachineryPassRpc,
  settleMachineryPassRpc,
} from "~/server/machinery/client";
import type { ScheduledPassEntry } from "~/server/machinery/household/rpc";
import { recordPassPageMetric } from "~/server/observability/analytics-engine";
import { withTrace } from "~/server/observability/tracing";

import { CLAIM_LEASE_MS, ClaimLapsedError, rawError } from "./claim";
import {
  kernelSliceExpired,
  touchDrainWork,
  withPassPage,
  type PassSizing,
} from "./context";
import type {
  Claim,
  Json,
  MachineryPass,
  MachineryPassClaim,
  Pass,
  PassResult,
} from "./define";
import { enterHouseholdGate, type GateLane, type WriteBudget } from "./gate";
import type { KernelRegistry } from "./registry";

const log = createLogger("kernel.pass");
const DISPATCHED_PASS_LEASE_MS = 180_000;

const WAIT_CAUSE = {
  provider_capacity: "provider_capacity",
  ai_funding_window: "funding",
  device: "device",
  rate_limit: "rate_limit",
} satisfies Record<ExecutionWaitReason, KernelWaitCause>;

function gateContention(error: UnparsedError) {
  const cause = databaseWriteFailure(error)?.failureClass;
  return (
    cause === "QueuedHouseholdGateBusyError" ||
    cause === "HouseholdWriteBusyError" ||
    cause === "55P03"
  );
}

function touchPassDrainWork(pass: Pass, key: string, cursor: unknown) {
  const separate = pass.separateFromDrain;
  if (separate === true) return false;
  if (
    cursor &&
    typeof cursor === "object" &&
    (separate?.cursorFlags.some((flag) => flag in cursor) ||
      pass.untrackedDrainCursorFlags?.some((flag) => flag in cursor))
  )
    return false;
  touchDrainWork("pass", pass.name, key);
  return true;
}

export interface ScheduleMachineryPassOptions {
  key?: string;
  cursor?: Json | null;
  availableAt?: Date;
  revive?: boolean;
  memberRequested?: boolean;
  coalesce?: boolean;
}

/**
 * Registers a `repositoryAfterCommit(db, ...)` callback that calls
 * `HouseholdMachineryDO.schedulePass(...)` using `pass`'s declared policy.
 * Safe in Node tests without HOUSEHOLD_MACHINERY bound (returns false).
 */
export async function scheduleMachineryPass(
  db: Database,
  pass: MachineryPass,
  options: ScheduleMachineryPassOptions = {},
): Promise<boolean> {
  if (!getHouseholdMachineryStub()) return false;
  const key = options.key ?? "default";
  const transactional = repositoryParentDatabase(db) !== undefined;
  let live = true;
  await repositoryAfterCommit(
    db,
    async () => {
      const result = await scheduleMachineryPassRpc({
        name: pass.name,
        key,
        cursor: options.cursor ?? null,
        availableAtMs: options.availableAt?.getTime(),
        routine: !(options.memberRequested || pass.continuation),
        memberRequested: options.memberRequested,
        revive: options.revive,
        activeStart: pass.activeStart,
        restartFloorMs: pass.restartFloorMs ?? null,
        resultCursorField: pass.resultCursorField ?? null,
        priority: pass.routinePriority ? 10 : 0,
        ephemeral: pass.ephemeral,
        coalesce: options.coalesce,
      });
      live = result?.live ?? false;
      if (live) touchPassDrainWork(pass, key, options.cursor);
    },
    `kernel.pass-schedule:${pass.name}`,
  );
  if (transactional) touchPassDrainWork(pass, key, options.cursor);
  return live;
}

// Leave room for one 22 s database transaction and fenced settlement.
const passPageHasTime = (claim: Pick<Claim, "deadline">) =>
  claim.deadline.getTime() - Date.now() > 30_000;

export class PassPageBudgetError extends Error {}

export function checkPassPageTime(claim?: Pick<Claim, "deadline">): void {
  if (!claim) return;
  if (claim.deadline.getTime() <= Date.now()) throw new ClaimLapsedError();
  if (!passPageHasTime(claim))
    throw new PassPageBudgetError("Pass page reached its transaction deadline");
}

/** Keep claim loss and retryable contention out of the per-item error path. */
export function rethrowPassPageControl(error: UnparsedError): void {
  const failure = classifyWorkFailure(error);
  if (
    error instanceof PassPageBudgetError ||
    stopsPage(failure) ||
    failure.kind === "transient"
  )
    throw error;
}

export type PassPageTransaction = <T>(
  work: (tx: Database) => Promise<T>,
) => Promise<T>;

/** Cap statements. Supply a transaction cap only before another owner arms the timer. */
export async function limitPassPageTransaction(
  tx: Database,
  statementMs: number,
  transactionMs?: number,
): Promise<void> {
  await repositoryQueries(tx).execute(sql`
    SELECT
      set_config('statement_timeout', lim.statement::text, true),
      set_config('lock_timeout', least(lim.lock, greatest(1, lim.statement / 2))::text, true)
      ${
        transactionMs === undefined
          ? sql``
          : sql`, set_config('transaction_timeout',
        least((SELECT nullif(setting::int, 0) FROM pg_settings WHERE name = 'transaction_timeout'), ${transactionMs})::text, true)`
      }
    FROM (SELECT
      least((SELECT nullif(setting::int, 0) FROM pg_settings WHERE name = 'statement_timeout'), ${statementMs}) AS statement,
      least((SELECT nullif(setting::int, 0) FROM pg_settings WHERE name = 'lock_timeout'), 500) AS lock
    ) lim`);
}

/** Bound DB-only work, including the gap between a Worker dying and its lease lapsing. */
export function withPassPageTransaction<T>(
  db: Database,
  work: (tx: Database) => Promise<T>,
  claim?: Pick<Claim, "deadline">,
  statementMs = 20_000,
  transactionMs = 22_000,
): Promise<T> {
  checkPassPageTime(claim);
  return repositoryTransactionDatabase(db, async (tx) => {
    checkPassPageTime(claim);
    await limitPassPageTransaction(tx, statementMs, transactionMs);
    return work(tx);
  });
}

function machineryPassClaim(
  db: Database,
  entry: ScheduledPassEntry,
  token: string,
  budget: WriteBudget,
  gateLane: GateLane = "money",
): MachineryPassClaim {
  const controller = new AbortController();
  let currentDeadlineMs = entry.claimDeadline
    ? Date.parse(entry.claimDeadline)
    : Date.now() + CLAIM_LEASE_MS;
  let lost = false;

  const ensureLive = () => {
    if (lost || controller.signal.aborted || Date.now() >= currentDeadlineMs) {
      throw new ClaimLapsedError();
    }
  };

  const verifyLive = async () => {
    ensureLive();
    if (!getHouseholdMachineryStub()) return;
    const live = await getScheduledMachineryPassRpc(entry.name, entry.key);
    if (
      !live ||
      live.claimToken !== token ||
      (live.claimDeadline !== null &&
        Date.parse(live.claimDeadline) <= Date.now())
    ) {
      lost = true;
      controller.abort(new ClaimLapsedError());
      throw new ClaimLapsedError();
    }
  };

  return {
    token,
    name: entry.name,
    key: entry.key,
    workClass: entry.routine ? "routine" : "immediate",
    get deadline() {
      return new Date(currentDeadlineMs);
    },
    retryingExhausted: entry.attempts >= entry.maxAttempts,
    signal: controller.signal,
    async renew() {
      if (lost) return false;
      const result = await renewMachineryPassClaimRpc(
        entry.name,
        entry.key,
        token,
        CLAIM_LEASE_MS,
      );
      if (!result?.ok || result.deadlineMs === null) {
        lost = true;
        controller.abort(new ClaimLapsedError());
        return false;
      }
      currentDeadlineMs = result.deadlineMs;
      return true;
    },
    async fence() {
      await verifyLive();
    },
    fenced(work) {
      return repositoryTransactionDatabase(db, async (tx) => {
        await enterHouseholdGate(tx, "queued", budget, gateLane);
        await verifyLive();
        return work(tx);
      });
    },
    async checkpoint(tx, cursor) {
      ensureLive();
      await repositoryAfterCommit(
        tx,
        async () => {
          const result = await checkpointMachineryPassRpc({
            name: entry.name,
            key: entry.key,
            token,
            cursor,
          });
          if (result && !result.ok) {
            lost = true;
            controller.abort(new ClaimLapsedError());
          }
        },
        `kernel.pass-checkpoint:${entry.name}`,
      );
    },
  };
}

async function publishPassPage<T>(
  result: PassResult,
  publish: () => Promise<T>,
): Promise<T> {
  try {
    return await publish();
  } catch (error) {
    if (classifyWorkFailure(error).kind === "transient")
      await result.onPublicationRetry?.(error);
    throw error;
  }
}

/**
 * Execute a pass page's `publish(tx)` with an atomic Neon receipt when
 * `effectKey` is provided so a crash between Neon commit and DO checkpoint or
 * settlement acknowledgment cannot double-apply non-idempotent effects.
 */
export async function runIdempotentPassEffect(
  tx: Database,
  passName: string,
  passKey: string,
  effectKey: string | undefined,
  publish: (tx: Database) => Promise<void>,
): Promise<boolean> {
  if (!effectKey) {
    await publish(tx);
    return true;
  }
  const receiptKey = `pass-effect:${passName}:${passKey}:${effectKey}`;
  const { rows } = await repositoryQueries(tx).execute<{ key: string }>(sql`
    INSERT INTO "KeyRev" (key, rev)
    VALUES (${receiptKey}, 1)
    ON CONFLICT (key) DO NOTHING
    RETURNING key
  `);
  if (rows.length === 0) return false;
  await publish(tx);
  return true;
}

/**
 * Run pages of one claim until a page finishes, waits or skips items, or the
 * claim nears its transaction deadline. Each page but the last publishes with
 * its cursor in its own fenced transaction; the kernel settles the last as for
 * any page.
 */
export async function runClaimedPages(
  claim: Claim,
  cursor: Json | null,
  page: (cursor: Json | null) => Promise<PassResult>,
): Promise<PassResult> {
  let result = await page(cursor);
  while (
    !result.done &&
    !result.waitForDaylight &&
    result.availableAt === undefined &&
    !result.itemError &&
    passPageHasTime(claim) &&
    !kernelSliceExpired()
  ) {
    const settled = result;
    await publishPassPage(settled, () =>
      claim.fenced(async (tx) => {
        if (settled.publish) {
          await runIdempotentPassEffect(
            tx,
            claim.name,
            claim.key,
            settled.effectKey,
            settled.publish,
          );
        }
        await claim.checkpoint(tx, settled.cursor);
      }),
    );
    if (!passPageHasTime(claim) || kernelSliceExpired())
      return { cursor: settled.cursor, done: false };
    result = await page(settled.cursor);
  }
  return result;
}

export interface DispatchedPassTarget {
  name: string;
  key: string;
  token: string;
}

/**
 * Execute one pass reserved by `HouseholdMachineryDO.alarm()` and dispatched
 * via `body.dispatchPasses`.
 */
export async function runDispatchedPass(
  db: Database,
  registry: KernelRegistry,
  target: DispatchedPassTarget,
): Promise<boolean> {
  return withTrace("kernel.pass.page", (span) =>
    withDatabaseRequestMetrics(span, async () => {
      span.setAttribute("kernel.pass.name", target.name);
      const pass = registry.passes.get(target.name);
      if (!pass) {
        span.setAttribute("kernel.pass.claimed", false);
        log.warn("Unregistered dispatched pass", {
          name: target.name,
          key: target.key,
        });
        await settleMachineryPassRpc({
          name: target.name,
          key: target.key,
          token: target.token,
          outcome: "error",
          done: false,
          cursor: null,
          failureKind: "permanent",
          error: `Unregistered Pass: ${target.name}`,
        });
        return false;
      }

      const entry = await getScheduledMachineryPassRpc(target.name, target.key);
      if (!entry || entry.claimToken !== target.token) {
        span.setAttribute("kernel.pass.claimed", false);
        return false;
      }
      const renewed = await renewMachineryPassClaimRpc(
        entry.name,
        entry.key,
        target.token,
        DISPATCHED_PASS_LEASE_MS,
      );
      if (renewed && !renewed.ok) {
        span.setAttribute("kernel.pass.claimed", false);
        return false;
      }
      const effectiveEntry =
        renewed?.deadlineMs != null
          ? {
              ...entry,
              claimDeadline: new Date(renewed.deadlineMs).toISOString(),
            }
          : entry;
      span.setAttribute("kernel.pass.claimed", true);

      touchPassDrainWork(pass, effectiveEntry.key, effectiveEntry.cursor);
      const budget =
        !effectiveEntry.routine || pass.atomicWrites ? "atomic" : "page";
      const sizing: PassSizing = { canShrink: false, writeBudget: budget };
      const claim = machineryPassClaim(
        db,
        effectiveEntry,
        target.token,
        budget,
        pass.gateLane ?? "money",
      );
      const cursor = entry.cursor;
      const startedAt = performance.now();
      let outcome: "ok" | "error" | "waiting" = "error";
      let settledWaitCause: string | null = null;
      let noProgress = false;

      try {
        const result = await withPassPage(
          claim.workClass === "routine",
          entry.transientFailures,
          () => pass.run(db, cursor, claim),
          sizing,
        );
        span.setAttribute("kernel.pass.result_done", result.done);
        const itemError = result.itemError ? rawError(result.itemError) : null;

        if (result.publish) {
          const publishPage = result.publish;
          await publishPassPage(result, () =>
            claim.fenced((tx) =>
              withPassPage(
                claim.workClass === "routine",
                entry.transientFailures,
                async () => {
                  await runIdempotentPassEffect(
                    tx,
                    entry.name,
                    entry.key,
                    result.effectKey,
                    publishPage,
                  );
                },
                sizing,
              ),
            ),
          );
        }

        await settleMachineryPassRpc({
          name: entry.name,
          key: entry.key,
          token: target.token,
          outcome: "ok",
          done: result.done,
          cursor: result.cursor,
          nextDueAtMs:
            result.availableAt === undefined
              ? undefined
              : result.availableAt === null
                ? null
                : result.availableAt.getTime(),
          waitCause: result.waitCause ?? null,
          waitForDaylight: result.waitForDaylight,
          error: itemError,
          retryExhausted: pass.retryExhausted,
          resultCursorField: pass.resultCursorField ?? null,
          durationSample: result.durationSample,
          restartCursorOverride: result.restartCursorOverride,
        });

        outcome = itemError
          ? "error"
          : result.waitCause || result.waitForDaylight
            ? "waiting"
            : "ok";
        settledWaitCause = result.done
          ? null
          : (result.waitCause ??
            (result.waitForDaylight ? kernelWaitCause.enum.quiet_hours : null));
        noProgress = outcome === "waiting";
        if (itemError) {
          span.setError("Pass page skipped items");
          reportServerError(result.itemError, {
            operation: entry.name,
            stage: "page-items",
          });
          log.warn("Pass page skipped items", {
            pass: entry.name,
            error: itemError,
          });
        }
      } catch (error) {
        span.setError("Pass page failed");
        const failure = classifyWorkFailure(error);
        const raw = rawError(error);
        if (pass.afterFailure && failure.kind !== "interrupted") {
          await repositoryTransactionDatabase(db, (tx) =>
            pass.afterFailure!(tx, cursor),
          );
        }

        const failureKind =
          failure.kind === "isolated" || failure.kind === "failed"
            ? "permanent"
            : failure.kind;
        const waitCause: KernelWaitCause | null =
          failure.kind === "deferred"
            ? (failure.probe ?? WAIT_CAUSE[failure.reason])
            : failure.kind === "paused"
              ? kernelWaitCause.enum.provider_capacity
              : failure.kind === "transient" && gateContention(error)
                ? kernelWaitCause.enum.gate_contention
                : null;
        const nextDueAtMs =
          failure.kind === "deferred"
            ? failure.probe
              ? null
              : failure.until.getTime()
            : undefined;

        await settleMachineryPassRpc({
          name: entry.name,
          key: entry.key,
          token: target.token,
          outcome: "error",
          done: false,
          cursor,
          nextDueAtMs,
          waitCause,
          error: raw,
          failureKind,
          retryExhausted: pass.retryExhausted,
        });

        if (failure.kind === "deferred" || failure.kind === "paused") {
          outcome = "waiting";
          noProgress = true;
          settledWaitCause = waitCause;
        }
      } finally {
        recordPassPageMetric({
          name: entry.name,
          outcome,
          durationMs: performance.now() - startedAt,
          waitCause: settledWaitCause,
          quietHours: quietHoursEnd() !== null,
          noProgress,
        });
      }
      return true;
    }),
  );
}
