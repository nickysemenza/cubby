import type { MachineryDirtyStatus } from "@cubby/schemas/provider-gate";
import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  WAKE_RECOVERY_BATCH_SIZE,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { createLogger } from "@cubby/worker-tracing";
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import { z } from "zod";

import { quietHoursEndAt } from "~/server/machinery/provider-gate/policy";

import {
  DIRTY_ROW_ID,
  minNonNull,
  nextDaytimeSlotMs,
  RECOVERY_GRACE_MS,
  RECOVERY_MAX_BACKOFF_MS,
  toIso,
  type HouseholdStoreDeps,
} from "./household-helpers";
import { kernelWakeOfferWins, type KernelWakeMarker } from "./kernel-wake";
import type {
  ArmWakeRecoveryInput,
  MarkDirtyDrainedInput,
  NotifyDirtyInput,
  OfferKernelWakeInput,
} from "./rpc";
import { dirtySignal, wakeRecovery } from "./sql-schema";

const log = createLogger("household-machinery.do");

/** Dirty-signal state machine, pending kernel wake coalescing, and wake-recovery replays. */
export class HouseholdDirtyWakeStore {
  constructor(private readonly deps: HouseholdStoreDeps) {}

  async ensureDirtyRow() {
    await this.deps.ensureInitialized();
    const existing = await this.deps.db
      .select()
      .from(dirtySignal)
      .where(eq(dirtySignal.id, DIRTY_ROW_ID))
      .limit(1);
    if (existing[0]) return existing[0];
    const initial: typeof dirtySignal.$inferSelect = {
      id: DIRTY_ROW_ID,
      neonHasDirty: 0,
      dirtySeq: 0,
      immediateDirtySeq: 0,
      routineDirtySeq: 0,
      lastNotifiedAtMs: null,
      lastDrainedAtMs: null,
      immediateDirty: 0,
      routineDirty: 0,
      nextImmediateWakeAtMs: null,
      nextRoutineWakeAtMs: null,
      pendingWakeAtMs: null,
      pendingWakeToken: null,
    };
    await this.deps.db
      .insert(dirtySignal)
      .values(initial)
      .onConflictDoNothing({ target: dirtySignal.id });
    return initial;
  }

  async notifyDirty(
    input?: number | NotifyDirtyInput,
  ): Promise<MachineryDirtyStatus> {
    const opts = typeof input === "number" ? { now: input } : (input ?? {});
    const now = opts.now ?? Date.now();
    const routine = opts.routine === true;
    await this.ensureDirtyRow();
    const lastDrainedAt = this.deps.storage.transactionSync(() => {
      const [current] = this.deps.db
        .select()
        .from(dirtySignal)
        .where(eq(dirtySignal.id, DIRTY_ROW_ID))
        .all();
      if (!current) {
        throw new Error("dirty_signal singleton row missing");
      }
      const nextSeq = current.dirtySeq + 1;
      this.deps.db
        .update(dirtySignal)
        .set({
          neonHasDirty: 1,
          dirtySeq: nextSeq,
          lastNotifiedAtMs: now,
          ...(routine
            ? { routineDirty: 1, routineDirtySeq: nextSeq }
            : { immediateDirty: 1, immediateDirtySeq: nextSeq }),
        })
        .where(eq(dirtySignal.id, DIRTY_ROW_ID))
        .run();
      return toIso(current.lastDrainedAtMs);
    });
    await this.deps.rearmAlarm(now);
    return {
      neonHasDirty: true,
      lastNotifiedAt: new Date(now).toISOString(),
      lastDrainedAt,
    };
  }

  async markRoutineDirtyBackstop(now: number): Promise<void> {
    await this.ensureDirtyRow();
    this.deps.storage.transactionSync(() => {
      const [current] = this.deps.db
        .select()
        .from(dirtySignal)
        .where(eq(dirtySignal.id, DIRTY_ROW_ID))
        .all();
      if (!current) return;
      const nextSeq = current.dirtySeq + 1;
      this.deps.db
        .update(dirtySignal)
        .set({
          routineDirty: 1,
          routineDirtySeq: nextSeq,
          neonHasDirty: 1,
          dirtySeq: nextSeq,
          lastNotifiedAtMs: now,
        })
        .where(eq(dirtySignal.id, DIRTY_ROW_ID))
        .run();
    });
  }

