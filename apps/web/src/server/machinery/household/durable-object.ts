import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  kernelWaitCause,
  type KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import {
  activeRunStatus,
  type ActiveRunSummary,
  type MachineryDirtyStatus,
} from "@cubby/schemas/provider-gate";
import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { createLogger } from "@cubby/worker-tracing";
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  min,
  or,
} from "drizzle-orm";
import {
  drizzle,
  type DrizzleSqliteDODatabase,
} from "drizzle-orm/durable-sqlite";

import { admissionClockOffset, quietHoursEnd } from "~/lib/household-date";
import { SqlDurableObject } from "~/server/durable-sql-object";

import { initializeHouseholdMachinery } from "./initialization";
import type {
  CoordinatorSlotResult,
  HouseholdMachineryRpc,
  ScheduledPassEntry,
} from "./rpc";
import {
  activeRuns,
  coordinatorSlots,
  dirtySignal,
  scheduledPasses,
} from "./sql-schema";

const log = createLogger("household-machinery.do");
const HOT_FINISHED_RUN_LIMIT = 100;
const DIRTY_ROW_ID = 1;

function quietHoursEndAt(ms: number): number | null {
  const offset = admissionClockOffset();
  const end = quietHoursEnd(new Date(ms + offset));
  return end ? end.getTime() - offset : null;
}

