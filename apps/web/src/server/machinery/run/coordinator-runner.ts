import { runEntityId, type RunId } from "@cubby/schemas/identifiers";
import {
  agentImportRunPurpose,
  importRunAgentIdentity,
} from "@cubby/schemas/import-run-agent";
import {
  purchaseAgentEvent,
  type PurchaseAgentEvent,
} from "@cubby/schemas/purchase-import";
import { runStatus, runWorkClass } from "@cubby/schemas/run-fields";
import { runStatusEnded } from "@cubby/schemas/run-work-progress";
import { and, eq, isNull, sql } from "drizzle-orm";

import { quietHoursEnd } from "~/lib/household-date";
import { fundingResumeAt } from "~/server/ai/budget-window";
import { resumeFundingPausedRuns } from "~/server/ai/funding-wait";
import type { Database } from "~/server/db";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run as runTable } from "~/server/db/retained-tables";
import type { PurchaseCoordinatorClaim } from "~/server/domains/purchase-agent/service/environment";
import { readRun, type RunRow } from "~/server/domains/run/repo/ai-work-state";
import { pendingFundingResumeAt } from "~/server/domains/run/repo/execution-context";
import { requestHostedTurnRetirement } from "~/server/domains/run/repo/run-work-retirement";
import { ClaimLapsedError } from "~/server/kernel/claim";
import { WorkSupersededError } from "~/server/kernel/work-errors";
import { retryDoCall } from "~/server/lib/do-retry";
import type { CoordinatorSlotResult } from "~/server/machinery/household/rpc";
import type { ProviderGateAcquireResult } from "~/server/machinery/provider-gate/rpc";
import { runPurposeLifecycle } from "~/server/workflows/runs/run-purposes";

import type { RunActorHost, RunTurnOutcome } from "./host";

const MAIN_CURSOR_KEY = "main";
const EVENTS_CURSOR_KEY = "events";
const MACHINERY_LOCATION_HINT = "wnam" as const;
const AI_GATEWAY_KEY = "ai:gateway";
const MAX_COORDINATOR_SLOTS = 4;
const COORDINATOR_SLOT_LEASE_MS = 180_000;
const SEND_WINDOW_MS = 120_000;
const SETTLEMENT_PENDING_BACKSTOP_MS = 30 * 60_000;
const SLOT_UNAVAILABLE_RETRY_MS = 15_000;
const MAX_COORDINATOR_ATTEMPTS = 8;

type DrainAdmittedToken = true | number;

interface CoordinatorMainCursor {
  drainAdmitted?: DrainAdmittedToken;
  pendingEvent?: unknown;
}

function isTransientDatabaseError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : String(error ?? "");
  return /DATABASE_CONNECTION_TIMEOUT|timeout exceeded when trying to connect|ECONNREFUSED|ECONNRESET|ETIMEDOUT|connection terminated|57P01|53300|08006|08001|fetch failed|network connection lost/iu.test(
    message,
  );
}

function getMachineryStub(host: RunActorHost) {
  const ns = host.env.HOUSEHOLD_MACHINERY;
  if (!ns) return null;
  return ns.get(ns.idFromName("household"), {
    locationHint: MACHINERY_LOCATION_HINT,
  });
}

function getAiGatewayGateStub(host: RunActorHost) {
  const ns = host.env.PROVIDER_GATE;
  if (!ns) return null;
  return ns.get(ns.idFromName(AI_GATEWAY_KEY), {
    locationHint: MACHINERY_LOCATION_HINT,
  });
}

function clearDrainAdmittedFlag(
  host: RunActorHost,
  expectedToken: DrainAdmittedToken | null,
): void {
  if (expectedToken === null) return;
  const current = host.readCursor<CoordinatorMainCursor>(MAIN_CURSOR_KEY);
  if (current?.drainAdmitted !== expectedToken) return;
  const { drainAdmitted: _cleared, ...rest } = current;
  host.writeCursor(MAIN_CURSOR_KEY, rest);
}