  clearDispatchedDirty(
    dirty: typeof dirtySignal.$inferSelect,
    now: number,
    immediateDirtyDue: boolean,
    routineDirtyDue: boolean,
  ): void {
    this.deps.storage.transactionSync(() => {
      const [live] = this.deps.db
        .select()
        .from(dirtySignal)
        .where(eq(dirtySignal.id, DIRTY_ROW_ID))
        .all();
      if (!live) return;
      const clearFields: Partial<typeof dirtySignal.$inferInsert> = {};
      if (immediateDirtyDue) {
        if (
          dirty.immediateDirty !== 0 &&
          live.immediateDirty !== 0 &&
          live.immediateDirtySeq === dirty.immediateDirtySeq
        ) {
          clearFields.immediateDirty = 0;
        }
        if (
          dirty.nextImmediateWakeAtMs !== null &&
          dirty.nextImmediateWakeAtMs <= now &&
          live.nextImmediateWakeAtMs === dirty.nextImmediateWakeAtMs
        ) {
          clearFields.nextImmediateWakeAtMs = null;
        }
      }
      if (routineDirtyDue) {
        if (
          dirty.routineDirty !== 0 &&
          live.routineDirty !== 0 &&
          live.routineDirtySeq === dirty.routineDirtySeq
        ) {
          clearFields.routineDirty = 0;
        }
        if (
          dirty.nextRoutineWakeAtMs !== null &&
          dirty.nextRoutineWakeAtMs <= now &&
          live.nextRoutineWakeAtMs === dirty.nextRoutineWakeAtMs
        ) {
          clearFields.nextRoutineWakeAtMs = null;
        }
      }
      if (Object.keys(clearFields).length > 0) {
        this.deps.db
          .update(dirtySignal)
          .set(clearFields)
          .where(eq(dirtySignal.id, DIRTY_ROW_ID))
          .run();
      }
    });
  }

  async markDirtyDrained(
    input?: number | MarkDirtyDrainedInput,
  ): Promise<MachineryDirtyStatus> {
    const opts = typeof input === "number" ? { now: input } : (input ?? {});
    const now = opts.now ?? Date.now();
    const drainStartedAtMs = opts.drainStartedAtMs ?? now;
    const exhausted = opts.exhausted === true;
    const incomingNextImmediate = opts.nextImmediateAtMs ?? null;
    const incomingNextRoutine = opts.nextRoutineAtMs ?? null;
    const routineDrained =
      opts.routineDrained ??
      (quietHoursEndAt(drainStartedAtMs) === null &&
        quietHoursEndAt(now) === null);

    await this.ensureDirtyRow();
    const settled = this.deps.storage.transactionSync(() => {
      const [current] = this.deps.db
        .select()
        .from(dirtySignal)
        .where(eq(dirtySignal.id, DIRTY_ROW_ID))
        .all();
      if (!current) {
        throw new Error("dirty_signal singleton row missing");
      }
      // Prefer the DO-local monotonic sequence when present to avoid Worker-vs-DO clock skew.
      // Without dirtySeq, treat a drain that started before a newer notify or settled drain as stale.
      const stale =
        opts.dirtySeq !== undefined
          ? current.dirtySeq > opts.dirtySeq
          : (current.lastNotifiedAtMs ?? 0) > drainStartedAtMs ||
            (current.lastDrainedAtMs ?? 0) > drainStartedAtMs;
      const preserveRoutine = stale || !routineDrained;

      const immediateDirty =
        exhausted || (stale && current.immediateDirty !== 0) ? 1 : 0;
      const routineDirty =
        preserveRoutine && current.routineDirty !== 0 ? 1 : 0;

      // Never let a stale or quiet-hours consumer wipe wakes written by a newer or
      // routine-eligible drain; merge conservatively to the earliest deadline instead.
      const nextImmediateWakeAtMs = stale
        ? minNonNull(current.nextImmediateWakeAtMs, incomingNextImmediate)
        : incomingNextImmediate;
      const nextRoutineWakeAtMs = preserveRoutine
        ? minNonNull(current.nextRoutineWakeAtMs, incomingNextRoutine)
        : incomingNextRoutine;

      const immediateWakeTightened =
        nextImmediateWakeAtMs !== null &&
        nextImmediateWakeAtMs !== current.nextImmediateWakeAtMs;
      const routineWakeTightened =
        nextRoutineWakeAtMs !== null &&
        nextRoutineWakeAtMs !== current.nextRoutineWakeAtMs;
      const bumpsSeq =
        exhausted || immediateWakeTightened || routineWakeTightened;
      const nextDirtySeq = bumpsSeq ? current.dirtySeq + 1 : current.dirtySeq;
      const nextImmediateDirtySeq = exhausted
        ? nextDirtySeq
        : current.immediateDirtySeq;

      const hasRemaining =
        immediateDirty !== 0 ||
        routineDirty !== 0 ||
        nextImmediateWakeAtMs !== null ||
        nextRoutineWakeAtMs !== null;

      // Only advance lastDrainedAtMs on a fresh drain or when recording/tightening a wake,
      // so a delayed stale completion cannot push the fallback watermark past an in-flight drain.
      const nextLastDrainedAtMs =
        !stale || bumpsSeq
          ? Math.max(current.lastDrainedAtMs ?? 0, now)
          : current.lastDrainedAtMs;

      this.deps.db
        .update(dirtySignal)
        .set({
          neonHasDirty: hasRemaining ? 1 : 0,
          lastDrainedAtMs: nextLastDrainedAtMs,
          immediateDirty,
          routineDirty,
          dirtySeq: nextDirtySeq,
          immediateDirtySeq: nextImmediateDirtySeq,
          nextImmediateWakeAtMs,
          nextRoutineWakeAtMs,
        })
        .where(eq(dirtySignal.id, DIRTY_ROW_ID))
        .run();

      return {
        neonHasDirty: hasRemaining,
        lastNotifiedAt: toIso(current.lastNotifiedAtMs),
        lastDrainedAt: toIso(nextLastDrainedAtMs),
      };
    });

    await this.deps.rearmAlarm(now);
    return settled;
  }

