import type { DurableObjectState } from "@cloudflare/workers-types";
import {
  kernelJson,
  kernelWaitCause,
  type KernelJson,
  type KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import {
  activeRunStatus,
  type ActiveRunSummary,
  type MachineryDirtyStatus,
} from "@cubby/schemas/provider-gate";
import {
  BACKGROUND_TASK_MESSAGE_VERSION,
  DISPATCH_PASS_BATCH_SIZE,
  WAKE_RECOVERY_BATCH_SIZE,
  type BackgroundTaskMessageInput,
} from "@cubby/schemas/queue-messages";
import { CUBBY_AI_GATEWAY_ID } from "@cubby/shared/ai/gateway-metadata";
import { createLogger } from "@cubby/worker-tracing";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  min,
  ne,
  or,
} from "drizzle-orm";
import {
  drizzle,
  type DrizzleSqliteDODatabase,
} from "drizzle-orm/durable-sqlite";
import { z } from "zod";

import {
  admissionClockOffset,
  currentDaytimeHourSlot as householdCurrentDaytimeHourSlot,
  householdDateTime,
  householdLocalDate,
  nextDaytimeHourCheck,
  nextMailCheck,
  quietHoursEnd,
} from "~/lib/household-date";
import { withCfEnv } from "~/server/cf-env";
import {
  allocateFairSlots,
  createFairShareState,
  type FairShareBucket,
} from "~/server/kernel/fair-share";
import { quietHoursEndAt } from "~/server/machinery/provider-gate/policy";
import {
  DAILY_MAINTENANCE_STAGGER_MINUTES,
  STALE_RUN_CHECK_INTERVAL_MS,
} from "~/server/machinery/schedule-descriptors";

import { initializeHouseholdMachinery } from "./initialization";
import { kernelWakeOfferWins, type KernelWakeMarker } from "./kernel-wake";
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
  PassDurationSample,
  PassHistoryEntry,
  ScheduledPassEntry,
  ScheduledPassState,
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
import {
  activeRuns,
  coordinatorSlots,
  dirtySignal,
  passHistory,
  scheduledPasses,
  scheduleState,
  wakeRecovery,
} from "./sql-schema";

const log = createLogger("household-machinery.do");
const HOT_FINISHED_RUN_LIMIT = 100;
const PASS_HISTORY_LIMIT = 500;
const DURATION_HISTORY_LIMIT = 12;
const DIRTY_ROW_ID = 1;
const SCHEDULE_STATE_ROW_ID = 1;
const PASS_CLAIM_LEASE_MS = 180_000;
const FAILED_EPHEMERAL_PRUNE_AGE_MS = 7 * 86_400_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const PASS_TRANSIENT_FAILURES_PER_ATTEMPT = 5;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const STALE_RUN_GRACE_MS = 15 * 60_000;
const RECOVERY_GRACE_MS = 60_000;
const RECOVERY_MAX_BACKOFF_MS = 5 * 60_000;
const CALENDAR_INVALIDATE_PASS = "calendar.invalidate";
const DRAIN_PASS = "household.drain";
const STATEMENT_HISTORY_PASS = "statement.classify-history";
const IMAGE_METADATA_PASS = "image.metadata";
const PROBE_RELEASE_PASS = "probe.release";
const FUNDING_RESUME_PASS = "funding.resume";
const PROBE_WAIT_CAUSES: readonly KernelWaitCause[] = [
  "configuration",
  "rendition",
  "sweep_turn",
];

const STALLED_QUIET_HOURS_WAIT_CAUSES = new Set<KernelWaitCause>([
  "rate_limited",
  "rate_limit",
  "provider_capacity",
  "funding",
  "gate_contention",
]);

const scheduledPassStateSchema = z.enum([
  "idle",
  "due",
  "running",
  "waiting",
  "failed",
]);

const durationSampleSchema = z.object({
  ms: z.number(),
  at: z.string(),
});

const drainProgressSchema = z.object({
  id: z.string().min(1),
  phase: z.enum(["admitting", "draining", "idle", "failed"]),
  startedAt: z.string().min(1),
  processed: z.number().int().nonnegative(),
});

const calendarInvalidateCursorSchema = z.object({
  origin: z.url(),
  reason: z.string(),
});

function backoffMs(attempts: number): number {
  return Math.min(
    BACKOFF_MAX_MS,
    BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1),
  );
}

