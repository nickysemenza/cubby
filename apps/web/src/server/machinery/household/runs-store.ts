import type { ActiveRunSummary } from "@cubby/schemas/provider-gate";
import { desc, eq, inArray, isNotNull, isNull, lte, or } from "drizzle-orm";

import { quietHoursEndAt } from "~/server/machinery/provider-gate/policy";
import { STALE_RUN_CHECK_INTERVAL_MS } from "~/server/machinery/schedule-descriptors";

import {
  HOT_FINISHED_RUN_LIMIT,
  SCHEDULE_STATE_ROW_ID,
  STALE_RUN_GRACE_MS,
  toActiveRunSummary,
  type HouseholdStoreDeps,
} from "./household-helpers";
import type { CoordinatorSlotResult } from "./rpc";
import { activeRuns, coordinatorSlots, scheduleState } from "./sql-schema";

/** Hot cache of active/recent Run actors, coordinator concurrency slots, and stale-run checks. */
export class HouseholdRunsStore {
  constructor(
    private readonly deps: HouseholdStoreDeps,
    private readonly ensureScheduleStateRow: () => Promise<
      typeof scheduleState.$inferSelect
    >,
  ) {}

  async upsertRun(summary: ActiveRunSummary): Promise<void> {
    await this.deps.ensureInitialized();
    const updatedAtMs = Date.parse(summary.updatedAt) || Date.now();
    const retryAtMs = summary.retryAt ? Date.parse(summary.retryAt) : null;
    const finishedAtMs = summary.finishedAt
      ? Date.parse(summary.finishedAt)
      : null;

    await this.deps.db
      .insert(activeRuns)
      .values({
        runId: summary.runId,
        shortcode: summary.shortcode,
        purpose: summary.purpose,
        status: summary.status,
        waitingCause: summary.waitingCause,
        waitingGateKey: summary.waitingGateKey,
        waitingDetail: summary.waitingDetail,
        retryAtMs: Number.isFinite(retryAtMs) ? retryAtMs : null,
        yieldedToDaylight: summary.yieldedToDaylight ? 1 : 0,
        updatedAtMs,
        finishedAtMs: Number.isFinite(finishedAtMs) ? finishedAtMs : null,
      })
      .onConflictDoUpdate({
        target: activeRuns.runId,
        set: {
          shortcode: summary.shortcode,
          purpose: summary.purpose,
          status: summary.status,
          waitingCause: summary.waitingCause,
          waitingGateKey: summary.waitingGateKey,
          waitingDetail: summary.waitingDetail,
          retryAtMs: Number.isFinite(retryAtMs) ? retryAtMs : null,
          yieldedToDaylight: summary.yieldedToDaylight ? 1 : 0,
          updatedAtMs,
          finishedAtMs: Number.isFinite(finishedAtMs) ? finishedAtMs : null,
        },
      });
    await this.deps.publishChange(summary.shortcode);
  }

  async finishRun(summary: ActiveRunSummary): Promise<void> {
    const finishedAt = summary.finishedAt ?? new Date().toISOString();
    await this.upsertRun({ ...summary, finishedAt });
    const finished = await this.deps.db
      .select({ runId: activeRuns.runId })
      .from(activeRuns)
      .where(isNotNull(activeRuns.finishedAtMs))
      .orderBy(desc(activeRuns.finishedAtMs), desc(activeRuns.updatedAtMs));
    if (finished.length > HOT_FINISHED_RUN_LIMIT) {
      const toPrune = finished
        .slice(HOT_FINISHED_RUN_LIMIT)
        .map((row) => row.runId);
      await this.deps.db
        .delete(activeRuns)
        .where(inArray(activeRuns.runId, toPrune));
    }
  }

  async getRun(runIdOrShortcode: string): Promise<ActiveRunSummary | null> {
    await this.deps.ensureInitialized();
    const [row] = await this.deps.db
      .select()
      .from(activeRuns)
      .where(
        or(
          eq(activeRuns.runId, runIdOrShortcode),
          eq(activeRuns.shortcode, runIdOrShortcode),
        ),
      )
      .limit(1);
    return row ? toActiveRunSummary(row) : null;
  }