function clearPendingInitialEvent(host: RunActorHost): void {
  const current = host.readCursor<CoordinatorMainCursor>(MAIN_CURSOR_KEY);
  if (current?.pendingEvent === undefined) return;
  const { pendingEvent: _cleared, ...rest } = current;
  host.writeCursor(MAIN_CURSOR_KEY, rest);
}

function collectQueuedEvents(
  host: RunActorHost,
  mainCursor: CoordinatorMainCursor | null,
): PurchaseAgentEvent[] {
  const rawEvents = host.readCursor<unknown[]>(EVENTS_CURSOR_KEY);
  const candidates: unknown[] = [];
  if (mainCursor?.pendingEvent !== undefined) {
    candidates.push(mainCursor.pendingEvent);
  }
  if (Array.isArray(rawEvents)) {
    candidates.push(...rawEvents);
  }
  const seen = new Set<string>();
  const events: PurchaseAgentEvent[] = [];
  for (const item of candidates) {
    const parsed = purchaseAgentEvent.safeParse(item);
    if (!parsed.success || seen.has(parsed.data.eventId)) continue;
    seen.add(parsed.data.eventId);
    events.push(parsed.data);
  }
  return events;
}

function terminalStatusFor(
  row: Pick<RunRow, "status" | "failureCode">,
): "completed" | "failed" | "cancelled" {
  if (row.status === "completed" || row.status === "needs_review") {
    return "completed";
  }
  if (
    row.failureCode === "user_cancelled" ||
    row.failureCode === "dispatch_aborted"
  ) {
    return "cancelled";
  }
  return "failed";
}

async function parkOnAiGatewayGate(
  host: RunActorHost,
  options: {
    priority: number;
    readyAtMs: number;
    detail: string | null;
  },
): Promise<RunTurnOutcome> {
  const gate = getAiGatewayGateStub(host);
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
    ).catch(() => {
      // SILENT: ProviderGate parking is best-effort; RunDO keeps its own retryAtMs alarm.
      return null;
    });
    if (acquired && !acquired.ok) {
      return {
        kind: "wait",
        cause: "funding",
        retryAtMs: acquired.retryAt
          ? Date.parse(acquired.retryAt)
          : options.readyAtMs,
        gateKey: AI_GATEWAY_KEY,
        detail: options.detail ?? acquired.detail,
      };
    }
  }
  return {
    kind: "wait",
    cause: "funding",
    retryAtMs: options.readyAtMs,
    gateKey: AI_GATEWAY_KEY,
    detail: options.detail,
  };
}

async function inspectRunStopOrPark(
  db: Database,
  host: RunActorHost,
  runId: RunId,
  priority: number,
  drainAdmittedToken: DrainAdmittedToken | null,
): Promise<{ row: RunRow | undefined; outcome: RunTurnOutcome | null }> {
  const current = await readRun(db, runId);
  if (!current || current.deletedAt || current.retiredAt) {
    clearDrainAdmittedFlag(host, drainAdmittedToken);
    return {
      row: current,
      outcome: {
        kind: "terminal",
        status: "cancelled",
        detail: "run_missing_or_retired",
        neonTerminalConfirmed: true,
      },
    };
  }
  if (runStatusEnded(current.status)) {
    clearDrainAdmittedFlag(host, drainAdmittedToken);
    await requestHostedTurnRetirement(db, host.meta.memberRequested);
    return {
      row: current,
      outcome: {
        kind: "terminal",
        status: terminalStatusFor(current),
        detail:
          current.status === "needs_review"
            ? (current.dispatchError ?? "needs_review")
            : (current.dispatchError ?? current.failureCode),
        neonTerminalConfirmed: true,
      },
    };
  }
  if (
    current.status === "paused_auth" &&
    current.failureCode === "execution_limit"
  ) {
    clearDrainAdmittedFlag(host, drainAdmittedToken);
    const pendingAt = await pendingFundingResumeAt(db, runId);
    if (!pendingAt) {
      await resumeFundingPausedRuns(db);
      const refreshed = await readRun(db, runId);
      if (refreshed?.status === "running") {
        return {
          row: refreshed,
          outcome: {
            kind: "continue",
            delayMs: 50,
            detail: "funding_resumed",
          },
        };
      }
    }
    const resumeAt = pendingAt ?? fundingResumeAt();
    if (!pendingAt) {
      await getDb(db)
        .update(runTable)
        .set({
          progress: sql`coalesce(${runTable.progress}, '{}'::jsonb) || jsonb_build_object('fundingWaitUntil', ${resumeAt.toISOString()}::text)`,
        })
        .where(
          and(
            eq(runTable.id, runId),
            eq(runTable.status, runStatus.enum.paused_auth),
            eq(runTable.failureCode, "execution_limit"),
            notDeleted(runTable),
            isNull(runTable.retiredAt),
          ),
        );
    }
    return {
      row: current,
      outcome: await parkOnAiGatewayGate(host, {
        priority,
        readyAtMs: resumeAt.getTime(),
        detail: current.dispatchError ?? "execution_limit",
      }),
    };
  }
  if (
    current.status === "paused" ||
    current.status === "paused_auth" ||
    current.status === "paused_offline"
  ) {
    clearDrainAdmittedFlag(host, drainAdmittedToken);
    return {
      row: current,
      outcome: {
        kind: "paused",
        retryAtMs: null,
        detail: current.dispatchError ?? current.failureCode ?? current.status,
      },
    };
  }
  return { row: current, outcome: null };
}