function parseWaitCause(value: string | null): KernelWaitCause | null {
  if (!value) return null;
  const parsed = kernelWaitCause.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function toActiveRunSummary(
  row: typeof activeRuns.$inferSelect,
): ActiveRunSummary {
  const parsedStatus = activeRunStatus.safeParse(row.status);
  return {
    runId: row.runId,
    shortcode: row.shortcode,
    purpose: row.purpose,
    status: parsedStatus.success ? parsedStatus.data : "running",
    waitingCause: parseWaitCause(row.waitingCause),
    waitingGateKey: row.waitingGateKey,
    waitingDetail: row.waitingDetail,
    retryAt:
      row.retryAtMs !== null ? new Date(row.retryAtMs).toISOString() : null,
    yieldedToDaylight: row.yieldedToDaylight !== 0,
    updatedAt: new Date(row.updatedAtMs).toISOString(),
    finishedAt:
      row.finishedAtMs !== null
        ? new Date(row.finishedAtMs).toISOString()
        : null,
  };
}

export class HouseholdMachineryDurableObject
  extends SqlDurableObject
  implements HouseholdMachineryRpc
{
  private readonly db: DrizzleSqliteDODatabase;
  private initialized?: Promise<void>;
  private enqueueFailures = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { paramsInErrors: true });
  }

  private ensureInitialized() {
    this.initialized ??= this.ctx.blockConcurrencyWhile(() =>
      initializeHouseholdMachinery(this.ctx.storage),
    );
    return this.initialized;
  }

  private async ensureDirtyRow() {
    await this.ensureInitialized();
    const existing = await this.db
      .select()
      .from(dirtySignal)
      .where(eq(dirtySignal.id, DIRTY_ROW_ID))
      .limit(1);
    if (existing[0]) return existing[0];
    const initial: typeof dirtySignal.$inferSelect = {
      id: DIRTY_ROW_ID,
      neonHasDirty: 0,
      lastNotifiedAtMs: null,
      lastDrainedAtMs: null,
    };
    await this.db
      .insert(dirtySignal)
      .values(initial)
      .onConflictDoNothing({ target: dirtySignal.id });
    return initial;
  }

  private async publishChange(shortcode: string | null) {
    try {
      await this.env.DB_FRESHNESS?.getByName("household").publishChanges({
        machinery: null,
        ...(shortcode ? { run: [shortcode] } : {}),
      });
    } catch (error) {
      log.warn("machinery_doorbell_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async rearmAlarm(now = Date.now(), minDelayMs = 1_000) {
    await this.ensureInitialized();
    const [earliestPass] = await this.db
      .select({ earliest: min(scheduledPasses.nextDueAtMs) })
      .from(scheduledPasses)
      .where(isNotNull(scheduledPasses.nextDueAtMs));

    const nextAt = earliestPass?.earliest ?? null;
    if (nextAt === null) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const quietEnd = quietHoursEndAt(Math.max(nextAt, now));
    const scheduled = quietEnd !== null ? Math.max(nextAt, quietEnd) : nextAt;
    await this.ctx.storage.setAlarm(Math.max(scheduled, now + minDelayMs));
  }

  protected override onOperatorWrite() {
    return this.rearmAlarm();
  }

  async upsertRun(summary: ActiveRunSummary): Promise<void> {
    await this.ensureInitialized();
    const updatedAtMs = Date.parse(summary.updatedAt) || Date.now();
    const retryAtMs = summary.retryAt ? Date.parse(summary.retryAt) : null;
    const finishedAtMs = summary.finishedAt
      ? Date.parse(summary.finishedAt)
      : null;

    await this.db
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
    await this.publishChange(summary.shortcode);
  }

  async finishRun(summary: ActiveRunSummary): Promise<void> {
    const finishedAt = summary.finishedAt ?? new Date().toISOString();
    await this.upsertRun({ ...summary, finishedAt });
    const finished = await this.db
      .select({ runId: activeRuns.runId })
      .from(activeRuns)
      .where(isNotNull(activeRuns.finishedAtMs))
      .orderBy(desc(activeRuns.finishedAtMs), desc(activeRuns.updatedAtMs));
    if (finished.length > HOT_FINISHED_RUN_LIMIT) {
      const toPrune = finished
        .slice(HOT_FINISHED_RUN_LIMIT)
        .map((row) => row.runId);
      await this.db
        .delete(activeRuns)
        .where(inArray(activeRuns.runId, toPrune));
    }
  }

  async getRun(runIdOrShortcode: string): Promise<ActiveRunSummary | null> {
    await this.ensureInitialized();
    const [row] = await this.db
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
    await this.ensureInitialized();
    const includeFinished = options.includeFinished ?? true;
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    const rows = includeFinished
      ? await this.db
          .select()
          .from(activeRuns)
          .orderBy(desc(activeRuns.updatedAtMs))
          .limit(limit)
      : await this.db
          .select()
          .from(activeRuns)
          .where(isNull(activeRuns.finishedAtMs))
          .orderBy(desc(activeRuns.updatedAtMs))
          .limit(limit);
    return rows.map(toActiveRunSummary);
  }

  async notifyDirty(now = Date.now()): Promise<MachineryDirtyStatus> {
    const current = await this.ensureDirtyRow();
    await this.db
      .update(dirtySignal)
      .set({
        neonHasDirty: 1,
        lastNotifiedAtMs: now,
      })
      .where(eq(dirtySignal.id, DIRTY_ROW_ID));
    await this.rearmAlarm(now);
    return {
      neonHasDirty: true,
      lastNotifiedAt: new Date(now).toISOString(),
      lastDrainedAt:
        current.lastDrainedAtMs !== null
          ? new Date(current.lastDrainedAtMs).toISOString()
          : null,
    };
  }

  async markDirtyDrained(now = Date.now()): Promise<MachineryDirtyStatus> {
    const current = await this.ensureDirtyRow();
    await this.db
      .update(dirtySignal)
      .set({
        neonHasDirty: 0,
        lastDrainedAtMs: now,
      })
      .where(eq(dirtySignal.id, DIRTY_ROW_ID));
    await this.rearmAlarm(now);
    return {
      neonHasDirty: false,
      lastNotifiedAt:
        current.lastNotifiedAtMs !== null
          ? new Date(current.lastNotifiedAtMs).toISOString()
          : null,
      lastDrainedAt: new Date(now).toISOString(),
    };
  }

  async dirtyStatus(): Promise<MachineryDirtyStatus> {
    const row = await this.ensureDirtyRow();
    return {
      neonHasDirty: row.neonHasDirty !== 0,
      lastNotifiedAt:
        row.lastNotifiedAtMs !== null
          ? new Date(row.lastNotifiedAtMs).toISOString()
          : null,
      lastDrainedAt:
        row.lastDrainedAtMs !== null
          ? new Date(row.lastDrainedAtMs).toISOString()
          : null,
    };
  }

  async upsertScheduledPass(entry: {
    name: string;
    key: string;
    nextDueAtMs: number | null;
    waitCause?: KernelWaitCause | null;
    yieldedToDaylight?: boolean;
    cursor?: unknown;
  }): Promise<void> {
    await this.ensureInitialized();
    const now = Date.now();
    const cursorJson =
      entry.cursor === undefined ? null : JSON.stringify(entry.cursor);
    await this.db
      .insert(scheduledPasses)
      .values({
        name: entry.name,
        key: entry.key,
        nextDueAtMs: entry.nextDueAtMs,
        waitCause: entry.waitCause ?? null,
        yieldedToDaylight: entry.yieldedToDaylight ? 1 : 0,
        cursorJson,
        updatedAtMs: now,
      })
      .onConflictDoUpdate({
        target: [scheduledPasses.name, scheduledPasses.key],
        set: {
          nextDueAtMs: entry.nextDueAtMs,
          waitCause: entry.waitCause ?? null,
          yieldedToDaylight: entry.yieldedToDaylight ? 1 : 0,
          cursorJson,
          updatedAtMs: now,
        },
      });
    await this.rearmAlarm(now);
  }

  async listScheduledPasses(): Promise<ScheduledPassEntry[]> {
    await this.ensureInitialized();
    const rows = await this.db.select().from(scheduledPasses);
    return rows.map((row) => ({
      name: row.name,
      key: row.key,
      nextDueAt:
        row.nextDueAtMs !== null
          ? new Date(row.nextDueAtMs).toISOString()
          : null,
      waitCause: parseWaitCause(row.waitCause),
      yieldedToDaylight: row.yieldedToDaylight !== 0,
      cursor: row.cursorJson ? JSON.parse(row.cursorJson) : null,
      updatedAt: new Date(row.updatedAtMs).toISOString(),
    }));
  }

  async acquireCoordinatorSlot(
    runId: string,
    options?: { maxSlots?: number; leaseMs?: number; now?: number },
  ): Promise<CoordinatorSlotResult> {
    await this.ensureInitialized();
    const now = options?.now ?? Date.now();
    const maxSlots = Math.max(1, options?.maxSlots ?? 4);
    const leaseMs = Math.max(15_000, options?.leaseMs ?? 180_000);
    const expiresAtMs = now + leaseMs;

    await this.db
      .delete(coordinatorSlots)
      .where(lte(coordinatorSlots.expiresAtMs, now));

    const current = await this.db.select().from(coordinatorSlots);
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

    await this.db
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
    await this.ensureInitialized();
    await this.db
      .delete(coordinatorSlots)
      .where(eq(coordinatorSlots.runId, runId));
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    await this.ctx.storage.deleteAlarm();
    await this.ensureInitialized();
    if (quietHoursEndAt(now) !== null) {
      await this.rearmAlarm(now);
      return;
    }

    const duePasses = await this.db
      .select()
      .from(scheduledPasses)
      .where(lte(scheduledPasses.nextDueAtMs, now));

    let minDelayMs = 1_000;
    if (duePasses.length > 0) {
      const batch = duePasses.slice(0, 20);
      if (!this.env.BACKGROUND_QUEUE) {
        this.enqueueFailures++;
        minDelayMs = Math.min(
          300_000,
          5_000 * 2 ** Math.min(this.enqueueFailures - 1, 6),
        );
      } else {
        const message: BackgroundTaskMessageInput = {
          version: BACKGROUND_TASK_MESSAGE_VERSION,
          queueType: "background",
          wakePasses: batch.map((p) => ({ name: p.name, key: p.key })),
        };
        try {
          await this.env.BACKGROUND_QUEUE.sendBatch([{ body: message }]);
          this.enqueueFailures = 0;
          for (const p of batch) {
            if (p.nextDueAtMs === null) continue;
            await this.db
              .update(scheduledPasses)
              .set({ nextDueAtMs: null, updatedAtMs: now })
              .where(
                and(
                  eq(scheduledPasses.name, p.name),
                  eq(scheduledPasses.key, p.key),
                  eq(scheduledPasses.nextDueAtMs, p.nextDueAtMs),
                ),
              );
          }
        } catch (error) {
          this.enqueueFailures++;
          minDelayMs = Math.min(
            300_000,
            5_000 * 2 ** Math.min(this.enqueueFailures - 1, 6),
          );
          log.warn("machinery_alarm_enqueue_failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    await this.rearmAlarm(Date.now(), minDelayMs);
  }
}