function minNonNull(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

function nextDaytimeSlotMs(now: number): number {
  const offset = admissionClockOffset();
  return nextMailCheck(new Date(now + offset)).getTime() - offset;
}

function nextDaytimeHourSlotMs(now: number): number {
  const offset = admissionClockOffset();
  return nextDaytimeHourCheck(new Date(now + offset)).getTime() - offset;
}

function currentDaytimeHourSlot(
  now: number,
): { day: string; hour: number; slot: string } | null {
  const offset = admissionClockOffset();
  return householdCurrentDaytimeHourSlot(new Date(now + offset));
}

function currentDaytimeSlot(now: number): { day: string; slot: string } | null {
  const offset = admissionClockOffset();
  const effective = new Date(now + offset);
  if (quietHoursEnd(effective) !== null) return null;
  const day = householdLocalDate(effective);
  const evening = householdDateTime(day, 19 * 60);
  const slot = effective >= evening ? `${day}/19` : `${day}/07`;
  return { day, slot };
}

function parseWaitCause(value: string | null): KernelWaitCause | null {
  if (!value) return null;
  const parsed = kernelWaitCause.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parsePassState(value: string): ScheduledPassState {
  const parsed = scheduledPassStateSchema.safeParse(value);
  return parsed.success ? parsed.data : "idle";
}

function parseJson(raw: string | null): KernelJson | null {
  if (!raw) return null;
  try {
    const parsed = kernelJson.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseDurationHistory(raw: string | null): PassDurationSample[] {
  if (!raw) return [];
  try {
    const parsed = z.array(durationSampleSchema).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function isJsonObject(
  value: KernelJson | null | undefined,
): value is Record<string, KernelJson> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mergeResultCursorField(
  fresh: KernelJson | null,
  previous: KernelJson | null,
  field: string | null | undefined,
): KernelJson | null {
  if (!field || !isJsonObject(previous) || !(field in previous)) return fresh;
  const base: Record<string, KernelJson> = isJsonObject(fresh)
    ? { ...fresh }
    : {};
  base[field] = previous[field] ?? null;
  return base;
}

function toIso(ms: number | null): string | null {
  return ms !== null ? new Date(ms).toISOString() : null;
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
    retryAt: toIso(row.retryAtMs),
    yieldedToDaylight: row.yieldedToDaylight !== 0,
    updatedAt: new Date(row.updatedAtMs).toISOString(),
    finishedAt: toIso(row.finishedAtMs),
  };
}

function toScheduledPassEntry(
  row: typeof scheduledPasses.$inferSelect,
): ScheduledPassEntry {
  return {
    name: row.name,
    key: row.key,
    state: parsePassState(row.state),
    routine: row.routine !== 0,
    priority: row.priority,
    admittedAt: toIso(row.admittedAtMs),
    nextDueAt: toIso(row.nextDueAtMs),
    waitCause: parseWaitCause(row.waitCause),
    yieldedToDaylight: row.yieldedToDaylight !== 0,
    claimToken: row.claimToken,
    claimDeadline: toIso(row.claimDeadlineMs),
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    transientFailures: row.transientFailures,
    lastStartedAt: toIso(row.lastStartedAtMs),
    lastDoneAt: toIso(row.lastDoneAtMs),
    lastError: row.lastError,
    durationHistory: parseDurationHistory(row.durationHistoryJson),
    cursor: parseJson(row.cursorJson),
    restartPending: row.restartPending !== 0,
    restartCursor: parseJson(row.restartCursorJson),
    restartFloorMs: row.restartFloorMs,
    censusStartedAt: toIso(row.censusStartedAtMs),
    ephemeral: row.ephemeral !== 0,
    updatedAt: new Date(row.updatedAtMs).toISOString(),
  };
}

export interface HouseholdMachineryLoaders {
  loadCalendarClient: () => Promise<
    typeof import("~/server/domains/calendar/repo/client")
  >;
}

export class HouseholdMachineryDurableObjectImpl implements HouseholdMachineryRpc {
  private readonly db: DrizzleSqliteDODatabase;
  private initialized?: Promise<void>;
  private enqueueFailures = 0;
  private readonly passFairState = createFairShareState(0);

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly getEnv: () => Env,
    private readonly loaders: HouseholdMachineryLoaders,
  ) {
    this.db = drizzle(ctx.storage, { paramsInErrors: true });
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
    await this.db
      .insert(dirtySignal)
      .values(initial)
      .onConflictDoNothing({ target: dirtySignal.id });
    return initial;
  }

  private async ensureScheduleStateRow() {
    await this.ensureInitialized();
    const existing = await this.db
      .select()
      .from(scheduleState)
      .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID))
      .limit(1);
    if (existing[0]) return existing[0];
    const initial: typeof scheduleState.$inferSelect = {
      id: SCHEDULE_STATE_ROW_ID,
      lastMailCheckSlot: null,
      lastGmailHourSlot: null,
      lastUpkeepDay: null,
      lastOauthPruneSlot: null,
      lastStaleRunCheckMs: null,
      neonParkedProbesAtMs: 0,
      neonFundingWaitsAtMs: 0,
    };
    await this.db
      .insert(scheduleState)
      .values(initial)
      .onConflictDoNothing({ target: scheduleState.id });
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

  private async recordPassHistory(
    name: string,
    startedAtMs: number,
    doneAtMs: number,
  ) {
    await this.db.insert(passHistory).values({
      name,
      startedAtMs,
      doneAtMs,
    });
    const recent = await this.db
      .select({ id: passHistory.id })
      .from(passHistory)
      .orderBy(desc(passHistory.id))
      .limit(PASS_HISTORY_LIMIT);
    if (recent.length >= PASS_HISTORY_LIMIT) {
      const oldestKept = recent[recent.length - 1];
      if (oldestKept) {
        await this.db
          .delete(passHistory)
          .where(lt(passHistory.id, oldestKept.id));
      }
    }
  }

  private async rearmAlarm(
    now = Date.now(),
    minDelayMs = 100,
    options: { includeDaytimeSlot?: boolean } = {},
  ): Promise<boolean> {
    await this.ensureInitialized();
    const dirty = await this.ensureDirtyRow();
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
      const sched = await this.ensureScheduleStateRow();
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

  // --- Active Runs ---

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
    const limit = Math.max(1, Math.min(201, options.limit ?? 100));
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

  // --- Coordinator Slots ---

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

  // --- Dirty Signal ---

  async notifyDirty(
    input?: number | NotifyDirtyInput,
  ): Promise<MachineryDirtyStatus> {
    const opts = typeof input === "number" ? { now: input } : (input ?? {});
    const now = opts.now ?? Date.now();
    const routine = opts.routine === true;
    await this.ensureDirtyRow();
    const lastDrainedAt = this.ctx.storage.transactionSync(() => {
      const [current] = this.db
        .select()
        .from(dirtySignal)
        .where(eq(dirtySignal.id, DIRTY_ROW_ID))
        .all();
      if (!current) {
        throw new Error("dirty_signal singleton row missing");
      }
      const nextSeq = current.dirtySeq + 1;
      this.db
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
    await this.rearmAlarm(now);
    return {
      neonHasDirty: true,
      lastNotifiedAt: new Date(now).toISOString(),
      lastDrainedAt,
    };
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
    const settled = this.ctx.storage.transactionSync(() => {
      const [current] = this.db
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

      this.db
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

    await this.rearmAlarm(now);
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

  // --- Scheduled Passes ---

  private computeQuietWait(
    dueAtMs: number | null,
    now: number,
    routine: boolean,
    admittedAtMs: number | null,
  ): KernelWaitCause | null {
    if (!routine || admittedAtMs !== null || dueAtMs === null) return null;
    const quietEnd = quietHoursEndAt(Math.max(dueAtMs, now));
    return quietEnd !== null && quietEnd > dueAtMs ? "quiet_hours" : null;
  }

  private async scheduleNewPass(
    input: SchedulePassInput,
    key: string,
    now: number,
    routine: boolean,
    availableAtMs: number,
  ): Promise<SchedulePassResult> {
    const priority = input.priority ?? 0;
    const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const ephemeral = input.ephemeral === true;
    const restartFloorMs = input.restartFloorMs ?? null;
    const admittedAtMs = routine ? null : now;
    const waitCause = this.computeQuietWait(
      availableAtMs,
      now,
      routine,
      admittedAtMs,
    );
    const state: ScheduledPassState =
      availableAtMs <= now && waitCause === null ? "due" : "waiting";

    await this.db.insert(scheduledPasses).values({
      name: input.name,
      key,
      state,
      routine: routine ? 1 : 0,
      priority,
      admittedAtMs,
      nextDueAtMs: availableAtMs,
      waitCause,
      yieldedToDaylight: 0,
      claimToken: null,
      claimDeadlineMs: null,
      attempts: 0,
      maxAttempts,
      transientFailures: 0,
      lastStartedAtMs: null,
      lastDoneAtMs: null,
      lastError: null,
      durationHistoryJson: "[]",
      cursorJson: JSON.stringify(input.cursor ?? null),
      restartPending: 0,
      restartCursorJson: null,
      restartFloorMs,
      censusStartedAtMs: null,
      ephemeral: ephemeral ? 1 : 0,
      updatedAtMs: now,
    });
    await this.rearmAlarm(now);
    return {
      scheduled: true,
      live: true,
      state,
      nextDueAt: toIso(availableAtMs),
    };
  }

  private async restartIdlePass(
    existing: typeof scheduledPasses.$inferSelect,
    input: SchedulePassInput,
    key: string,
    now: number,
    routine: boolean,
    availableAtMs: number,
  ): Promise<SchedulePassResult> {
    const existingCursor = parseJson(existing.cursorJson);
    const mergedCursor = mergeResultCursorField(
      input.cursor ?? null,
      existingCursor,
      input.resultCursorField,
    );
    const effectiveFloor = input.restartFloorMs ?? existing.restartFloorMs;
    const freshDueAtMs =
      effectiveFloor && existing.censusStartedAtMs !== null
        ? Math.max(availableAtMs, existing.censusStartedAtMs + effectiveFloor)
        : availableAtMs;
    const admittedAtMs = routine ? null : now;
    const waitCause = this.computeQuietWait(
      freshDueAtMs,
      now,
      routine,
      admittedAtMs,
    );
    const nextState: ScheduledPassState =
      freshDueAtMs <= now && waitCause === null ? "due" : "waiting";

    await this.db
      .update(scheduledPasses)
      .set({
        state: nextState,
        routine: routine ? 1 : 0,
        priority: Math.max(input.priority ?? 0, existing.priority),
        admittedAtMs,
        nextDueAtMs: freshDueAtMs,
        waitCause,
        yieldedToDaylight: 0,
        claimToken: null,
        claimDeadlineMs: null,
        attempts: 0,
        maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        transientFailures: 0,
        lastError: null,
        cursorJson: JSON.stringify(mergedCursor),
        restartPending: 0,
        restartCursorJson: null,
        restartFloorMs: effectiveFloor,
        censusStartedAtMs: null,
        ephemeral: input.ephemeral ? 1 : existing.ephemeral,
        updatedAtMs: now,
      })
      .where(
        and(eq(scheduledPasses.name, input.name), eq(scheduledPasses.key, key)),
      );
    await this.rearmAlarm(now);
    return {
      scheduled: true,
      live: true,
      state: nextState,
      nextDueAt: toIso(freshDueAtMs),
    };
  }

  private applyActiveStartPolicy(
    state: {
      isRunning: boolean;
      cursor: KernelJson | null;
      restartPending: boolean;
      restartCursor: KernelJson | null;
      nextDueAtMs: number | null;
      waitCause: KernelWaitCause | null;
      censusStartedAtMs: number | null;
    },
    input: SchedulePassInput,
    now: number,
    availableAtMs: number,
    memberRequested: boolean,
  ): void {
    const activeStart = input.activeStart;
    if (activeStart === "restart-now") {
      if (!state.isRunning) {
        state.cursor = input.cursor ?? null;
        state.restartPending = false;
        state.restartCursor = null;
        state.nextDueAtMs = Math.min(
          state.nextDueAtMs ?? now,
          availableAtMs,
          now,
        );
        state.waitCause = null;
      } else {
        state.restartPending = true;
        state.restartCursor = input.cursor ?? null;
      }
      return;
    }
    if (activeStart === "restart-on-member") {
      if (!memberRequested) return;
      if (!state.isRunning) {
        state.cursor =
          isJsonObject(state.cursor) && isJsonObject(input.cursor)
            ? { ...state.cursor, ...input.cursor }
            : (input.cursor ?? state.cursor);
        state.nextDueAtMs = Math.min(state.nextDueAtMs ?? now, availableAtMs);
      } else {
        state.restartPending = true;
        state.restartCursor = input.cursor ?? null;
      }
      return;
    }
    if (activeStart === "restart") {
      const hasStarted =
        state.isRunning ||
        state.restartPending ||
        state.censusStartedAtMs !== null ||
        (isJsonObject(state.cursor) &&
          typeof state.cursor.startedAt === "string");
      if (hasStarted) {
        state.restartPending = true;
        state.restartCursor = input.cursor ?? null;
      }
    }
  }

  async schedulePass(input: SchedulePassInput): Promise<SchedulePassResult> {
    await this.ensureInitialized();
    const now = input.now ?? Date.now();
    const key = input.key ?? "default";
    const memberRequested = input.memberRequested === true;
    const routine = memberRequested ? false : (input.routine ?? true);
    const availableAtMs = input.availableAtMs ?? now;

    const [existing] = await this.db
      .select()
      .from(scheduledPasses)
      .where(
        and(eq(scheduledPasses.name, input.name), eq(scheduledPasses.key, key)),
      )
      .limit(1);

    if (!existing) {
      return this.scheduleNewPass(input, key, now, routine, availableAtMs);
    }

    const existingState = parsePassState(existing.state);
    if (existingState === "idle") {
      return this.restartIdlePass(
        existing,
        input,
        key,
        now,
        routine,
        availableAtMs,
      );
    }

    return this.scheduleLivePass(
      existing,
      existingState,
      input,
      key,
      now,
      routine,
      memberRequested,
      availableAtMs,
    );
  }

  private async scheduleLivePass(
    existing: typeof scheduledPasses.$inferSelect,
    existingState: ScheduledPassState,
    input: SchedulePassInput,
    key: string,
    now: number,
    routine: boolean,
    memberRequested: boolean,
    availableAtMs: number,
  ): Promise<SchedulePassResult> {
    if (input.coalesce) {
      const alreadyQueued =
        existing.claimToken === null &&
        existing.censusStartedAtMs === null &&
        existing.restartPending === 0 &&
        existingState !== "failed";
      if (alreadyQueued || existing.restartPending !== 0) {
        return {
          scheduled: false,
          live: existingState !== "failed",
          state: existingState,
          nextDueAt: toIso(existing.nextDueAtMs),
        };
      }
    }

    const isExhausted =
      existingState === "failed" || existing.attempts >= existing.maxAttempts;
    const reviving = input.revive === true && isExhausted;
    if (isExhausted && !reviving && !memberRequested) {
      return {
        scheduled: false,
        live: false,
        state: "failed",
        nextDueAt: toIso(existing.nextDueAtMs),
      };
    }

    let nextAttempts = existing.attempts;
    let nextTransientFailures = existing.transientFailures;
    let nextLastError = existing.lastError;
    let nextRoutine = existing.routine !== 0;
    let nextAdmittedAtMs = existing.admittedAtMs;
    let nextYielded = existing.yieldedToDaylight !== 0;
    let nextClaimToken = existing.claimToken;
    let nextClaimDeadlineMs = existing.claimDeadlineMs;

    const draft = {
      isRunning: nextClaimToken !== null,
      cursor: parseJson(existing.cursorJson),
      restartPending: existing.restartPending !== 0,
      restartCursor: parseJson(existing.restartCursorJson),
      nextDueAtMs: existing.nextDueAtMs,
      waitCause: parseWaitCause(existing.waitCause),
      censusStartedAtMs: existing.censusStartedAtMs,
    };

    if (reviving || (isExhausted && memberRequested)) {
      nextAttempts = 0;
      nextTransientFailures = 0;
      nextClaimToken = null;
      nextClaimDeadlineMs = null;
      draft.isRunning = false;
      if (memberRequested) nextLastError = null;
      if (draft.nextDueAtMs === null || availableAtMs < draft.nextDueAtMs) {
        draft.nextDueAtMs = availableAtMs;
      }
      if (draft.waitCause === "quiet_hours") draft.waitCause = null;
    }

    if (memberRequested || !routine) {
      nextRoutine = false;
      nextAdmittedAtMs = nextAdmittedAtMs ?? now;
      nextYielded = false;
      if (draft.waitCause === "quiet_hours") draft.waitCause = null;
    }

    this.applyActiveStartPolicy(
      draft,
      input,
      now,
      availableAtMs,
      memberRequested,
    );

    const keepsWait =
      !memberRequested &&
      !reviving &&
      (draft.waitCause === "funding" ||
        draft.nextDueAtMs === null ||
        (nextClaimToken === null &&
          draft.waitCause === null &&
          nextTransientFailures > 0 &&
          draft.nextDueAtMs > now));

    if (!keepsWait && (!input.activeStart || reviving || memberRequested)) {
      draft.nextDueAtMs =
        draft.nextDueAtMs !== null
          ? Math.min(draft.nextDueAtMs, availableAtMs)
          : availableAtMs;
    }

    if (draft.waitCause === null) {
      draft.waitCause = this.computeQuietWait(
        draft.nextDueAtMs,
        now,
        nextRoutine,
        nextAdmittedAtMs,
      );
    }

    const nextState: ScheduledPassState = draft.isRunning
      ? "running"
      : draft.nextDueAtMs !== null &&
          draft.nextDueAtMs <= now &&
          draft.waitCause === null
        ? "due"
        : "waiting";

    await this.db
      .update(scheduledPasses)
      .set({
        state: nextState,
        routine: nextRoutine ? 1 : 0,
        priority: Math.max(input.priority ?? 0, existing.priority),
        admittedAtMs: nextAdmittedAtMs,
        nextDueAtMs: draft.nextDueAtMs,
        waitCause: draft.waitCause,
        yieldedToDaylight: nextYielded ? 1 : 0,
        claimToken: nextClaimToken,
        claimDeadlineMs: nextClaimDeadlineMs,
        attempts: nextAttempts,
        maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        transientFailures: nextTransientFailures,
        lastError: nextLastError,
        cursorJson: JSON.stringify(draft.cursor),
        restartPending: draft.restartPending ? 1 : 0,
        restartCursorJson: draft.restartPending
          ? JSON.stringify(draft.restartCursor)
          : null,
        restartFloorMs: input.restartFloorMs ?? existing.restartFloorMs,
        ephemeral: input.ephemeral ? 1 : existing.ephemeral,
        updatedAtMs: now,
      })
      .where(
        and(eq(scheduledPasses.name, input.name), eq(scheduledPasses.key, key)),
      );

    await this.rearmAlarm(now);
    return {
      scheduled: true,
      live: true,
      state: nextState,
      nextDueAt: toIso(draft.nextDueAtMs),
    };
  }

  private async settlePassOk(
    row: typeof scheduledPasses.$inferSelect,
    input: SettlePassInput,
    now: number,
    durationHistoryJson: string,
  ): Promise<SettlePassResult> {
    const hasRestart = row.restartPending !== 0;
    const shouldRestart = hasRestart && (input.done || row.name === DRAIN_PASS);

    if (input.done && !shouldRestart) {
      await this.recordPassHistory(row.name, row.lastStartedAtMs ?? now, now);
      if (row.ephemeral !== 0) {
        await this.db
          .delete(scheduledPasses)
          .where(
            and(
              eq(scheduledPasses.name, input.name),
              eq(scheduledPasses.key, input.key),
            ),
          );
        await this.clearCompletedParkedCause(
          row.name,
          row.lastStartedAtMs ?? now,
        );
        await this.rearmAlarm(now);
        return { accepted: true, state: "deleted", nextDueAt: null };
      }
      await this.db
        .update(scheduledPasses)
        .set({
          state: "idle",
          cursorJson: JSON.stringify(input.cursor),
          nextDueAtMs: null,
          waitCause: null,
          yieldedToDaylight: 0,
          admittedAtMs: null,
          claimToken: null,
          claimDeadlineMs: null,
          attempts: 0,
          transientFailures: 0,
          lastDoneAtMs: now,
          lastError: input.error ?? null,
          durationHistoryJson,
          restartPending: 0,
          restartCursorJson: null,
          updatedAtMs: now,
        })
        .where(
          and(
            eq(scheduledPasses.name, input.name),
            eq(scheduledPasses.key, input.key),
          ),
        );
      await this.clearCompletedParkedCause(
        row.name,
        row.lastStartedAtMs ?? now,
      );
      await this.rearmAlarm(now);
      return { accepted: true, state: "idle", nextDueAt: null };
    }

    if (shouldRestart) {
      if (input.done) {
        await this.recordPassHistory(row.name, row.lastStartedAtMs ?? now, now);
      }
      const baseRestartCursor =
        input.restartCursorOverride !== undefined
          ? input.restartCursorOverride
          : parseJson(row.restartCursorJson);
      const mergedCursor = mergeResultCursorField(
        baseRestartCursor,
        input.cursor,
        input.resultCursorField,
      );
      const due =
        row.restartFloorMs && row.censusStartedAtMs !== null
          ? Math.max(now, row.censusStartedAtMs + row.restartFloorMs)
          : now;
      const isRoutine = row.routine !== 0;
      const admittedAtMs = isRoutine ? null : (row.admittedAtMs ?? now);
      const waitCause = this.computeQuietWait(
        due,
        now,
        isRoutine,
        admittedAtMs,
      );
      const nextState: ScheduledPassState =
        due <= now && waitCause === null ? "due" : "waiting";

      await this.db
        .update(scheduledPasses)
        .set({
          state: nextState,
          cursorJson: JSON.stringify(mergedCursor),
          nextDueAtMs: due,
          waitCause,
          yieldedToDaylight: 0,
          admittedAtMs,
          claimToken: null,
          claimDeadlineMs: null,
          attempts: 0,
          transientFailures: 0,
          lastDoneAtMs: input.done ? now : row.lastDoneAtMs,
          lastError: input.error ?? null,
          durationHistoryJson,
          restartPending: 0,
          restartCursorJson: null,
          censusStartedAtMs: null,
          updatedAtMs: now,
        })
        .where(
          and(
            eq(scheduledPasses.name, input.name),
            eq(scheduledPasses.key, input.key),
          ),
        );
      await this.rearmAlarm(now);
      return { accepted: true, state: nextState, nextDueAt: toIso(due) };
    }

    const morning = quietHoursEndAt(now);
    const yieldedToDaylight =
      morning !== null &&
      (input.waitForDaylight === true ||
        (input.waitCause != null &&
          STALLED_QUIET_HOURS_WAIT_CAUSES.has(input.waitCause)));

    const baseDue =
      input.nextDueAtMs === null ? null : (input.nextDueAtMs ?? now);
    const nextDueAtMs =
      baseDue !== null && yieldedToDaylight && morning !== null
        ? Math.max(baseDue, morning)
        : baseDue;

    const releasesAdmission =
      yieldedToDaylight ||
      input.waitForDaylight === true ||
      input.waitCause === "sweep_turn" ||
      (input.waitCause === "in_flight" && row.name !== DRAIN_PASS);

    const nextAdmittedAtMs = releasesAdmission ? null : row.admittedAtMs;
    const nextRoutine =
      yieldedToDaylight || input.waitForDaylight === true ? 1 : row.routine;

    const waitCause: KernelWaitCause | null =
      input.waitCause ??
      (yieldedToDaylight || input.waitForDaylight === true
        ? "quiet_hours"
        : this.computeQuietWait(
            nextDueAtMs,
            now,
            nextRoutine !== 0,
            nextAdmittedAtMs,
          ));

    const nextState: ScheduledPassState =
      nextDueAtMs !== null && nextDueAtMs <= now && waitCause === null
        ? "due"
        : "waiting";

    const nextRestartCursorJson =
      hasRestart && input.restartCursorOverride !== undefined
        ? JSON.stringify(input.restartCursorOverride)
        : row.restartCursorJson;

    await this.db
      .update(scheduledPasses)
      .set({
        state: nextState,
        routine: nextRoutine,
        admittedAtMs: nextAdmittedAtMs,
        cursorJson: JSON.stringify(input.cursor),
        nextDueAtMs,
        waitCause,
        yieldedToDaylight: yieldedToDaylight ? 1 : row.yieldedToDaylight,
        claimToken: null,
        claimDeadlineMs: null,
        attempts: input.nextDueAtMs === null ? row.attempts : 0,
        transientFailures: 0,
        lastError: input.error ?? null,
        durationHistoryJson,
        restartCursorJson: nextRestartCursorJson,
        updatedAtMs: now,
      })
      .where(
        and(
          eq(scheduledPasses.name, input.name),
          eq(scheduledPasses.key, input.key),
        ),
      );
    await this.rearmAlarm(now);
    return {
      accepted: true,
      state: nextState,
      nextDueAt: toIso(nextDueAtMs),
    };
  }

  private async settlePassError(
    row: typeof scheduledPasses.$inferSelect,
    input: SettlePassInput,
    now: number,
    durationHistoryJson: string,
  ): Promise<SettlePassResult> {
    const failureKind = input.failureKind ?? "permanent";
    if (failureKind === "interrupted") {
      return {
        accepted: false,
        state: parsePassState(row.state),
        nextDueAt: toIso(row.nextDueAtMs),
      };
    }

    if (failureKind === "deferred" || failureKind === "paused") {
      const cause: KernelWaitCause | null =
        input.waitCause ??
        (failureKind === "paused" ? "provider_capacity" : null);
      const morning =
        cause && STALLED_QUIET_HOURS_WAIT_CAUSES.has(cause)
          ? quietHoursEndAt(now)
          : null;
      const baseDue =
        input.nextDueAtMs === undefined
          ? now + backoffMs(1)
          : input.nextDueAtMs;
      const due =
        baseDue !== null && morning !== null
          ? Math.max(baseDue, morning)
          : baseDue;
      await this.db
        .update(scheduledPasses)
        .set({
          state: "waiting",
          nextDueAtMs: due,
          waitCause: cause,
          yieldedToDaylight: morning !== null ? 1 : row.yieldedToDaylight,
          admittedAtMs: morning !== null ? null : row.admittedAtMs,
          routine: morning !== null ? 1 : row.routine,
          claimToken: null,
          claimDeadlineMs: null,
          lastError: input.error ?? null,
          durationHistoryJson,
          updatedAtMs: now,
        })
        .where(
          and(
            eq(scheduledPasses.name, input.name),
            eq(scheduledPasses.key, input.key),
          ),
        );
      await this.rearmAlarm(now);
      return { accepted: true, state: "waiting", nextDueAt: toIso(due) };
    }

    if (failureKind === "transient" && input.waitCause === "gate_contention") {
      const morning = quietHoursEndAt(now);
      const retrying =
        input.retryExhausted === true && row.attempts >= row.maxAttempts;
      const baseDelay = retrying ? BACKOFF_MAX_MS : backoffMs(1);
      const due =
        morning !== null ? Math.max(now + baseDelay, morning) : now + baseDelay;
      await this.db
        .update(scheduledPasses)
        .set({
          state: "waiting",
          nextDueAtMs: due,
          waitCause: "gate_contention",
          yieldedToDaylight: morning !== null ? 1 : row.yieldedToDaylight,
          admittedAtMs: morning !== null ? null : row.admittedAtMs,
          routine: morning !== null ? 1 : row.routine,
          attempts: retrying ? row.maxAttempts + 1 : row.attempts,
          claimToken: null,
          claimDeadlineMs: null,
          lastError: null,
          durationHistoryJson,
          updatedAtMs: now,
        })
        .where(
          and(
            eq(scheduledPasses.name, input.name),
            eq(scheduledPasses.key, input.key),
          ),
        );
      await this.rearmAlarm(now);
      return { accepted: true, state: "waiting", nextDueAt: toIso(due) };
    }

    const isTransient = failureKind === "transient";
    const nextTransient = isTransient ? row.transientFailures + 1 : 0;
    const chargeAttempt =
      !isTransient || nextTransient % PASS_TRANSIENT_FAILURES_PER_ATTEMPT === 0;
    const retrying =
      isTransient &&
      input.retryExhausted === true &&
      row.attempts >= row.maxAttempts;
    const rawAttempts = retrying
      ? row.maxAttempts + 1
      : chargeAttempt
        ? row.attempts + 1
        : row.attempts;
    const exhausted = rawAttempts >= row.maxAttempts;
    const nextState: ScheduledPassState =
      exhausted && !input.retryExhausted ? "failed" : "waiting";
    const backoffStep = isTransient
      ? Math.max(rawAttempts, nextTransient)
      : rawAttempts;
    const nextDueAtMs = exhausted
      ? input.retryExhausted
        ? now + BACKOFF_MAX_MS
        : null
      : now + backoffMs(backoffStep);
    const nextAttempts = input.retryExhausted
      ? Math.min(rawAttempts, row.maxAttempts + 1)
      : rawAttempts;

    await this.db
      .update(scheduledPasses)
      .set({
        state: nextState,
        nextDueAtMs,
        waitCause: null,
        claimToken: null,
        claimDeadlineMs: null,
        attempts: nextAttempts,
        transientFailures: nextTransient,
        lastError: input.error ?? null,
        durationHistoryJson,
        updatedAtMs: now,
      })
      .where(
        and(
          eq(scheduledPasses.name, input.name),
          eq(scheduledPasses.key, input.key),
        ),
      );
    await this.rearmAlarm(now);
    return {
      accepted: true,
      state: nextState,
      nextDueAt: toIso(nextDueAtMs),
    };
  }

  async settlePass(input: SettlePassInput): Promise<SettlePassResult> {
    await this.ensureInitialized();
    const now = input.now ?? Date.now();
    const [row] = await this.db
      .select()
      .from(scheduledPasses)
      .where(
        and(
          eq(scheduledPasses.name, input.name),
          eq(scheduledPasses.key, input.key),
        ),
      )
      .limit(1);

    if (!row || row.claimToken !== input.token) {
      return {
        accepted: false,
        state: row ? parsePassState(row.state) : "idle",
        nextDueAt: row ? toIso(row.nextDueAtMs) : null,
      };
    }

    const durationHistory = parseDurationHistory(row.durationHistoryJson);
    if (input.durationSample) {
      durationHistory.push(input.durationSample);
      if (durationHistory.length > DURATION_HISTORY_LIMIT) {
        durationHistory.splice(
          0,
          durationHistory.length - DURATION_HISTORY_LIMIT,
        );
      }
    }
    const durationHistoryJson = JSON.stringify(durationHistory);

    return input.outcome === "ok"
      ? this.settlePassOk(row, input, now, durationHistoryJson)
      : this.settlePassError(row, input, now, durationHistoryJson);
  }

  async checkpointPass(input: CheckpointPassInput): Promise<{ ok: boolean }> {
    await this.ensureInitialized();
    const now = input.now ?? Date.now();
    const [row] = await this.db
      .select()
      .from(scheduledPasses)
      .where(
        and(
          eq(scheduledPasses.name, input.name),
          eq(scheduledPasses.key, input.key),
        ),
      )
      .limit(1);
    if (!row || row.claimToken !== input.token) {
      return { ok: false };
    }
    await this.db
      .update(scheduledPasses)
      .set({
        cursorJson: JSON.stringify(input.cursor),
        ...(input.restartCursorOverride !== undefined &&
        row.restartPending !== 0
          ? { restartCursorJson: JSON.stringify(input.restartCursorOverride) }
          : {}),
        updatedAtMs: now,
      })
      .where(
        and(
          eq(scheduledPasses.name, input.name),
          eq(scheduledPasses.key, input.key),
          eq(scheduledPasses.claimToken, input.token),
        ),
      );
    return { ok: true };
  }

  async renewPassClaim(
    name: string,
    key: string,
    token: string,
    leaseMs = PASS_CLAIM_LEASE_MS,
  ): Promise<{ ok: boolean; deadlineMs: number | null }> {
    await this.ensureInitialized();
    const now = Date.now();
    const [row] = await this.db
      .select()
      .from(scheduledPasses)
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)))
      .limit(1);
    if (
      !row ||
      row.claimToken !== token ||
      (row.claimDeadlineMs !== null && row.claimDeadlineMs <= now)
    ) {
      return { ok: false, deadlineMs: null };
    }
    const deadlineMs = now + Math.max(15_000, leaseMs);
    await this.db
      .update(scheduledPasses)
      .set({
        claimDeadlineMs: deadlineMs,
        updatedAtMs: now,
      })
      .where(
        and(
          eq(scheduledPasses.name, name),
          eq(scheduledPasses.key, key),
          eq(scheduledPasses.claimToken, token),
        ),
      );
    return { ok: true, deadlineMs };
  }

  async cancelPass(name: string, key: string): Promise<void> {
    await this.ensureInitialized();
    const now = Date.now();
    const [row] = await this.db
      .select()
      .from(scheduledPasses)
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)))
      .limit(1);
    if (!row) return;
    if (row.ephemeral !== 0) {
      await this.db
        .delete(scheduledPasses)
        .where(
          and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)),
        );
    } else {
      await this.db
        .update(scheduledPasses)
        .set({
          state: "idle",
          nextDueAtMs: null,
          waitCause: null,
          yieldedToDaylight: 0,
          admittedAtMs: null,
          claimToken: null,
          claimDeadlineMs: null,
          restartPending: 0,
          restartCursorJson: null,
          updatedAtMs: now,
        })
        .where(
          and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)),
        );
    }
    await this.rearmAlarm(now);
  }

  async getScheduledPass(
    name: string,
    key = "default",
  ): Promise<ScheduledPassEntry | null> {
    await this.ensureInitialized();
    const [row] = await this.db
      .select()
      .from(scheduledPasses)
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)))
      .limit(1);
    return row ? toScheduledPassEntry(row) : null;
  }

  async listScheduledPasses(): Promise<ScheduledPassEntry[]> {
    await this.ensureInitialized();
    const rows = await this.db.select().from(scheduledPasses);
    return rows.map(toScheduledPassEntry);
  }

  async wakePasses(
    targets: readonly WakePassTarget[],
    options?: { member?: boolean; now?: number },
  ): Promise<WakePassesResult> {
    await this.ensureInitialized();
    const now = options?.now ?? Date.now();
    const member = options?.member === true;
    const expanded = new Map<string, WakePassTarget>();
    for (const target of targets) {
      expanded.set(`${target.name}\u0000${target.key}`, target);
      if (target.name === STATEMENT_HISTORY_PASS && target.key !== "default") {
        expanded.set(`${STATEMENT_HISTORY_PASS}\u0000default`, {
          name: STATEMENT_HISTORY_PASS,
          key: "default",
        });
      }
    }

    let woken = 0;
    const inQuiet = quietHoursEndAt(now) !== null;
    for (const target of expanded.values()) {
      const [row] = await this.db
        .select()
        .from(scheduledPasses)
        .where(
          and(
            eq(scheduledPasses.name, target.name),
            eq(scheduledPasses.key, target.key),
          ),
        )
        .limit(1);
      if (!row) {
        if (
          target.name === STATEMENT_HISTORY_PASS &&
          target.key === "default"
        ) {
          await this.db
            .insert(scheduledPasses)
            .values({
              name: STATEMENT_HISTORY_PASS,
              key: "default",
              state: "due",
              routine: 0,
              priority: 0,
              admittedAtMs: now,
              nextDueAtMs: now,
              waitCause: null,
              yieldedToDaylight: 0,
              claimToken: null,
              claimDeadlineMs: null,
              attempts: 0,
              maxAttempts: DEFAULT_MAX_ATTEMPTS,
              transientFailures: 0,
              lastStartedAtMs: null,
              lastDoneAtMs: null,
              lastError: null,
              durationHistoryJson: "[]",
              cursorJson: JSON.stringify(null),
              restartPending: 0,
              restartCursorJson: null,
              restartFloorMs: null,
              censusStartedAtMs: null,
              ephemeral: 0,
              updatedAtMs: now,
            })
            .onConflictDoNothing({
              target: [scheduledPasses.name, scheduledPasses.key],
            });
          woken++;
          continue;
        }
        if (target.name === IMAGE_METADATA_PASS) {
          const imageId = target.key.split(":")[0]?.trim();
          if (imageId) {
            await this.db
              .insert(scheduledPasses)
              .values({
                name: IMAGE_METADATA_PASS,
                key: target.key,
                state: "due",
                routine: 0,
                priority: 0,
                admittedAtMs: now,
                nextDueAtMs: now,
                waitCause: null,
                yieldedToDaylight: 0,
                claimToken: null,
                claimDeadlineMs: null,
                attempts: 0,
                maxAttempts: DEFAULT_MAX_ATTEMPTS,
                transientFailures: 0,
                lastStartedAtMs: null,
                lastDoneAtMs: null,
                lastError: null,
                durationHistoryJson: "[]",
                cursorJson: JSON.stringify({ imageId }),
                restartPending: 0,
                restartCursorJson: null,
                restartFloorMs: null,
                censusStartedAtMs: null,
                ephemeral: 1,
                updatedAtMs: now,
              })
              .onConflictDoNothing({
                target: [scheduledPasses.name, scheduledPasses.key],
              });
            woken++;
          }
          continue;
        }
        continue;
      }
      const state = parsePassState(row.state);
      if (state === "idle" || state === "failed") continue;
      if (state === "running") {
        // Still actively executing; don't clobber the active claim.
        continue;
      }
      const nextRoutine = member ? 0 : row.routine;
      const nextAdmittedAtMs = member
        ? (row.admittedAtMs ?? now)
        : row.admittedAtMs;
      const nextDueAtMs =
        row.nextDueAtMs !== null ? Math.min(row.nextDueAtMs, now) : now;
      const gated = nextRoutine !== 0 && nextAdmittedAtMs === null && inQuiet;
      const nextWaitCause: KernelWaitCause | null = gated
        ? "quiet_hours"
        : null;
      const nextState: ScheduledPassState = gated ? "waiting" : "due";

      await this.db
        .update(scheduledPasses)
        .set({
          state: nextState,
          routine: nextRoutine,
          admittedAtMs: nextAdmittedAtMs,
          nextDueAtMs,
          waitCause: nextWaitCause,
          yieldedToDaylight: 0,
          updatedAtMs: now,
        })
        .where(
          and(
            eq(scheduledPasses.name, target.name),
            eq(scheduledPasses.key, target.key),
          ),
        );
      woken++;
    }

    if (woken > 0) await this.rearmAlarm(now);
    return { woken };
  }

  async wakeWaitingByCause(
    input: WakeWaitingByCauseInput,
  ): Promise<WakeWaitingByCauseResult> {
    await this.ensureInitialized();
    const now = input.now ?? Date.now();
    if (input.causes.length === 0) {
      return { runsWoken: 0, passesWoken: 0 };
    }
    const causes = [...input.causes];
    const inQuiet = quietHoursEndAt(now) !== null;

    // 1. Wake matching waiting passes
    const waitingPasses = await this.db
      .select()
      .from(scheduledPasses)
      .where(
        and(
          eq(scheduledPasses.state, "waiting"),
          inArray(scheduledPasses.waitCause, causes),
          isNull(scheduledPasses.claimToken),
        ),
      );
    let passesWoken = 0;
    for (const row of waitingPasses) {
      if (
        input.evidence &&
        !row.lastError?.includes(input.evidence) &&
        !row.cursorJson?.includes(input.evidence)
      ) {
        continue;
      }
      const gated = row.routine !== 0 && row.admittedAtMs === null && inQuiet;
      await this.db
        .update(scheduledPasses)
        .set({
          state: gated ? "waiting" : "due",
          nextDueAtMs: now,
          waitCause: gated ? "quiet_hours" : null,
          yieldedToDaylight: 0,
          updatedAtMs: now,
        })
        .where(
          and(
            eq(scheduledPasses.name, row.name),
            eq(scheduledPasses.key, row.key),
          ),
        );
      passesWoken++;
    }

    // 2. Wake matching active RunDO actors
    const waitingRuns = await this.db
      .select()
      .from(activeRuns)
      .where(
        and(
          isNull(activeRuns.finishedAtMs),
          inArray(activeRuns.waitingCause, causes),
        ),
      );
    const matchingRuns = waitingRuns.filter(
      (run) => !input.evidence || run.waitingDetail?.includes(input.evidence),
    );
    let runsWoken = 0;
    if (matchingRuns.length > 0 && this.env.RUN) {
      const results = await Promise.allSettled(
        matchingRuns.map(async (run) => {
          const stub = this.env.RUN.getByName(run.runId);
          await stub.wake(`cause:${run.waitingCause ?? "unknown"}`);
        }),
      );
      runsWoken = results.filter((r) => r.status === "fulfilled").length;
    }

    if (passesWoken > 0) await this.rearmAlarm(now);
    return { runsWoken, passesWoken };
  }

  async retryPass(
    name: string,
    key: string,
    now = Date.now(),
  ): Promise<{ retried: boolean }> {
    await this.ensureInitialized();
    const [row] = await this.db
      .select()
      .from(scheduledPasses)
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)))
      .limit(1);
    if (!row) return { retried: false };
    await this.db
      .update(scheduledPasses)
      .set({
        state: "due",
        routine: 0,
        admittedAtMs: now,
        nextDueAtMs: now,
        waitCause: null,
        yieldedToDaylight: 0,
        claimToken: null,
        claimDeadlineMs: null,
        attempts: 0,
        transientFailures: 0,
        lastError: null,
        updatedAtMs: now,
      })
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)));
    await this.rearmAlarm(now);
    return { retried: true };
  }

  async promotePass(
    name: string,
    key: string,
    now = Date.now(),
  ): Promise<{ promoted: boolean }> {
    await this.ensureInitialized();
    const [row] = await this.db
      .select()
      .from(scheduledPasses)
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)))
      .limit(1);
    if (!row) return { promoted: false };
    const state = parsePassState(row.state);
    if (state === "idle" || state === "failed") return { promoted: false };

    const isRunning = state === "running";
    const nextWaitCause =
      row.waitCause === "quiet_hours" ? null : parseWaitCause(row.waitCause);
    const nextDueAtMs = isRunning
      ? row.nextDueAtMs
      : Math.min(row.nextDueAtMs ?? now, now);

    await this.db
      .update(scheduledPasses)
      .set({
        state: isRunning ? "running" : "due",
        routine: 0,
        admittedAtMs: row.admittedAtMs ?? now,
        yieldedToDaylight: 0,
        waitCause: nextWaitCause,
        nextDueAtMs,
        updatedAtMs: now,
      })
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)));
    await this.rearmAlarm(now);
    return { promoted: true };
  }

  // --- Drain, Schedule State, Watchdog, History ---

  async drainProgress(): Promise<DrainProgressState | null> {
    await this.ensureInitialized();
    const [row] = await this.db
      .select()
      .from(scheduledPasses)
      .where(
        and(
          eq(scheduledPasses.name, DRAIN_PASS),
          eq(scheduledPasses.key, "default"),
        ),
      )
      .limit(1);
    if (!row) return null;
    const parsed = drainProgressSchema.safeParse(parseJson(row.cursorJson));
    if (!parsed.success) return null;
    const state = parsePassState(row.state);
    if (
      state === "failed" ||
      (state !== "idle" && row.attempts >= row.maxAttempts)
    ) {
      return { ...parsed.data, phase: "failed" };
    }
    if (state === "idle") {
      return { ...parsed.data, phase: "idle" };
    }
    return parsed.data;
  }

  async startDrain(now = Date.now()): Promise<StartDrainResult> {
    const active = await this.drainProgress();
    if (active?.phase === "admitting") {
      return { id: active.id, existing: true };
    }
    if (active?.phase === "failed") {
      await this.cancelPass(DRAIN_PASS, "default");
    }
    const existing = active?.phase === "draining";
    const id = existing ? active.id : `drain-${crypto.randomUUID()}`;
    await this.schedulePass({
      name: DRAIN_PASS,
      key: "default",
      memberRequested: true,
      routine: false,
      priority: 10,
      activeStart: "restart-now",
      cursor: {
        id,
        phase: "admitting",
        startedAt: existing ? active.startedAt : new Date(now).toISOString(),
        processed: existing ? active.processed : 0,
      },
      now,
    });
    return { id, existing };
  }

  async scheduleState(): Promise<ScheduleStateSnapshot> {
    const row = await this.ensureScheduleStateRow();
    const [latestHistory] = await this.db
      .select({ latest: max(passHistory.doneAtMs) })
      .from(passHistory);
    return {
      lastMailCheckSlot: row.lastMailCheckSlot,
      lastGmailHourSlot: row.lastGmailHourSlot,
      lastUpkeepDay: row.lastUpkeepDay,
      lastOauthPruneSlot: row.lastOauthPruneSlot,
      lastStaleRunCheckAt: toIso(row.lastStaleRunCheckMs),
      lastPassFinishedAt: toIso(latestHistory?.latest ?? null),
      neonParkedProbes: row.neonParkedProbesAtMs > 0,
      neonFundingWaits: row.neonFundingWaitsAtMs > 0,
    };
  }

  async noteParkedCause(
    kind: ParkedCauseKind,
    now = Date.now(),
  ): Promise<void> {
    await this.ensureScheduleStateRow();
    const stamp = Math.max(1, now);
    await this.db
      .update(scheduleState)
      .set(
        kind === "probe"
          ? { neonParkedProbesAtMs: stamp }
          : { neonFundingWaitsAtMs: stamp },
      )
      .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID));
  }

  private async clearCompletedParkedCause(
    passName: string,
    startedAtMs: number,
  ): Promise<void> {
    if (passName !== PROBE_RELEASE_PASS && passName !== FUNDING_RESUME_PASS) {
      return;
    }
    await this.ensureScheduleStateRow();
    if (passName === PROBE_RELEASE_PASS) {
      await this.db
        .update(scheduleState)
        .set({ neonParkedProbesAtMs: 0 })
        .where(
          and(
            eq(scheduleState.id, SCHEDULE_STATE_ROW_ID),
            gt(scheduleState.neonParkedProbesAtMs, 0),
            lte(scheduleState.neonParkedProbesAtMs, startedAtMs),
          ),
        );
    } else {
      await this.db
        .update(scheduleState)
        .set({ neonFundingWaitsAtMs: 0 })
        .where(
          and(
            eq(scheduleState.id, SCHEDULE_STATE_ROW_ID),
            gt(scheduleState.neonFundingWaitsAtMs, 0),
            lte(scheduleState.neonFundingWaitsAtMs, startedAtMs),
          ),
        );
    }
  }

  private async hasProbeWaiters(
    sched: typeof scheduleState.$inferSelect,
  ): Promise<boolean> {
    if (sched.neonParkedProbesAtMs > 0) return true;
    const [parkedRun] = await this.db
      .select({ runId: activeRuns.runId })
      .from(activeRuns)
      .where(
        and(
          isNull(activeRuns.finishedAtMs),
          inArray(activeRuns.waitingCause, [...PROBE_WAIT_CAUSES]),
        ),
      )
      .limit(1);
    if (parkedRun) return true;
    const [parkedPass] = await this.db
      .select({ name: scheduledPasses.name })
      .from(scheduledPasses)
      .where(
        and(
          eq(scheduledPasses.state, "waiting"),
          inArray(scheduledPasses.waitCause, [...PROBE_WAIT_CAUSES]),
        ),
      )
      .limit(1);
    return Boolean(parkedPass);
  }

  private async hasFundingWaiters(
    sched: typeof scheduleState.$inferSelect,
  ): Promise<boolean> {
    if (sched.neonFundingWaitsAtMs > 0) return true;
    const [parkedRun] = await this.db
      .select({ runId: activeRuns.runId })
      .from(activeRuns)
      .where(
        and(
          isNull(activeRuns.finishedAtMs),
          eq(activeRuns.waitingCause, "funding"),
        ),
      )
      .limit(1);
    if (parkedRun) return true;
    const [parkedPass] = await this.db
      .select({ name: scheduledPasses.name })
      .from(scheduledPasses)
      .where(
        and(
          eq(scheduledPasses.state, "waiting"),
          eq(scheduledPasses.waitCause, "funding"),
        ),
      )
      .limit(1);
    if (parkedPass) return true;
    if (this.env.AI_GATEWAY_EGRESS) {
      try {
        const aiGate =
          await this.env.AI_GATEWAY_EGRESS.getByName(
            CUBBY_AI_GATEWAY_ID,
          ).providerGateState();
        if (aiGate.status === "funding" || aiGate.waitingRunCount > 0) {
          return true;
        }
      } catch {
        // SILENT: Best-effort gate inspection; Neon wait flag and active_runs remain primary.
      }
    }
    return false;
  }

  async passHistory(sinceMs?: number): Promise<PassHistoryEntry[]> {
    await this.ensureInitialized();
    const rows =
      sinceMs !== undefined
        ? await this.db
            .select()
            .from(passHistory)
            .where(gte(passHistory.doneAtMs, sinceMs))
            .orderBy(desc(passHistory.doneAtMs), desc(passHistory.id))
            .limit(PASS_HISTORY_LIMIT)
        : await this.db
            .select()
            .from(passHistory)
            .orderBy(desc(passHistory.doneAtMs), desc(passHistory.id))
            .limit(PASS_HISTORY_LIMIT);
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      startedAt: new Date(row.startedAtMs).toISOString(),
      doneAt: new Date(row.doneAtMs).toISOString(),
    }));
  }

  // --- Wake Recovery & Pending Kernel Wake ---

  private async retainRecovery(
    input: ArmWakeRecoveryInput,
    now = Date.now(),
  ): Promise<void> {
    const atMs = input.at ? Date.parse(input.at) : null;
    const nextAttemptAtMs = Math.max(
      now + RECOVERY_GRACE_MS,
      atMs !== null ? atMs + RECOVERY_GRACE_MS : 0,
    );
    await this.db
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
    await this.ensureInitialized();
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
    await this.rearmAlarm(now);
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
    await this.db
      .update(dirtySignal)
      .set({
        pendingWakeAtMs: Date.parse(at),
        pendingWakeToken: arm?.token ?? null,
      })
      .where(eq(dirtySignal.id, DIRTY_ROW_ID));
    if (arm) {
      await this.retainRecovery({ ...arm, at }, now);
      await this.rearmAlarm(now);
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
    await this.db
      .update(dirtySignal)
      .set({ pendingWakeAtMs: null, pendingWakeToken: null })
      .where(eq(dirtySignal.id, DIRTY_ROW_ID));
  }

  async hasPendingWakeRecovery(token: string): Promise<boolean> {
    await this.ensureInitialized();
    const [row] = await this.db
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
    await this.ensureInitialized();
    const unique = [...new Set(tokens)];
    if (!unique.length) return [];
    return this.ctx.storage.transactionSync(() => {
      const rows = this.db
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
      this.db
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
    await this.ensureInitialized();
    const unique = [...new Set(tokens)];
    if (!unique.length) return;
    await this.db
      .delete(wakeRecovery)
      .where(
        batchId
          ? and(
              inArray(wakeRecovery.token, unique),
              eq(wakeRecovery.replayBatchId, batchId),
            )
          : inArray(wakeRecovery.token, unique),
      );
    await this.rearmAlarm();
  }

  // --- Unified Scheduler Tick (alarm & watchdogTick) ---

  private async admitDaytimeSlot(now: number): Promise<{
    slotAdmitted: string | null;
    upkeepAdmittedDay: string | null;
  }> {
    const slotInfo = currentDaytimeSlot(now);
    const hourInfo = currentDaytimeHourSlot(now);
    if (!slotInfo) {
      return { slotAdmitted: null, upkeepAdmittedDay: null };
    }
    const sched = await this.ensureScheduleStateRow();
    let slotAdmitted: string | null = null;
    let upkeepAdmittedDay: string | null = null;

    // Daytime hourly Gmail new_mail discovery (07:00–22:00 PT; zero-Neon in quiet hours).
    if (hourInfo && (sched.lastGmailHourSlot ?? "") < hourInfo.slot) {
      await this.db
        .update(scheduleState)
        .set({ lastGmailHourSlot: hourInfo.slot })
        .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID));
      await this.schedulePass({
        name: "purchase.mailbox-discovery",
        key: "default",
        routine: true,
        activeStart: "restart",
        now,
      });
    }

    if ((sched.lastMailCheckSlot ?? "") < slotInfo.slot) {
      slotAdmitted = slotInfo.slot;
      await this.db
        .update(scheduleState)
        .set({
          lastMailCheckSlot: slotInfo.slot,
          lastOauthPruneSlot: slotInfo.slot,
        })
        .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID));

      const [probeWaiters, fundingWaiters] = await Promise.all([
        this.hasProbeWaiters(sched),
        this.hasFundingWaiters(sched),
      ]);

      const slotPasses: SchedulePassInput[] = [
        ...(probeWaiters
          ? [
              {
                name: PROBE_RELEASE_PASS,
                key: "default",
                routine: true,
                revive: true,
                now,
              } satisfies SchedulePassInput,
            ]
          : []),
        ...(fundingWaiters
          ? [
              {
                name: FUNDING_RESUME_PASS,
                key: "default",
                routine: true,
                revive: true,
                now,
              } satisfies SchedulePassInput,
            ]
          : []),
        {
          name: "shop.discovery",
          key: "default",
          routine: true,
          revive: true,
          now,
        },
        {
          name: "purchase.recorded-order-history",
          key: "default",
          routine: true,
          revive: true,
          activeStart: "restart",
          resultCursorField: "waitingFor",
          now,
        },
        {
          name: "oauth.prune",
          key: "default",
          routine: true,
          revive: true,
          now,
        },
      ];
      for (const spec of slotPasses) {
        await this.schedulePass(spec);
      }
      // Backstop Neon drain on every daytime slot admission (07:00 / 19:00 PT).
      await this.ensureDirtyRow();
      this.ctx.storage.transactionSync(() => {
        const [current] = this.db
          .select()
          .from(dirtySignal)
          .where(eq(dirtySignal.id, DIRTY_ROW_ID))
          .all();
        if (!current) return;
        const nextSeq = current.dirtySeq + 1;
        this.db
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

      // Prune failed ephemeral passes older than 7 days.
      await this.db
        .delete(scheduledPasses)
        .where(
          and(
            eq(scheduledPasses.ephemeral, 1),
            eq(scheduledPasses.state, "failed"),
            lt(
              scheduledPasses.updatedAtMs,
              now - FAILED_EPHEMERAL_PRUNE_AGE_MS,
            ),
          ),
        );

      // Also release any DO-parked passes/runs waiting on daytime probe causes.
      await this.wakeWaitingByCause({
        causes: ["configuration", "rendition", "sweep_turn"],
        now,
      });
    }

    if ((sched.lastUpkeepDay ?? "") < slotInfo.day) {
      upkeepAdmittedDay = slotInfo.day;
      await this.db
        .update(scheduleState)
        .set({ lastUpkeepDay: slotInfo.day })
        .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID));

      const upkeepPasses: SchedulePassInput[] = [
        {
          name: "runs.retire-hosted-turns",
          key: "default",
          routine: true,
          revive: true,
          activeStart: "restart",
          now,
        },
        { name: "retention", key: "default", routine: true, revive: true, now },
        {
          name: "kernel.recheck-cause",
          key: "default",
          routine: true,
          revive: true,
          now,
        },
        {
          name: "purchase.discovery",
          key: "default",
          routine: true,
          activeStart: "restart",
          now,
        },
        {
          name: "embedding.sync",
          key: "default",
          routine: true,
          revive: true,
          activeStart: "restart",
          now,
        },
        {
          name: "photo-embedding.sync",
          key: "default",
          routine: true,
          revive: true,
          activeStart: "restart",
          now,
        },
        {
          name: "derived.catch-up",
          key: "default",
          routine: false,
          activeStart: "restart",
          now,
        },
        {
          name: "derived.snapshot",
          key: "default",
          routine: true,
          priority: 10,
          activeStart: "restart",
          now,
        },
        {
          name: "daily.maintenance",
          key: "default",
          routine: true,
          revive: true,
          cursor: { householdDate: slotInfo.day },
          // Stagger 30 minutes past the 07:00 PT mail/Shop/embedding burst.
          availableAtMs: now + DAILY_MAINTENANCE_STAGGER_MINUTES * 60_000,
          now,
        },
        {
          name: STATEMENT_HISTORY_PASS,
          key: "default",
          routine: true,
          revive: true,
          now,
        },
      ];
      for (const spec of upkeepPasses) {
        await this.schedulePass(spec);
      }
    }

    return { slotAdmitted, upkeepAdmittedDay };
  }

  private async checkStaleRuns(now: number): Promise<number> {
    if (quietHoursEndAt(now) !== null) return 0;
    const sched = await this.ensureScheduleStateRow();
    if (
      sched.lastStaleRunCheckMs !== null &&
      now - sched.lastStaleRunCheckMs < STALE_RUN_CHECK_INTERVAL_MS
    ) {
      return 0;
    }
    await this.db
      .update(scheduleState)
      .set({ lastStaleRunCheckMs: now })
      .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID));

    const active = await this.db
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
    if (!stale.length || !this.env.RUN) return 0;
    const results = await Promise.allSettled(
      stale.map(async (run) => {
        const stub = this.env.RUN.getByName(run.runId);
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

  private async reapExpiredPassClaims(now: number): Promise<void> {
    const expired = await this.db
      .select()
      .from(scheduledPasses)
      .where(
        and(
          eq(scheduledPasses.state, "running"),
          isNotNull(scheduledPasses.claimDeadlineMs),
          lte(scheduledPasses.claimDeadlineMs, now),
        ),
      );
    for (const row of expired) {
      const nextAttempts = row.attempts + 1;
      const exhausted = nextAttempts >= row.maxAttempts;
      await this.db
        .update(scheduledPasses)
        .set({
          state: exhausted ? "failed" : "waiting",
          nextDueAtMs: exhausted ? null : now + backoffMs(nextAttempts),
          claimToken: null,
          claimDeadlineMs: null,
          attempts: nextAttempts,
          transientFailures: 0,
          lastError: "ClaimLapsedError: claim lease expired",
          updatedAtMs: now,
        })
        .where(
          and(
            eq(scheduledPasses.name, row.name),
            eq(scheduledPasses.key, row.key),
            eq(scheduledPasses.claimToken, row.claimToken!),
          ),
        );
    }
  }

  /** Direct zero-Neon execution for calendar.invalidate using lazy imports so workers tests stay hermetic. */
  private async runDueCalendarInvalidations(now: number): Promise<void> {
    const due = await this.db
      .select()
      .from(scheduledPasses)
      .where(
        and(
          eq(scheduledPasses.name, CALENDAR_INVALIDATE_PASS),
          inArray(scheduledPasses.state, ["due", "waiting"]),
          isNotNull(scheduledPasses.nextDueAtMs),
          lte(scheduledPasses.nextDueAtMs, now),
          isNull(scheduledPasses.claimToken),
        ),
      );
    if (!due.length) return;

    const { calendarFeedStateFor } = await this.loaders.loadCalendarClient();

    for (const row of due) {
      const parsed = calendarInvalidateCursorSchema.safeParse(
        parseJson(row.cursorJson),
      );
      if (!parsed.success) {
        await this.db
          .delete(scheduledPasses)
          .where(
            and(
              eq(scheduledPasses.name, row.name),
              eq(scheduledPasses.key, row.key),
            ),
          );
        continue;
      }
      const startedAt = Date.now();
      try {
        await withCfEnv(this.env, async () => {
          const feed = await calendarFeedStateFor(parsed.data.origin);
          await feed.markDirty(parsed.data.reason);
        });
        await this.recordPassHistory(row.name, startedAt, Date.now());
        await this.db
          .delete(scheduledPasses)
          .where(
            and(
              eq(scheduledPasses.name, row.name),
              eq(scheduledPasses.key, row.key),
            ),
          );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const nextAttempts = row.attempts + 1;
        const exhausted = nextAttempts >= row.maxAttempts;
        await this.db
          .update(scheduledPasses)
          .set({
            state: exhausted ? "failed" : "waiting",
            nextDueAtMs: exhausted ? null : now + backoffMs(nextAttempts),
            attempts: nextAttempts,
            lastError: message,
            updatedAtMs: Date.now(),
          })
          .where(
            and(
              eq(scheduledPasses.name, row.name),
              eq(scheduledPasses.key, row.key),
            ),
          );
        log.warn("calendar_invalidate_direct_failed", {
          key: row.key,
          error: message,
        });
      }
    }
  }

  private async replayDueWakeRecoveries(now: number): Promise<boolean> {
    const due = await this.db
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
        await this.db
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
      await this.db
        .update(wakeRecovery)
        .set({
          attempts: wake.attempts + 1,
          nextAttemptAtMs: now + delay,
          replayBatchId: batchId,
          replayClaimed: 0,
        })
        .where(eq(wakeRecovery.token, wake.token));
    }

    if (!this.env.BACKGROUND_QUEUE) return false;
    try {
      await this.env.BACKGROUND_QUEUE.sendBatch([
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

  private selectFairDuePasses(
    candidates: readonly (typeof scheduledPasses.$inferSelect)[],
    capacity: number,
  ): (typeof scheduledPasses.$inferSelect)[] {
    if (capacity <= 0 || candidates.length === 0) return [];
    const byName = new Map<string, (typeof scheduledPasses.$inferSelect)[]>();
    for (const row of candidates) {
      const group = byName.get(row.name);
      if (group) group.push(row);
      else byName.set(row.name, [row]);
    }
    const buckets: FairShareBucket<(typeof scheduledPasses.$inferSelect)[]>[] =
      [];
    for (const [name, rows] of byName) {
      const head = rows[0]!;
      const weight =
        head.routine === 0
          ? head.priority > 0
            ? 4
            : 3
          : head.priority > 0
            ? 2
            : 1;
      buckets.push({
        id: name,
        item: rows,
        weight,
        maxSlots: rows.length,
      });
    }
    const allocations = allocateFairSlots(
      buckets,
      capacity,
      this.passFairState,
    );
    const selected: (typeof scheduledPasses.$inferSelect)[] = [];
    for (const allocation of allocations) {
      selected.push(...allocation.item.slice(0, allocation.slots));
    }
    selected.sort(
      (a, b) =>
        a.routine - b.routine ||
        b.priority - a.priority ||
        (a.nextDueAtMs ?? 0) - (b.nextDueAtMs ?? 0) ||
        a.name.localeCompare(b.name) ||
        a.key.localeCompare(b.key),
    );
    return selected;
  }

  private async runSchedulerTick(
    now: number,
    options: { includeDaytimeSlot?: boolean } = {},
  ): Promise<WatchdogTickResult> {
    await this.ensureInitialized();

    const { slotAdmitted, upkeepAdmittedDay } =
      await this.admitDaytimeSlot(now);
    const staleRunsWoken = await this.checkStaleRuns(now);
    await this.reapExpiredPassClaims(now);
    await this.runDueCalendarInvalidations(now);
    const replayed = await this.replayDueWakeRecoveries(now);

    const inQuiet = quietHoursEndAt(now) !== null;
    const dirty = await this.ensureDirtyRow();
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

    const activeRunningRows = await this.db
      .select({ name: scheduledPasses.name })
      .from(scheduledPasses)
      .where(
        and(
          eq(scheduledPasses.state, "running"),
          isNotNull(scheduledPasses.claimDeadlineMs),
          gt(scheduledPasses.claimDeadlineMs, now),
        ),
      );
    const passClaimCapacity = Math.max(
      0,
      DISPATCH_PASS_BATCH_SIZE - activeRunningRows.length,
    );

    const candidatePassRows: (typeof scheduledPasses.$inferSelect)[] = [];
    if (passClaimCapacity > 0) {
      const duePassWhere = and(
        ne(scheduledPasses.name, CALENDAR_INVALIDATE_PASS),
        inArray(scheduledPasses.state, ["due", "waiting"]),
        isNotNull(scheduledPasses.nextDueAtMs),
        lte(scheduledPasses.nextDueAtMs, now),
        isNull(scheduledPasses.claimToken),
        ...(inQuiet
          ? [
              or(
                eq(scheduledPasses.routine, 0),
                isNotNull(scheduledPasses.admittedAtMs),
              ),
            ]
          : []),
      );
      const dueNames = await this.db
        .selectDistinct({ name: scheduledPasses.name })
        .from(scheduledPasses)
        .where(duePassWhere)
        .orderBy(asc(scheduledPasses.name));
      for (const { name } of dueNames) {
        const rows = await this.db
          .select()
          .from(scheduledPasses)
          .where(and(duePassWhere, eq(scheduledPasses.name, name)))
          .orderBy(
            asc(scheduledPasses.routine),
            desc(scheduledPasses.priority),
            asc(scheduledPasses.nextDueAtMs),
            asc(scheduledPasses.key),
          )
          .limit(passClaimCapacity);
        candidatePassRows.push(...rows);
      }
    }
    const duePassRows = this.selectFairDuePasses(
      candidatePassRows,
      passClaimCapacity,
    );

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
        const claimed: {
          row: typeof scheduledPasses.$inferSelect;
          token: string;
        }[] = [];
        for (const row of duePassRows) {
          const token = crypto.randomUUID();
          const deadlineMs = now + PASS_CLAIM_LEASE_MS;
          await this.db
            .update(scheduledPasses)
            .set({
              state: "running",
              claimToken: token,
              claimDeadlineMs: deadlineMs,
              lastStartedAtMs: now,
              admittedAtMs: row.admittedAtMs ?? now,
              waitCause: null,
              censusStartedAtMs:
                row.restartFloorMs !== null && row.censusStartedAtMs === null
                  ? now
                  : row.censusStartedAtMs,
              updatedAtMs: now,
            })
            .where(
              and(
                eq(scheduledPasses.name, row.name),
                eq(scheduledPasses.key, row.key),
                isNull(scheduledPasses.claimToken),
              ),
            );
          claimed.push({ row, token });
        }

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
            this.ctx.storage.transactionSync(() => {
              const [live] = this.db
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
                this.db
                  .update(dirtySignal)
                  .set(clearFields)
                  .where(eq(dirtySignal.id, DIRTY_ROW_ID))
                  .run();
              }
            });
          }
        } catch (error) {
          // Roll back reserved claims so they can be retried after backoff
          for (const { row, token } of claimed) {
            await this.db
              .update(scheduledPasses)
              .set({
                state: "due",
                claimToken: null,
                claimDeadlineMs: null,
                updatedAtMs: now,
              })
              .where(
                and(
                  eq(scheduledPasses.name, row.name),
                  eq(scheduledPasses.key, row.key),
                  eq(scheduledPasses.claimToken, token),
                ),
              );
          }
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