  async dirtyStatus(): Promise<MachineryDirtyStatus> {
    const row = await this.ensureDirtyRow();
    return {
      neonHasDirty: row.neonHasDirty !== 0,
      lastNotifiedAt: toIso(row.lastNotifiedAtMs),
      lastDrainedAt: toIso(row.lastDrainedAtMs),
    };
  }

  private async retainRecovery(
    input: ArmWakeRecoveryInput,
    now = Date.now(),
  ): Promise<void> {
    const atMs = input.at ? Date.parse(input.at) : null;
    const nextAttemptAtMs = Math.max(
      now + RECOVERY_GRACE_MS,
      atMs !== null ? atMs + RECOVERY_GRACE_MS : 0,
    );
    await this.deps.db
      .insert(wakeRecovery)
      .values({
        token: input.token,
        admitted: input.admitted ? 1 : 0,
        atMs,
        ring: input.ring ? 1 : 0,
        nextAttemptAtMs,
        attempts: 0,
        replayBatchId: null,
        replayClaimed: 0,
      })
      .onConflictDoNothing({ target: wakeRecovery.token });
  }

  async armWakeRecovery(input: ArmWakeRecoveryInput): Promise<void> {
    await this.deps.ensureInitialized();
    const wake: ArmWakeRecoveryInput = {
      token: z.uuid().parse(input.token),
      ...(input.admitted && { admitted: true as const }),
      at: input.at === null ? null : z.iso.datetime().parse(input.at),
      ...(z.literal(true).optional().parse(input.ring) && {
        ring: true as const,
      }),
    };
    const now = Date.now();
    await this.retainRecovery(wake, now);
    await this.deps.rearmAlarm(now);
  }

  async offerKernelWake(input: OfferKernelWakeInput): Promise<string | null> {
    const at = z.iso.datetime().parse(input.at);
    const arm = input.arm && {
      token: z.uuid().parse(input.arm.token),
      ...(input.arm.admitted && { admitted: true as const }),
    };
    const now = Date.now();
    const dirty = await this.ensureDirtyRow();
    const existing: KernelWakeMarker | undefined =
      dirty.pendingWakeAtMs !== null
        ? {
            at: new Date(dirty.pendingWakeAtMs).toISOString(),
            ...(dirty.pendingWakeToken
              ? { token: dirty.pendingWakeToken }
              : {}),
          }
        : undefined;
    if (
      !kernelWakeOfferWins(
        existing,
        { at, ...(arm && { token: arm.token }) },
        now,
      )
    ) {
      return null;
    }
    await this.deps.db
      .update(dirtySignal)
      .set({
        pendingWakeAtMs: Date.parse(at),
        pendingWakeToken: arm?.token ?? null,
      })
      .where(eq(dirtySignal.id, DIRTY_ROW_ID));
    if (arm) {
      await this.retainRecovery({ ...arm, at }, now);
      await this.deps.rearmAlarm(now);
    }
    return at;
  }

  async clearKernelWake(delivered: readonly string[]): Promise<void> {
    if (!delivered.length) return;
    const dirty = await this.ensureDirtyRow();
    if (dirty.pendingWakeAtMs === null) return;
    const pendingIso = new Date(dirty.pendingWakeAtMs).toISOString();
    const matches = delivered.some(
      (ts) => ts === pendingIso || Date.parse(ts) === dirty.pendingWakeAtMs,
    );
    if (!matches) return;
    await this.deps.db
      .update(dirtySignal)
      .set({ pendingWakeAtMs: null, pendingWakeToken: null })
      .where(eq(dirtySignal.id, DIRTY_ROW_ID));
  }

