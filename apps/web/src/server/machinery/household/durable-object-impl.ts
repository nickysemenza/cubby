import type { DurableObjectState } from "@cloudflare/workers-types";
import type {
  ActiveRunSummary,
  MachineryDirtyStatus,
} from "@cubby/schemas/provider-gate";
import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  DISPATCH_PASS_BATCH_SIZE,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { createLogger } from "@cubby/worker-tracing";
import { and, eq, inArray, isNotNull, isNull, min, or } from "drizzle-orm";
import {
  drizzle,
  type DrizzleSqliteDODatabase,
} from "drizzle-orm/durable-sqlite";

import { quietHoursEndAt } from "~/server/machinery/provider-gate/policy";
import { STALE_RUN_CHECK_INTERVAL_MS } from "~/server/machinery/schedule-descriptors";

import { HouseholdDaytimeSchedule } from "./daytime-schedule";
import { HouseholdDirtyWakeStore } from "./dirty-wake-store";
import {
  CALENDAR_INVALIDATE_PASS,
  nextDaytimeHourSlotMs,
  nextDaytimeSlotMs,
  SCHEDULE_STATE_ROW_ID,
  type HouseholdMachineryLoaders,
  type HouseholdStoreDeps,
} from "./household-helpers";
import { initializeHouseholdMachinery } from "./initialization";
import { HouseholdPassScheduler } from "./pass-scheduler";
import type {
  ArmWakeRecoveryInput,
  CheckpointPassInput,
  CoordinatorSlotResult,
  DrainProgressState,
  HouseholdMachineryRpc,
  MarkDirtyDrainedInput,
  NotifyDirtyInput,
  OfferKernelWakeInput,
  ParkedCauseKind,
  PassHistoryEntry,
  ScheduledPassEntry,
  SchedulePassInput,
  SchedulePassResult,
  ScheduleStateSnapshot,
  SettlePassInput,
  SettlePassResult,
  StartDrainResult,
  WakePassesResult,
  WakePassTarget,
  WakeWaitingByCauseInput,
  WakeWaitingByCauseResult,
  WatchdogTickResult,
} from "./rpc";
import { HouseholdRunsStore } from "./runs-store";
import {
  activeRuns,
  scheduledPasses,
  scheduleState,
  wakeRecovery,
} from "./sql-schema";

export type { HouseholdMachineryLoaders } from "./household-helpers";

const log = createLogger("household-machinery.do");

/**
 * HouseholdMachineryDO orchestration facade: owns DO lifecycle, alarm
 * computation, and unified scheduler ticks, delegating storage/state logic
 * to focused domain stores (`runs-store`, `dirty-wake-store`,
 * `pass-scheduler`, `daytime-schedule`).
 */
export class HouseholdMachineryDurableObjectImpl implements HouseholdMachineryRpc {
  private readonly db: DrizzleSqliteDODatabase;
  private initialized?: Promise<void>;
  private enqueueFailures = 0;