async function failExhaustedCoordinatorRun(
  db: Database,
  runId: RunId,
  generation: string,
  message: string,
): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    const txDb = databaseForTransaction(tx);
    const kernel = await import("~/server/kernel/api");
    const write = {
      table: runTable,
      entity: "run",
      ids: [runId],
      columns: ["status", "endedAt", "failureCode"],
    };
    await kernel.lockWrites(txDb, write);
    const [locked] = await tx
      .select({
        id: runTable.id,
        purpose: runTable.purpose,
        status: runTable.status,
        dispatchEventId: runTable.dispatchEventId,
        coordinatorStartedAt: runTable.coordinatorStartedAt,
        deletedAt: runTable.deletedAt,
        retiredAt: runTable.retiredAt,
      })
      .from(runTable)
      .where(eq(runTable.id, runId))
      .for("no key update");
    if (!locked || locked.deletedAt || locked.retiredAt) {
      return true;
    }
    if (runStatusEnded(locked.status)) {
      return true;
    }
    if (locked.status !== "running" || locked.dispatchEventId !== generation) {
      return false;
    }
    const now = new Date();
    const unstarted = locked.coordinatorStartedAt === null;
    const [updated] = await tx
      .update(runTable)
      .set({
        status: unstarted
          ? runStatus.enum.dispatch_failed
          : runStatus.enum.failed,
        failureCode: unstarted ? runStatus.enum.dispatch_failed : "job_failed",
        dispatchError: message.slice(0, 600),
        endedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(runTable.id, runId),
          eq(runTable.status, runStatus.enum.running),
          eq(runTable.dispatchEventId, generation),
        ),
      )
      .returning({ id: runTable.id });
    if (!updated) {
      return false;
    }
    await kernel.emitWrites(txDb, write);
    await requestHostedTurnRetirement(txDb);
    if (unstarted) {
      await (
        await runPurposeLifecycle(locked.purpose)
      )?.dispatchFailed?.(tx, runId);
    }
    return true;
  });
}

/**
 * Ship 3 coordinator RunDO runner for `mail_import` and `photo_inventory`.
 * Keeps `PURCHASE_IMPORT_RUN` (`PurchaseImportRunAgent`) as the Pi session/transcript DO
 * while `RunDurableObject` owns scheduling, quiet-hours deferral, 4-slot concurrency,
 * funding waits, and lifecycle settlement.
 */