  async hasPendingWakeRecovery(token: string): Promise<boolean> {
    await this.deps.ensureInitialized();
    const [row] = await this.deps.db
      .select({ token: wakeRecovery.token })
      .from(wakeRecovery)
      .where(eq(wakeRecovery.token, token))
      .limit(1);
    return Boolean(row);
  }

  async claimWakeRecoveryBatch(
    id: string,
    tokens: readonly string[],
  ): Promise<string[]> {
    await this.deps.ensureInitialized();
    const unique = [...new Set(tokens)];
    if (!unique.length) return [];
    return this.deps.storage.transactionSync(() => {
      const rows = this.deps.db
        .select({ token: wakeRecovery.token })
        .from(wakeRecovery)
        .where(
          and(
            inArray(wakeRecovery.token, unique),
            eq(wakeRecovery.replayBatchId, id),
            eq(wakeRecovery.replayClaimed, 0),
          ),
        )
        .all();
      if (!rows.length) return [];
      const claimedTokens = rows.map((row) => row.token);
      this.deps.db
        .update(wakeRecovery)
        .set({ replayClaimed: 1 })
        .where(
          and(
            inArray(wakeRecovery.token, claimedTokens),
            eq(wakeRecovery.replayBatchId, id),
            eq(wakeRecovery.replayClaimed, 0),
          ),
        )
        .run();
      return claimedTokens;
    });
  }

  async ackWakeRecovery(
    tokens: readonly string[],
    batchId?: string,
  ): Promise<void> {
    await this.deps.ensureInitialized();
    const unique = [...new Set(tokens)];
    if (!unique.length) return;
    await this.deps.db
      .delete(wakeRecovery)
      .where(
        batchId
          ? and(
              inArray(wakeRecovery.token, unique),
              eq(wakeRecovery.replayBatchId, batchId),
            )
          : inArray(wakeRecovery.token, unique),
      );
    await this.deps.rearmAlarm();
  }

  async replayDueWakeRecoveries(now: number): Promise<boolean> {
    const due = await this.deps.db
      .select()
      .from(wakeRecovery)
      .where(lte(wakeRecovery.nextAttemptAtMs, now))
      .orderBy(asc(wakeRecovery.nextAttemptAtMs))
      .limit(WAKE_RECOVERY_BATCH_SIZE);
    if (!due.length) return false;

    const inQuiet = quietHoursEndAt(now) !== null;
    const ready: (typeof wakeRecovery.$inferSelect)[] = [];
    for (const wake of due) {
      if (
        wake.attempts >= 4 ||
        (wake.admitted === 0 && wake.ring === 0 && inQuiet)
      ) {
        const deferredAt = nextDaytimeSlotMs(now);
        await this.deps.db
          .update(wakeRecovery)
          .set({
            nextAttemptAtMs: deferredAt,
            attempts: 0,
            replayBatchId: null,
            replayClaimed: 0,
          })
          .where(eq(wakeRecovery.token, wake.token));
        continue;
      }
      ready.push(wake);
    }
    if (!ready.length) return false;

    const batchId = crypto.randomUUID();
    for (const wake of ready) {
      const delay = Math.min(
        RECOVERY_MAX_BACKOFF_MS,
        RECOVERY_GRACE_MS * 2 ** Math.min(wake.attempts, 3),
      );
      await this.deps.db
        .update(wakeRecovery)
        .set({
          attempts: wake.attempts + 1,
          nextAttemptAtMs: now + delay,
          replayBatchId: batchId,
          replayClaimed: 0,
        })
        .where(eq(wakeRecovery.token, wake.token));
    }

    const env = this.deps.getEnv();
    if (!env.BACKGROUND_QUEUE) return false;
    try {
      await env.BACKGROUND_QUEUE.sendBatch([
        {
          body: {
            version: BACKGROUND_TASK_MESSAGE_VERSION,
            queueType: "background",
            ...(ready.every((w) => w.admitted === 0 && w.ring === 0)
              ? { routine: true as const }
              : {}),
            recoveryBatch: {
              id: batchId,
              wakes: ready.map((w) => ({
                token: w.token,
                ...(w.atMs !== null && w.ring === 0
                  ? { at: new Date(w.atMs).toISOString() }
                  : {}),
                ...(w.ring !== 0 ? { ring: true as const } : {}),
              })),
            },
          } satisfies BackgroundTaskMessageInput,
        },
      ]);
      return true;
    } catch (error) {
      log.error("wake_recovery_replay_enqueue_failed", {
        count: ready.length,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}