  private readonly runs: HouseholdRunsStore;
  private readonly dirtyWake: HouseholdDirtyWakeStore;
  private readonly passes: HouseholdPassScheduler;
  private readonly daytime: HouseholdDaytimeSchedule;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly getEnv: () => Env,
    loaders: HouseholdMachineryLoaders,
  ) {
    this.db = drizzle(ctx.storage, { paramsInErrors: true });
    const deps: HouseholdStoreDeps = {
      db: this.db,
      storage: this.ctx.storage,
      getEnv: this.getEnv,
      loaders,
      ensureInitialized: () => this.ensureInitialized(),
      rearmAlarm: (now, minDelayMs, options) =>
        this.rearmAlarm(now, minDelayMs, options),
      publishChange: (shortcode) => this.publishChange(shortcode),
    };
    this.dirtyWake = new HouseholdDirtyWakeStore(deps);
    this.daytime = new HouseholdDaytimeSchedule(deps, {
      schedulePass: (input) => this.passes.schedulePass(input),
      wakeWaitingByCause: (input) => this.passes.wakeWaitingByCause(input),
      markRoutineDirtyBackstop: (now) =>
        this.dirtyWake.markRoutineDirtyBackstop(now),
      recordPassHistory: (name, startedAtMs, doneAtMs) =>
        this.passes.recordPassHistory(name, startedAtMs, doneAtMs),
    });
    this.passes = new HouseholdPassScheduler(deps, (passName, startedAtMs) =>
      this.daytime.clearCompletedParkedCause(passName, startedAtMs),
    );
    this.runs = new HouseholdRunsStore(deps, () =>
      this.daytime.ensureScheduleStateRow(),
    );
  }

  private get env(): Env {
    return this.getEnv();
  }

  private ensureInitialized() {
    this.initialized ??= this.ctx.blockConcurrencyWhile(() =>
      initializeHouseholdMachinery(this.ctx.storage),
    );
    return this.initialized;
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

  private async rearmAlarm(
    now = Date.now(),
    minDelayMs = 100,
    options: { includeDaytimeSlot?: boolean } = {},
  ): Promise<boolean> {
    await this.ensureInitialized();
    const dirty = await this.dirtyWake.ensureDirtyRow();
    const candidates: number[] = [];
    const addCandidate = (atMs: number | null | undefined, routine = false) => {
      if (atMs === null || atMs === undefined) return;
      if (!routine) {
        candidates.push(atMs);
        return;
      }
      const quietEnd = quietHoursEndAt(Math.max(atMs, now));
      candidates.push(quietEnd !== null ? Math.max(atMs, quietEnd) : atMs);
    };

    // 1. Dirty signal (Neon ScopeDirty / Ask / Drift)
    if (dirty.immediateDirty !== 0) addCandidate(now, false);
    addCandidate(dirty.nextImmediateWakeAtMs, false);
    if (dirty.routineDirty !== 0) addCandidate(now, true);
    addCandidate(dirty.nextRoutineWakeAtMs, true);

    // 2. Scheduled passes (due/waiting + running claim leases)
    const passes = await this.db
      .select({
        name: scheduledPasses.name,
        state: scheduledPasses.state,
        routine: scheduledPasses.routine,
        admittedAtMs: scheduledPasses.admittedAtMs,
        nextDueAtMs: scheduledPasses.nextDueAtMs,
        claimDeadlineMs: scheduledPasses.claimDeadlineMs,
      })
      .from(scheduledPasses)
      .where(
        or(
          and(
            inArray(scheduledPasses.state, ["due", "waiting"]),
            isNotNull(scheduledPasses.nextDueAtMs),
          ),
          and(
            eq(scheduledPasses.state, "running"),
            isNotNull(scheduledPasses.claimDeadlineMs),
          ),
        ),
      );
    const activeRunning = passes.filter(
      (pass) =>
        pass.state === "running" &&
        pass.claimDeadlineMs !== null &&
        pass.claimDeadlineMs > now,
    ).length;
    const atPassCapacity = activeRunning >= DISPATCH_PASS_BATCH_SIZE;
    for (const pass of passes) {
      if (pass.state === "running") {
        addCandidate(pass.claimDeadlineMs, false);
      } else if (pass.name === CALENDAR_INVALIDATE_PASS || !atPassCapacity) {
        const isRoutine = pass.routine !== 0 && pass.admittedAtMs === null;
        addCandidate(pass.nextDueAtMs, isRoutine);
      }
    }

    // 3. Pending wake_recovery replays
    const [earliestRecovery] = await this.db
      .select({ earliest: min(wakeRecovery.nextAttemptAtMs) })
      .from(wakeRecovery);
    addCandidate(earliestRecovery?.earliest ?? null, false);

    // 4. Stale-run daytime watchdog when active runs exist
    const [activeRun] = await this.db
      .select({ runId: activeRuns.runId })
      .from(activeRuns)
      .where(isNull(activeRuns.finishedAtMs))
      .limit(1);
    if (activeRun) {
      const sched = await this.daytime.ensureScheduleStateRow();
      const nextWatchdogAt =
        sched.lastStaleRunCheckMs !== null
          ? sched.lastStaleRunCheckMs + STALE_RUN_CHECK_INTERVAL_MS
          : now + STALE_RUN_CHECK_INTERVAL_MS;
      addCandidate(nextWatchdogAt, true);
    }

    // 5. Next 07:00 / 19:00 PT daytime slot and next daytime hourly Gmail slot
    if (options.includeDaytimeSlot) {
      addCandidate(nextDaytimeSlotMs(now), false);
      addCandidate(nextDaytimeHourSlotMs(now), false);
    } else {
      const [sched] = await this.db
        .select({ id: scheduleState.id })
        .from(scheduleState)
        .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID))
        .limit(1);
      if (sched) {
        addCandidate(nextDaytimeSlotMs(now), false);
        addCandidate(nextDaytimeHourSlotMs(now), false);
      }
    }

    if (candidates.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return false;
    }

    const earliest = candidates.reduce((a, b) => Math.min(a, b));
    await this.ctx.storage.setAlarm(Math.max(earliest, now + minDelayMs));
    return true;
  }

  async onOperatorWrite() {
    await this.rearmAlarm();
  }

  // --- Active Runs & Coordinator Slots ---

  upsertRun(summary: ActiveRunSummary): Promise<void> {
    return this.runs.upsertRun(summary);
  }

  finishRun(summary: ActiveRunSummary): Promise<void> {
    return this.runs.finishRun(summary);
  }

  getRun(runIdOrShortcode: string): Promise<ActiveRunSummary | null> {
    return this.runs.getRun(runIdOrShortcode);
  }

  listRuns(options?: {
    includeFinished?: boolean;
    limit?: number;
  }): Promise<ActiveRunSummary[]> {
    return this.runs.listRuns(options);
  }

  acquireCoordinatorSlot(
    runId: string,
    options?: { maxSlots?: number; leaseMs?: number; now?: number },
  ): Promise<CoordinatorSlotResult> {
    return this.runs.acquireCoordinatorSlot(runId, options);
  }

  releaseCoordinatorSlot(runId: string): Promise<void> {
    return this.runs.releaseCoordinatorSlot(runId);
  }

  // --- Dirty Signal & Wake Recovery ---

  notifyDirty(
    input?: number | NotifyDirtyInput,
  ): Promise<MachineryDirtyStatus> {
    return this.dirtyWake.notifyDirty(input);
  }

  markDirtyDrained(
    input?: number | MarkDirtyDrainedInput,
  ): Promise<MachineryDirtyStatus> {
    return this.dirtyWake.markDirtyDrained(input);
  }

  dirtyStatus(): Promise<MachineryDirtyStatus> {
    return this.dirtyWake.dirtyStatus();
  }

  armWakeRecovery(input: ArmWakeRecoveryInput): Promise<void> {
    return this.dirtyWake.armWakeRecovery(input);
  }

  offerKernelWake(input: OfferKernelWakeInput): Promise<string | null> {
    return this.dirtyWake.offerKernelWake(input);
  }

  clearKernelWake(delivered: readonly string[]): Promise<void> {
    return this.dirtyWake.clearKernelWake(delivered);
  }

  hasPendingWakeRecovery(token: string): Promise<boolean> {
    return this.dirtyWake.hasPendingWakeRecovery(token);
  }

  claimWakeRecoveryBatch(
    id: string,
    tokens: readonly string[],
  ): Promise<string[]> {
    return this.dirtyWake.claimWakeRecoveryBatch(id, tokens);
  }

  ackWakeRecovery(tokens: readonly string[], batchId?: string): Promise<void> {
    return this.dirtyWake.ackWakeRecovery(tokens, batchId);
  }

  // --- Scheduled Passes & Drain ---

  schedulePass(input: SchedulePassInput): Promise<SchedulePassResult> {
    return this.passes.schedulePass(input);
  }

  settlePass(input: SettlePassInput): Promise<SettlePassResult> {
    return this.passes.settlePass(input);
  }

  checkpointPass(input: CheckpointPassInput): Promise<{ ok: boolean }> {
    return this.passes.checkpointPass(input);
  }

  renewPassClaim(
    name: string,
    key: string,
    token: string,
    leaseMs?: number,
  ): Promise<{ ok: boolean; deadlineMs: number | null }> {
    return this.passes.renewPassClaim(name, key, token, leaseMs);
  }

  cancelPass(name: string, key: string): Promise<void> {
    return this.passes.cancelPass(name, key);
  }

  getScheduledPass(
    name: string,
    key?: string,
  ): Promise<ScheduledPassEntry | null> {
    return this.passes.getScheduledPass(name, key);
  }

  listScheduledPasses(): Promise<ScheduledPassEntry[]> {
    return this.passes.listScheduledPasses();
  }

  wakePasses(
    targets: readonly WakePassTarget[],
    options?: { member?: boolean; now?: number },
  ): Promise<WakePassesResult> {
    return this.passes.wakePasses(targets, options);
  }

  wakeWaitingByCause(
    input: WakeWaitingByCauseInput,
  ): Promise<WakeWaitingByCauseResult> {
    return this.passes.wakeWaitingByCause(input);
  }

  retryPass(
    name: string,
    key: string,
    now?: number,
  ): Promise<{ retried: boolean }> {
    return this.passes.retryPass(name, key, now);
  }

  promotePass(
    name: string,
    key: string,
    now?: number,
  ): Promise<{ promoted: boolean }> {
    return this.passes.promotePass(name, key, now);
  }

  drainProgress(): Promise<DrainProgressState | null> {
    return this.passes.drainProgress();
  }

  startDrain(now?: number): Promise<StartDrainResult> {
    return this.passes.startDrain(now);
  }

  passHistory(sinceMs?: number): Promise<PassHistoryEntry[]> {
    return this.passes.passHistory(sinceMs);
  }

  // --- Daytime Schedule State ---

  scheduleState(): Promise<ScheduleStateSnapshot> {
    return this.daytime.scheduleState();
  }

  noteParkedCause(kind: ParkedCauseKind, now?: number): Promise<void> {
    return this.daytime.noteParkedCause(kind, now);
  }

  // --- Unified Scheduler Tick (alarm & watchdogTick) ---

  private async runSchedulerTick(
    now: number,
    options: { includeDaytimeSlot?: boolean } = {},
  ): Promise<WatchdogTickResult> {
    await this.ensureInitialized();

    const { slotAdmitted, upkeepAdmittedDay } =
      await this.daytime.admitDaytimeSlot(now);
    const staleRunsWoken = await this.runs.checkStaleRuns(now);
    await this.passes.reapExpiredPassClaims(now);
    await this.daytime.runDueCalendarInvalidations(now);
    const replayed = await this.dirtyWake.replayDueWakeRecoveries(now);

    const inQuiet = quietHoursEndAt(now) !== null;
    const dirty = await this.dirtyWake.ensureDirtyRow();
    const immediateDirtyDue =
      dirty.immediateDirty !== 0 ||
      (dirty.nextImmediateWakeAtMs !== null &&
        dirty.nextImmediateWakeAtMs <= now);
    const routineDirtyDue =
      !inQuiet &&
      (dirty.routineDirty !== 0 ||
        (dirty.nextRoutineWakeAtMs !== null &&
          dirty.nextRoutineWakeAtMs <= now));
    const needsDrainScopes = immediateDirtyDue || routineDirtyDue;

    const duePassRows = await this.passes.selectDuePasses(now, inQuiet);

    let dispatched = replayed;
    let minDelayMs = 100;

    if (needsDrainScopes || duePassRows.length > 0) {
      if (!this.env.BACKGROUND_QUEUE) {
        this.enqueueFailures++;
        minDelayMs = Math.min(
          300_000,
          5_000 * 2 ** Math.min(this.enqueueFailures - 1, 6),
        );
      } else {
        const claimed = await this.passes.claimPassesForDispatch(
          duePassRows,
          now,
        );
        const allRoutine =
          !immediateDirtyDue &&
          claimed.every(
            ({ row }) => row.routine !== 0 && row.admittedAtMs === null,
          );
        const message: BackgroundTaskMessageInput = {
          version: BACKGROUND_TASK_MESSAGE_VERSION,
          queueType: "background",
          ...(allRoutine
            ? { routine: true as const }
            : { admitted: true as const }),
          ...(needsDrainScopes
            ? { drainScopes: true as const, dirtySeq: dirty.dirtySeq }
            : {}),
          ...(claimed.length > 0
            ? {
                dispatchPasses: claimed.map(({ row, token }) => ({
                  name: row.name,
                  key: row.key,
                  token,
                })),
              }
            : {}),
        };

        try {
          await this.env.BACKGROUND_QUEUE.sendBatch([{ body: message }]);
          this.enqueueFailures = 0;
          dispatched = true;
          if (needsDrainScopes) {
            this.dirtyWake.clearDispatchedDirty(
              dirty,
              now,
              immediateDirtyDue,
              routineDirtyDue,
            );
          }
        } catch (error) {
          await this.passes.rollbackPassClaims(claimed, now);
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

    const alarmArmed = await this.rearmAlarm(Date.now(), minDelayMs, options);
    return {
      alarmArmed,
      slotAdmitted,
      upkeepAdmittedDay,
      staleRunsWoken,
      dispatched,
    };
  }

  async watchdogTick(scheduledTimeMs?: number): Promise<WatchdogTickResult> {
    const now = scheduledTimeMs ?? Date.now();
    return this.runSchedulerTick(now, { includeDaytimeSlot: true });
  }

  async alarm(): Promise<void> {
    let rearmed = false;
    try {
      await this.runSchedulerTick(Date.now());
      rearmed = true;
    } finally {
      if (!rearmed) {
        await this.rearmAlarm(Date.now());
      }
    }
  }
}