  async listRuns(
    options: { includeFinished?: boolean; limit?: number } = {},
  ): Promise<ActiveRunSummary[]> {
    await this.deps.ensureInitialized();
    const includeFinished = options.includeFinished ?? true;
    const limit = Math.max(1, Math.min(201, options.limit ?? 100));
    const rows = includeFinished
      ? await this.deps.db
          .select()
          .from(activeRuns)
          .orderBy(desc(activeRuns.updatedAtMs))
          .limit(limit)
      : await this.deps.db
          .select()
          .from(activeRuns)
          .where(isNull(activeRuns.finishedAtMs))
          .orderBy(desc(activeRuns.updatedAtMs))
          .limit(limit);
    return rows.map(toActiveRunSummary);
  }

  async acquireCoordinatorSlot(
    runId: string,
    options?: { maxSlots?: number; leaseMs?: number; now?: number },
  ): Promise<CoordinatorSlotResult> {
    await this.deps.ensureInitialized();
    const now = options?.now ?? Date.now();
    const maxSlots = Math.max(1, options?.maxSlots ?? 4);
    const leaseMs = Math.max(15_000, options?.leaseMs ?? 180_000);
    const expiresAtMs = now + leaseMs;

    await this.deps.db
      .delete(coordinatorSlots)
      .where(lte(coordinatorSlots.expiresAtMs, now));

    const current = await this.deps.db.select().from(coordinatorSlots);
    const alreadyHeld = current.some((slot) => slot.runId === runId);
    if (!alreadyHeld && current.length >= maxSlots) {
      const earliestExpiry = current.reduce(
        (earliest, slot) => Math.min(earliest, slot.expiresAtMs),
        expiresAtMs,
      );
      return {
        ok: false,
        retryAtMs: Math.min(earliestExpiry, now + 15_000),
        activeCount: current.length,
      };
    }

    await this.deps.db
      .insert(coordinatorSlots)
      .values({
        runId,
        expiresAtMs,
        acquiredAtMs: now,
      })
      .onConflictDoUpdate({
        target: coordinatorSlots.runId,
        set: {
          expiresAtMs,
          acquiredAtMs: now,
        },
      });
    return { ok: true, expiresAtMs };
  }

  async releaseCoordinatorSlot(runId: string): Promise<void> {
    await this.deps.ensureInitialized();
    await this.deps.db
      .delete(coordinatorSlots)
      .where(eq(coordinatorSlots.runId, runId));
  }

  async checkStaleRuns(now: number): Promise<number> {
    if (quietHoursEndAt(now) !== null) return 0;
    const sched = await this.ensureScheduleStateRow();
    if (
      sched.lastStaleRunCheckMs !== null &&
      now - sched.lastStaleRunCheckMs < STALE_RUN_CHECK_INTERVAL_MS
    ) {
      return 0;
    }
    await this.deps.db
      .update(scheduleState)
      .set({ lastStaleRunCheckMs: now })
      .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID));

    const active = await this.deps.db
      .select()
      .from(activeRuns)
      .where(isNull(activeRuns.finishedAtMs));
    const cutoff = now - STALE_RUN_GRACE_MS;
    const stale = active.filter((run) => {
      if (
        run.status === "running" &&
        run.waitingCause === null &&
        run.updatedAtMs <= cutoff
      ) {
        return true;
      }
      if (
        run.status === "waiting" &&
        run.retryAtMs !== null &&
        run.retryAtMs <= cutoff
      ) {
        return true;
      }
      return false;
    });
    const env = this.deps.getEnv();
    if (!stale.length || !env.RUN) return 0;
    const results = await Promise.allSettled(
      stale.map(async (run) => {
        const stub = env.RUN.getByName(run.runId);
        if (typeof stub.state === "function") {
          const actorState = await stub.state();
          if (actorState.status === "empty") {
            // Actor already deleted itself without landing finishRun; prune the ghost entry
            // so the 15-minute watchdog stops pinging a nonexistent RunDO.
            await this.finishRun({
              ...toActiveRunSummary(run),
              status: "completed",
              waitingCause: null,
              waitingGateKey: null,
              waitingDetail: null,
              retryAt: null,
              yieldedToDaylight: false,
              updatedAt: new Date(now).toISOString(),
              finishedAt: new Date(now).toISOString(),
            });
            return false;
          }
        }
        await stub.wake("watchdog");
        return true;
      }),
    );
    return results.filter(
      (r): r is PromiseFulfilledResult<boolean> =>
        r.status === "fulfilled" && r.value,
    ).length;
  }
}