export async function executeCoordinatorTurn(
  host: RunActorHost,
): Promise<RunTurnOutcome> {
  const mainCursor = host.readCursor<CoordinatorMainCursor>(MAIN_CURSOR_KEY);
  const drainAdmittedToken: DrainAdmittedToken | null =
    mainCursor?.drainAdmitted === true ||
    typeof mainCursor?.drainAdmitted === "number"
      ? mainCursor.drainAdmitted
      : null;
  const drainAdmitted = drainAdmittedToken !== null;
  const priority = host.meta.memberRequested ? 100 : 50;

  // Defer routine turns during quiet hours before opening Neon or taking a slot.
  if (!host.meta.memberRequested && !drainAdmitted) {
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

  const machinery = getMachineryStub(host);
  let slotAcquired = false;
  if (machinery) {
    let slot: CoordinatorSlotResult;
    try {
      slot = await retryDoCall(
        async (): Promise<CoordinatorSlotResult> =>
          machinery.acquireCoordinatorSlot(host.meta.runId, {
            maxSlots: MAX_COORDINATOR_SLOTS,
            leaseMs: COORDINATOR_SLOT_LEASE_MS,
          }),
        { maxAttempts: 2 },
      );
    } catch {
      return {
        kind: "wait",
        cause: "gate_contention",
        retryAtMs: Date.now() + SLOT_UNAVAILABLE_RETRY_MS,
        detail: "coordinator_slot_unavailable",
      };
    }
    if (!slot.ok) {
      return {
        kind: "wait",
        cause: "gate_contention",
        retryAtMs: slot.retryAtMs,
        detail: `coordinator_slots_full:${slot.activeCount}`,
      };
    }
    slotAcquired = true;
  }

  try {
    const queuedEvents = collectQueuedEvents(host, mainCursor);
    return await host.withDatabase(async (db): Promise<RunTurnOutcome> => {
      const runId = runEntityId.parse(host.meta.runId);
      const initial = await inspectRunStopOrPark(
        db,
        host,
        runId,
        priority,
        drainAdmittedToken,
      );
      if (initial.outcome) return initial.outcome;

      const current = initial.row;
      if (
        !current ||
        current.status !== "running" ||
        current.commitSeq === null
      ) {
        clearDrainAdmittedFlag(host, drainAdmittedToken);
        return {
          kind: "paused",
          retryAtMs: null,
          detail:
            current?.commitSeq === null
              ? "not_run_actor_hosted"
              : `run_status:${current?.status ?? "missing"}`,
        };
      }
      if (!current.dispatchEventId) {
        clearDrainAdmittedFlag(host, drainAdmittedToken);
        return {
          kind: "paused",
          retryAtMs: null,
          detail: "no_dispatch_generation",
        };
      }

      const parsedPurpose = agentImportRunPurpose.safeParse(current.purpose);
      if (!parsedPurpose.success) {
        return {
          kind: "terminal",
          status: "failed",
          error: `Unsupported coordinator purpose: ${current.purpose}`,
        };
      }

      const generation = current.dispatchEventId;
      const eventsToDeliver =
        queuedEvents.length === 0 && current.coordinatorStartedAt === null
          ? [
              purchaseAgentEvent.parse({
                version: 1,
                runId: current.id,
                purpose: parsedPurpose.data,
                eventId: generation,
                generation,
                type: "start_or_resume",
              }),
            ]
          : queuedEvents;
      const workClass = host.meta.memberRequested
        ? "immediate"
        : runWorkClass(current);
      const hostedClaim: PurchaseCoordinatorClaim = {
        mode: "run_actor",
        token: crypto.randomUUID(),
        generation,
        runId: current.id,
        workClass,
        ...(drainAdmitted ? { drainAdmitted: true as const } : {}),
        sendBefore: Date.now() + SEND_WINDOW_MS,
      };

      const { loadCoordinatorRuntime } =
        await import("~/server/workflows/catch-up");
      const { deliverPurchaseDispatch, coordinatorEnvironment } =
        await loadCoordinatorRuntime();
      const pending: Promise<unknown>[] = [];
      const hostEnv = coordinatorEnvironment(
        host.env,
        {
          waitUntil: (work) => {
            pending.push(work);
          },
        },
        hostedClaim,
      );

      try {
        const deliveredIds = new Set<string>();
        for (const event of eventsToDeliver) {
          if (host.isCancelled()) {
            await Promise.allSettled(pending);
            return {
              kind: "terminal",
              status: "cancelled",
              detail: "cancelled_during_dispatch",
            };
          }
          await deliverPurchaseDispatch(event, hostEnv);
          deliveredIds.add(event.eventId);
        }
        if (deliveredIds.size > 0) {
          const latestEvents =
            host.readCursor<unknown[]>(EVENTS_CURSOR_KEY) ?? [];
          const remaining = Array.isArray(latestEvents)
            ? latestEvents.filter((item) => {
                const parsed = purchaseAgentEvent.safeParse(item);
                return (
                  !parsed.success || !deliveredIds.has(parsed.data.eventId)
                );
              })
            : [];
          host.writeCursor(EVENTS_CURSOR_KEY, remaining);
        }
        clearPendingInitialEvent(host);

        const afterEvents = await inspectRunStopOrPark(
          db,
          host,
          runId,
          priority,
          drainAdmittedToken,
        );
        if (afterEvents.outcome) {
          await Promise.allSettled(pending);
          return afterEvents.outcome;
        }

        const agentId = importRunAgentIdentity(current.id, parsedPurpose.data);
        const outcome = await hostEnv.coordinator(agentId).work(hostedClaim);
        await Promise.allSettled(pending);

        const afterWork = await inspectRunStopOrPark(
          db,
          host,
          runId,
          priority,
          drainAdmittedToken,
        );
        if (afterWork.outcome) return afterWork.outcome;

        if (outcome.state === "checkpoint") {
          return {
            kind: "continue",
            delayMs: 50,
            detail: "checkpoint",
          };
        }
        clearDrainAdmittedFlag(host, drainAdmittedToken);
        if (outcome.state === "daylight") {
          const quietEnd = quietHoursEnd();
          return {
            kind: "wait",
            cause: "quiet_hours",
            retryAtMs: quietEnd ? quietEnd.getTime() : Date.now() + 60_000,
            detail: "daylight",
          };
        }
        if (outcome.state === "waiting") {
          return {
            kind: "wait",
            cause: "in_flight",
            retryAtMs: outcome.at,
            detail: "waiting",
          };
        }

        // outcome.state === "idle" while Run is still running.
        await requestHostedTurnRetirement(db, host.meta.memberRequested);
        if (collectQueuedEvents(host, null).length > 0) {
          return {
            kind: "continue",
            delayMs: 50,
            detail: "queued_events_pending",
          };
        }
        const latest = afterWork.row;
        if (
          latest?.purpose === "photo_inventory" &&
          latest.liveProgress?.awaitingApproval === true &&
          latest.dispatchEventId !== null &&
          latest.liveProgress.generation === latest.dispatchEventId
        ) {
          return {
            kind: "paused",
            retryAtMs: null,
            detail: "awaiting_photo_review",
          };
        }
        return {
          kind: "paused",
          retryAtMs: Date.now() + SETTLEMENT_PENDING_BACKSTOP_MS,
          detail: "settlement_pending",
        };
      } catch (error) {
        await Promise.allSettled(pending);
        if (
          error instanceof ClaimLapsedError ||
          error instanceof WorkSupersededError
        ) {
          const rechecked = await inspectRunStopOrPark(
            db,
            host,
            runId,
            priority,
            drainAdmittedToken,
          );
          if (rechecked.outcome) return rechecked.outcome;
          if (rechecked.row?.dispatchEventId !== generation) {
            return {
              kind: "continue",
              delayMs: 50,
              detail: "generation_rotated",
            };
          }
        }
        if (
          !isTransientDatabaseError(error) &&
          host.meta.attempts + 1 >= MAX_COORDINATOR_ATTEMPTS
        ) {
          const message =
            error instanceof Error ? error.message : String(error);
          const neonTerminalConfirmed = await failExhaustedCoordinatorRun(
            db,
            runId,
            generation,
            message,
          );
          return {
            kind: "terminal",
            status: "failed",
            error: message,
            neonTerminalConfirmed,
          };
        }
        throw error;
      }
    });
  } finally {
    if (slotAcquired && machinery) {
      await retryDoCall(
        () => machinery.releaseCoordinatorSlot(host.meta.runId),
        { maxAttempts: 2 },
      ).catch(() => {
        // SILENT: Best-effort slot release; 180s lease expires automatically on crash.
      });
    }
  }
}
