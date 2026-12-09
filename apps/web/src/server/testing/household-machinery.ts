import type {
  KernelJson,
  KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import type {
  ActiveRunSummary,
  MachineryDirtyStatus,
} from "@cubby/schemas/provider-gate";
import { DISPATCH_PASS_BATCH_SIZE } from "@cubby/schemas/queue-messages";
import { fromPartial } from "@total-typescript/shoehorn";
import { z } from "zod";

import {
  admissionClockOffset,
  currentDaytimeHourSlot as householdCurrentDaytimeHourSlot,
  householdDateTime,
  householdLocalDate,
  quietHoursEnd,
} from "~/lib/household-date";
import {
  kernelWakeOfferWins,
  type KernelWakeMarker,
} from "~/server/machinery/household/kernel-wake";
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
} from "~/server/machinery/household/rpc";
import { DAILY_MAINTENANCE_STAGGER_MINUTES } from "~/server/machinery/schedule-descriptors";

const HOT_FINISHED_RUN_LIMIT = 100;
const PASS_HISTORY_LIMIT = 500;
const DURATION_HISTORY_LIMIT = 12;
const PASS_CLAIM_LEASE_MS = 180_000;
const DEFAULT_MAX_ATTEMPTS = 5;
const PASS_TRANSIENT_FAILURES_PER_ATTEMPT = 5;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 60 * 60_000;
const STALE_RUN_GRACE_MS = 15 * 60_000;
const DRAIN_PASS = "household.drain";
const STATEMENT_HISTORY_PASS = "statement.classify-history";
const IMAGE_METADATA_PASS = "image.metadata";
const PROBE_RELEASE_PASS = "probe.release";
const FUNDING_RESUME_PASS = "funding.resume";
const PROBE_WAIT_CAUSES = new Set<KernelWaitCause>([
  "configuration",
  "rendition",
  "sweep_turn",
]);

const STALLED_QUIET_HOURS_WAIT_CAUSES = new Set<KernelWaitCause>([
  "rate_limited",
  "rate_limit",
  "provider_capacity",
  "funding",
  "gate_contention",
  "coordinator_slots_full",
]);

const drainProgressSchema = z.object({
  id: z.string().min(1),
  phase: z.enum(["admitting", "draining", "idle", "failed"]),
  startedAt: z.string().min(1),
  processed: z.number().int().nonnegative(),
});

function backoffMs(attempts: number): number {
  return Math.min(
    BACKOFF_MAX_MS,
    BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1),
  );
}

function quietHoursEndAt(ms: number): number | null {
  const offset = admissionClockOffset();
  const end = quietHoursEnd(new Date(ms + offset));
  return end ? end.getTime() - offset : null;
}

function currentDaytimeSlot(now: number): { day: string; slot: string } | null {
  const offset = admissionClockOffset();
  const effective = new Date(now + offset);
  if (quietHoursEnd(effective) !== null) return null;
  const day = householdLocalDate(effective);
  const evening = householdDateTime(day, 19 * 60);
  return { day, slot: effective >= evening ? `${day}/19` : `${day}/07` };
}

function currentDaytimeHourSlot(
  now: number,
): { day: string; hour: number; slot: string } | null {
  const offset = admissionClockOffset();
  return householdCurrentDaytimeHourSlot(new Date(now + offset));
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

function passKey(name: string, key: string): string {
  return `${name}\u0000${key}`;
}

/**
 * In-memory `HOUSEHOLD_MACHINERY` fake for Node integration tests.
 * Implements the full `HouseholdMachineryRpc` surface plus `claimDuePasses`
 * so tests can drive `runDispatchedPass` deterministically without Miniflare.
 */
export class HouseholdMachineryFake implements HouseholdMachineryRpc {
  readonly runs = new Map<string, ActiveRunSummary>();
  readonly passes = new Map<string, ScheduledPassEntry>();
  readonly slots = new Map<
    string,
    { expiresAtMs: number; acquiredAtMs: number }
  >();
  readonly recoveries = new Map<string, ArmWakeRecoveryInput>();
  readonly claimedRecoveries = new Set<string>();
  readonly history: PassHistoryEntry[] = [];
  readonly wokenRuns: { runId: string; reason: string }[] = [];
  kernelWake: KernelWakeMarker | undefined;

  dirtyState: {
    neonHasDirty: boolean;
    dirtySeq: number;
    immediateDirtySeq: number;
    routineDirtySeq: number;
    lastNotifiedAtMs: number | null;
    lastDrainedAtMs: number | null;
    immediateDirty: boolean;
    routineDirty: boolean;
    nextImmediateWakeAtMs: number | null;
    nextRoutineWakeAtMs: number | null;
  } = {
    neonHasDirty: false,
    dirtySeq: 0,
    immediateDirtySeq: 0,
    routineDirtySeq: 0,
    lastNotifiedAtMs: null,
    lastDrainedAtMs: null,
    immediateDirty: false,
    routineDirty: false,
    nextImmediateWakeAtMs: null,
    nextRoutineWakeAtMs: null,
  };

  schedule: {
    lastMailCheckSlot: string | null;
    lastGmailHourSlot: string | null;
    lastUpkeepDay: string | null;
    lastOauthPruneSlot: string | null;
    lastStaleRunCheckMs: number | null;
    neonParkedProbesAtMs: number;
    neonFundingWaitsAtMs: number;
  } = {
    lastMailCheckSlot: null,
    lastGmailHourSlot: null,
    lastUpkeepDay: null,
    lastOauthPruneSlot: null,
    lastStaleRunCheckMs: null,
    neonParkedProbesAtMs: 0,
    neonFundingWaitsAtMs: 0,
  };

  private nextHistoryId = 1;
  private readonly fundingWokenPasses = new Set<string>();

  /** The `HOUSEHOLD_MACHINERY` binding for `setCfEnv`. */
  get namespace(): Env["HOUSEHOLD_MACHINERY"] {
    return fromPartial({
      getByName: () => this,
      idFromName: (name: string) => name,
      get: () => this,
    });
  }

  // --- Active Runs ---

  async upsertRun(summary: ActiveRunSummary): Promise<void> {
    this.runs.set(summary.runId, { ...summary });
  }

  async finishRun(summary: ActiveRunSummary): Promise<void> {
    const finishedAt = summary.finishedAt ?? new Date().toISOString();
    this.runs.set(summary.runId, { ...summary, finishedAt });
    const finished = [...this.runs.values()]
      .filter((r) => r.finishedAt !== null)
      .sort(
        (a, b) =>
          Date.parse(b.finishedAt!) - Date.parse(a.finishedAt!) ||
          Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
      );
    for (const stale of finished.slice(HOT_FINISHED_RUN_LIMIT)) {
      this.runs.delete(stale.runId);
    }
  }

  async getRun(runIdOrShortcode: string): Promise<ActiveRunSummary | null> {
    const byId = this.runs.get(runIdOrShortcode);
    if (byId) return { ...byId };
    for (const run of this.runs.values()) {
      if (run.shortcode === runIdOrShortcode) return { ...run };
    }
    return null;
  }

  async listRuns(
    options: { includeFinished?: boolean; limit?: number } = {},
  ): Promise<ActiveRunSummary[]> {
    const includeFinished = options.includeFinished ?? true;
    const limit = Math.max(1, Math.min(200, options.limit ?? 100));
    return [...this.runs.values()]
      .filter((r) => includeFinished || r.finishedAt === null)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  // --- Coordinator Slots ---

  async acquireCoordinatorSlot(
    runId: string,
    options?: { maxSlots?: number; leaseMs?: number; now?: number },
  ): Promise<CoordinatorSlotResult> {
    const now = options?.now ?? Date.now();
    const maxSlots = Math.max(1, options?.maxSlots ?? 4);
    const leaseMs = Math.max(15_000, options?.leaseMs ?? 180_000);
    const expiresAtMs = now + leaseMs;
    for (const [id, slot] of this.slots) {
      if (slot.expiresAtMs <= now) this.slots.delete(id);
    }
    if (!this.slots.has(runId) && this.slots.size >= maxSlots) {
      let earliestExpiry = expiresAtMs;
      for (const slot of this.slots.values()) {
        earliestExpiry = Math.min(earliestExpiry, slot.expiresAtMs);
      }
      return {
        ok: false,
        retryAtMs: Math.min(earliestExpiry, now + 15_000),
        activeCount: this.slots.size,
      };
    }
    this.slots.set(runId, { expiresAtMs, acquiredAtMs: now });
    return { ok: true, expiresAtMs };
  }

  async releaseCoordinatorSlot(runId: string): Promise<void> {
    this.slots.delete(runId);
  }

  // --- Dirty Signal ---

  async notifyDirty(
    input?: number | NotifyDirtyInput,
  ): Promise<MachineryDirtyStatus> {
    const opts = typeof input === "number" ? { now: input } : (input ?? {});
    const now = opts.now ?? Date.now();
    const routine = opts.routine === true;
    const nextSeq = this.dirtyState.dirtySeq + 1;
    this.dirtyState.neonHasDirty = true;
    this.dirtyState.dirtySeq = nextSeq;
    this.dirtyState.lastNotifiedAtMs = now;
    if (routine) {
      this.dirtyState.routineDirty = true;
      this.dirtyState.routineDirtySeq = nextSeq;
    } else {
      this.dirtyState.immediateDirty = true;
      this.dirtyState.immediateDirtySeq = nextSeq;
    }
    return this.dirtyStatus();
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
    const minNonNull = (a: number | null, b: number | null): number | null =>
      a === null ? b : b === null ? a : Math.min(a, b);
    const stale =
      opts.dirtySeq !== undefined
        ? this.dirtyState.dirtySeq > opts.dirtySeq
        : (this.dirtyState.lastNotifiedAtMs ?? 0) > drainStartedAtMs ||
          (this.dirtyState.lastDrainedAtMs ?? 0) > drainStartedAtMs;
    const preserveRoutine = stale || !routineDrained;
    const immediateDirty =
      exhausted || (stale && this.dirtyState.immediateDirty);
    const routineDirty = preserveRoutine && this.dirtyState.routineDirty;
    const nextImmediateWakeAtMs = stale
      ? minNonNull(this.dirtyState.nextImmediateWakeAtMs, incomingNextImmediate)
      : incomingNextImmediate;
    const nextRoutineWakeAtMs = preserveRoutine
      ? minNonNull(this.dirtyState.nextRoutineWakeAtMs, incomingNextRoutine)
      : incomingNextRoutine;
    const immediateWakeTightened =
      nextImmediateWakeAtMs !== null &&
      nextImmediateWakeAtMs !== this.dirtyState.nextImmediateWakeAtMs;
    const routineWakeTightened =
      nextRoutineWakeAtMs !== null &&
      nextRoutineWakeAtMs !== this.dirtyState.nextRoutineWakeAtMs;
    const bumpsSeq =
      exhausted || immediateWakeTightened || routineWakeTightened;
    const nextDirtySeq = bumpsSeq
      ? this.dirtyState.dirtySeq + 1
      : this.dirtyState.dirtySeq;
    const nextLastDrainedAtMs =
      !stale || bumpsSeq
        ? Math.max(this.dirtyState.lastDrainedAtMs ?? 0, now)
        : this.dirtyState.lastDrainedAtMs;
    this.dirtyState.lastDrainedAtMs = nextLastDrainedAtMs;
    this.dirtyState.dirtySeq = nextDirtySeq;
    if (exhausted) this.dirtyState.immediateDirtySeq = nextDirtySeq;
    this.dirtyState.immediateDirty = immediateDirty;
    this.dirtyState.routineDirty = routineDirty;
    this.dirtyState.nextImmediateWakeAtMs = nextImmediateWakeAtMs;
    this.dirtyState.nextRoutineWakeAtMs = nextRoutineWakeAtMs;
    this.dirtyState.neonHasDirty =
      immediateDirty ||
      routineDirty ||
      nextImmediateWakeAtMs !== null ||
      nextRoutineWakeAtMs !== null;
    return this.dirtyStatus();
  }

  async dirtyStatus(): Promise<MachineryDirtyStatus> {
    return {
      neonHasDirty: this.dirtyState.neonHasDirty,
      lastNotifiedAt: toIso(this.dirtyState.lastNotifiedAtMs),
      lastDrainedAt: toIso(this.dirtyState.lastDrainedAtMs),
    };
  }

  // --- Scheduled Passes ---

  private computeQuietWait(
    dueAtMs: number | null,
    now: number,
    routine: boolean,
    admittedAt: string | null,
  ): KernelWaitCause | null {
    if (!routine || admittedAt !== null || dueAtMs === null) return null;
    const quietEnd = quietHoursEndAt(Math.max(dueAtMs, now));
    return quietEnd !== null && quietEnd > dueAtMs ? "quiet_hours" : null;
  }

  private scheduleFreshPass(
    input: SchedulePassInput,
    key: string,
    now: number,
    routine: boolean,
    availableAtMs: number,
    existing?: ScheduledPassEntry,
  ): SchedulePassResult {
    const mapKey = passKey(input.name, key);
    const priority = Math.max(input.priority ?? 0, existing?.priority ?? 0);
    const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const ephemeral = Boolean(input.ephemeral || existing?.ephemeral);
    const restartFloorMs =
      input.restartFloorMs ?? existing?.restartFloorMs ?? null;
    const censusMs = existing?.censusStartedAt
      ? Date.parse(existing.censusStartedAt)
      : null;
    const freshDueAtMs =
      restartFloorMs && censusMs !== null
        ? Math.max(availableAtMs, censusMs + restartFloorMs)
        : availableAtMs;
    const admittedAt = routine ? null : new Date(now).toISOString();
    const waitCause = this.computeQuietWait(
      freshDueAtMs,
      now,
      routine,
      admittedAt,
    );
    const state: ScheduledPassState =
      freshDueAtMs <= now && waitCause === null ? "due" : "waiting";

    this.fundingWokenPasses.delete(mapKey);
    this.passes.set(mapKey, {
      name: input.name,
      key,
      state,
      routine,
      priority,
      admittedAt,
      nextDueAt: toIso(freshDueAtMs),
      waitCause,
      yieldedToDaylight: false,
      claimToken: null,
      claimDeadline: null,
      attempts: 0,
      maxAttempts,
      transientFailures: 0,
      lastStartedAt: existing?.lastStartedAt ?? null,
      lastDoneAt: existing?.lastDoneAt ?? null,
      lastError: null,
      durationHistory: existing?.durationHistory ?? [],
      cursor: existing
        ? mergeResultCursorField(
            input.cursor ?? null,
            existing.cursor,
            input.resultCursorField,
          )
        : (input.cursor ?? null),
      restartPending: false,
      restartCursor: null,
      restartFloorMs,
      censusStartedAt: null,
      ephemeral,
      updatedAt: new Date(now).toISOString(),
    });
    return {
      scheduled: true,
      live: true,
      state,
      nextDueAt: toIso(freshDueAtMs),
    };
  }

  private applyActiveStartPolicy(
    updated: ScheduledPassEntry,
    nextDueAtMs: number | null,
    input: SchedulePassInput,
    now: number,
    availableAtMs: number,
    memberRequested: boolean,
  ): number | null {
    const isRunning = updated.claimToken !== null;
    if (input.activeStart === "restart-now") {
      if (!isRunning) {
        updated.cursor = input.cursor ?? null;
        updated.restartPending = false;
        updated.restartCursor = null;
        updated.waitCause = null;
        return Math.min(nextDueAtMs ?? now, availableAtMs, now);
      }
      updated.restartPending = true;
      updated.restartCursor = input.cursor ?? null;
      return nextDueAtMs;
    }
    if (input.activeStart === "restart-on-member") {
      if (!memberRequested) return nextDueAtMs;
      if (!isRunning) {
        updated.cursor =
          isJsonObject(updated.cursor) && isJsonObject(input.cursor)
            ? { ...updated.cursor, ...input.cursor }
            : (input.cursor ?? updated.cursor);
        return Math.min(nextDueAtMs ?? now, availableAtMs);
      }
      updated.restartPending = true;
      updated.restartCursor = input.cursor ?? null;
      return nextDueAtMs;
    }
    if (input.activeStart === "restart") {
      const hasStarted =
        isRunning ||
        updated.restartPending ||
        updated.censusStartedAt !== null ||
        (isJsonObject(updated.cursor) &&
          typeof updated.cursor.startedAt === "string");
      if (hasStarted) {
        updated.restartPending = true;
        updated.restartCursor = input.cursor ?? null;
      }
    }
    return nextDueAtMs;
  }

  async schedulePass(input: SchedulePassInput): Promise<SchedulePassResult> {
    const now = input.now ?? Date.now();
    const key = input.key ?? "default";
    const memberRequested = input.memberRequested === true;
    const routine = memberRequested ? false : (input.routine ?? true);
    const availableAtMs = input.availableAtMs ?? now;
    const mapKey = passKey(input.name, key);
    const existing = this.passes.get(mapKey);

    if (!existing || existing.state === "idle") {
      return this.scheduleFreshPass(
        input,
        key,
        now,
        routine,
        availableAtMs,
        existing,
      );
    }

    return this.scheduleLivePass(
      existing,
      mapKey,
      input,
      now,
      routine,
      memberRequested,
      availableAtMs,
    );
  }

  private scheduleLivePass(
    existing: ScheduledPassEntry,
    mapKey: string,
    input: SchedulePassInput,
    now: number,
    routine: boolean,
    memberRequested: boolean,
    availableAtMs: number,
  ): SchedulePassResult {
    if (input.coalesce) {
      const alreadyQueued =
        existing.claimToken === null &&
        existing.censusStartedAt === null &&
        !existing.restartPending &&
        existing.state !== "failed";
      if (alreadyQueued || existing.restartPending) {
        return {
          scheduled: false,
          live: existing.state !== "failed",
          state: existing.state,
          nextDueAt: existing.nextDueAt,
        };
      }
    }

    const isExhausted =
      existing.state === "failed" || existing.attempts >= existing.maxAttempts;
    const reviving = input.revive === true && isExhausted;
    if (isExhausted && !reviving && !memberRequested) {
      return {
        scheduled: false,
        live: false,
        state: "failed",
        nextDueAt: existing.nextDueAt,
      };
    }

    const updated: ScheduledPassEntry = { ...existing };
    let nextDueAtMs = updated.nextDueAt ? Date.parse(updated.nextDueAt) : null;

    if (reviving || (isExhausted && memberRequested)) {
      updated.attempts = 0;
      updated.transientFailures = 0;
      updated.claimToken = null;
      updated.claimDeadline = null;
      if (memberRequested) updated.lastError = null;
      if (nextDueAtMs === null || availableAtMs < nextDueAtMs) {
        nextDueAtMs = availableAtMs;
      }
      if (updated.waitCause === "quiet_hours") updated.waitCause = null;
    }

    if (memberRequested || !routine) {
      updated.routine = false;
      updated.admittedAt = updated.admittedAt ?? new Date(now).toISOString();
      updated.yieldedToDaylight = false;
      if (updated.waitCause === "quiet_hours") updated.waitCause = null;
    }

    nextDueAtMs = this.applyActiveStartPolicy(
      updated,
      nextDueAtMs,
      input,
      now,
      availableAtMs,
      memberRequested,
    );

    const keepsWait =
      !memberRequested &&
      !reviving &&
      (updated.waitCause === "funding" ||
        nextDueAtMs === null ||
        (updated.claimToken === null &&
          updated.waitCause === null &&
          updated.transientFailures > 0 &&
          nextDueAtMs > now));

    if (!keepsWait && (!input.activeStart || reviving || memberRequested)) {
      nextDueAtMs =
        nextDueAtMs !== null
          ? Math.min(nextDueAtMs, availableAtMs)
          : availableAtMs;
    }

    if (updated.waitCause === null) {
      updated.waitCause = this.computeQuietWait(
        nextDueAtMs,
        now,
        updated.routine,
        updated.admittedAt,
      );
    }

    updated.state =
      updated.claimToken !== null
        ? "running"
        : nextDueAtMs !== null &&
            nextDueAtMs <= now &&
            updated.waitCause === null
          ? "due"
          : "waiting";
    updated.priority = Math.max(input.priority ?? 0, updated.priority);
    updated.maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    updated.nextDueAt = toIso(nextDueAtMs);
    updated.restartFloorMs = input.restartFloorMs ?? updated.restartFloorMs;
    updated.ephemeral = Boolean(input.ephemeral || updated.ephemeral);
    updated.updatedAt = new Date(now).toISOString();
    if (updated.claimToken === null) {
      this.fundingWokenPasses.delete(mapKey);
    }
    this.passes.set(mapKey, updated);

    return {
      scheduled: true,
      live: true,
      state: updated.state,
      nextDueAt: updated.nextDueAt,
    };
  }

  /** Test helper: claim currently due passes so integration tests can invoke `runDispatchedPass`. */
  claimDuePasses(
    now = Date.now(),
    limit = DISPATCH_PASS_BATCH_SIZE,
  ): { name: string; key: string; token: string }[] {
    const inQuiet = quietHoursEndAt(now) !== null;
    const due = [...this.passes.values()]
      .filter((row) => {
        if (row.state !== "due" && row.state !== "waiting") return false;
        if (row.claimToken !== null || row.nextDueAt === null) return false;
        if (Date.parse(row.nextDueAt) > now) return false;
        if (inQuiet && row.routine && row.admittedAt === null) return false;
        return true;
      })
      .sort(
        (a, b) =>
          Number(a.routine) - Number(b.routine) ||
          b.priority - a.priority ||
          Date.parse(a.nextDueAt!) - Date.parse(b.nextDueAt!) ||
          a.name.localeCompare(b.name) ||
          a.key.localeCompare(b.key),
      )
      .slice(0, limit);

    return due.map((row) => {
      const token = crypto.randomUUID();
      this.fundingWokenPasses.delete(passKey(row.name, row.key));
      row.state = "running";
      row.claimToken = token;
      row.claimDeadline = new Date(now + PASS_CLAIM_LEASE_MS).toISOString();
      row.lastStartedAt = new Date(now).toISOString();
      row.admittedAt = row.admittedAt ?? new Date(now).toISOString();
      row.waitCause = null;
      if (row.restartFloorMs !== null && row.censusStartedAt === null) {
        row.censusStartedAt = new Date(now).toISOString();
      }
      row.updatedAt = new Date(now).toISOString();
      return { name: row.name, key: row.key, token };
    });
  }

  private pushHistory(name: string, startedAt: string, doneAt: string) {
    this.history.unshift({
      id: this.nextHistoryId++,
      name,
      startedAt,
      doneAt,
    });
    if (this.history.length > PASS_HISTORY_LIMIT) {
      this.history.length = PASS_HISTORY_LIMIT;
    }
  }

  private clearCompletedParkedCause(passName: string, startedAtMs: number) {
    if (
      passName === PROBE_RELEASE_PASS &&
      this.schedule.neonParkedProbesAtMs > 0 &&
      this.schedule.neonParkedProbesAtMs <= startedAtMs
    ) {
      this.schedule.neonParkedProbesAtMs = 0;
    } else if (
      passName === FUNDING_RESUME_PASS &&
      this.schedule.neonFundingWaitsAtMs > 0 &&
      this.schedule.neonFundingWaitsAtMs <= startedAtMs
    ) {
      this.schedule.neonFundingWaitsAtMs = 0;
    }
  }

  private settlePassOk(
    mapKey: string,
    row: ScheduledPassEntry,
    input: SettlePassInput,
    now: number,
    durationHistory: ScheduledPassEntry["durationHistory"],
  ): SettlePassResult {
    const fundingWoken = this.fundingWokenPasses.delete(mapKey);
    const hasRestart = row.restartPending;
    const shouldRestart = hasRestart && (input.done || row.name === DRAIN_PASS);

    if (input.done && !shouldRestart) {
      const startedAtMs = row.lastStartedAt
        ? Date.parse(row.lastStartedAt)
        : now;
      this.pushHistory(
        row.name,
        row.lastStartedAt ?? new Date(now).toISOString(),
        new Date(now).toISOString(),
      );
      this.clearCompletedParkedCause(row.name, startedAtMs);
      if (row.ephemeral) {
        this.passes.delete(mapKey);
        return { accepted: true, state: "deleted", nextDueAt: null };
      }
      this.passes.set(mapKey, {
        ...row,
        state: "idle",
        cursor: input.cursor,
        nextDueAt: null,
        waitCause: null,
        yieldedToDaylight: false,
        admittedAt: null,
        claimToken: null,
        claimDeadline: null,
        attempts: 0,
        transientFailures: 0,
        lastDoneAt: new Date(now).toISOString(),
        lastError: input.error ?? null,
        durationHistory,
        restartPending: false,
        restartCursor: null,
        updatedAt: new Date(now).toISOString(),
      });
      return { accepted: true, state: "idle", nextDueAt: null };
    }

    if (shouldRestart) {
      if (input.done) {
        this.pushHistory(
          row.name,
          row.lastStartedAt ?? new Date(now).toISOString(),
          new Date(now).toISOString(),
        );
      }
      const baseRestart =
        input.restartCursorOverride !== undefined
          ? input.restartCursorOverride
          : row.restartCursor;
      const mergedCursor = mergeResultCursorField(
        baseRestart,
        input.cursor,
        input.resultCursorField,
      );
      const due =
        row.restartFloorMs && row.censusStartedAt
          ? Math.max(now, Date.parse(row.censusStartedAt) + row.restartFloorMs)
          : now;
      const admittedAt = row.routine
        ? null
        : (row.admittedAt ?? new Date(now).toISOString());
      const waitCause = this.computeQuietWait(
        due,
        now,
        row.routine,
        admittedAt,
      );
      const nextState: ScheduledPassState =
        due <= now && waitCause === null ? "due" : "waiting";

      this.passes.set(mapKey, {
        ...row,
        state: nextState,
        cursor: mergedCursor,
        nextDueAt: toIso(due),
        waitCause,
        yieldedToDaylight: false,
        admittedAt,
        claimToken: null,
        claimDeadline: null,
        attempts: 0,
        transientFailures: 0,
        lastDoneAt: input.done ? new Date(now).toISOString() : row.lastDoneAt,
        lastError: input.error ?? null,
        durationHistory,
        restartPending: false,
        restartCursor: null,
        censusStartedAt: null,
        updatedAt: new Date(now).toISOString(),
      });
      return { accepted: true, state: nextState, nextDueAt: toIso(due) };
    }

    if (input.waitCause === "funding" && fundingWoken) {
      return this.settleFundingReleasedPass(
        mapKey,
        row,
        input,
        now,
        durationHistory,
        hasRestart,
      );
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
    const nextAdmittedAt = releasesAdmission ? null : row.admittedAt;
    const nextRoutine =
      yieldedToDaylight || input.waitForDaylight === true ? true : row.routine;

    const waitCause: KernelWaitCause | null =
      input.waitCause ??
      (yieldedToDaylight || input.waitForDaylight === true
        ? "quiet_hours"
        : this.computeQuietWait(nextDueAtMs, now, nextRoutine, nextAdmittedAt));

    const nextState: ScheduledPassState =
      nextDueAtMs !== null && nextDueAtMs <= now && waitCause === null
        ? "due"
        : "waiting";

    this.passes.set(mapKey, {
      ...row,
      state: nextState,
      routine: nextRoutine,
      admittedAt: nextAdmittedAt,
      cursor: input.cursor,
      nextDueAt: toIso(nextDueAtMs),
      waitCause,
      yieldedToDaylight: yieldedToDaylight || row.yieldedToDaylight,
      claimToken: null,
      claimDeadline: null,
      attempts: input.nextDueAtMs === null ? row.attempts : 0,
      transientFailures: 0,
      lastError: input.error ?? null,
      durationHistory,
      restartCursor:
        hasRestart && input.restartCursorOverride !== undefined
          ? input.restartCursorOverride
          : row.restartCursor,
      updatedAt: new Date(now).toISOString(),
    });
    return {
      accepted: true,
      state: nextState,
      nextDueAt: toIso(nextDueAtMs),
    };
  }

  private settleFundingReleasedPass(
    mapKey: string,
    row: ScheduledPassEntry,
    input: SettlePassInput,
    now: number,
    durationHistory: ScheduledPassEntry["durationHistory"],
    hasRestart: boolean,
  ): SettlePassResult {
    const gated =
      row.routine && row.admittedAt === null && quietHoursEndAt(now) !== null;
    const nextState: ScheduledPassState = gated ? "waiting" : "due";
    this.passes.set(mapKey, {
      ...row,
      state: nextState,
      cursor: input.cursor,
      nextDueAt: toIso(now),
      waitCause: gated ? "quiet_hours" : null,
      yieldedToDaylight: false,
      claimToken: null,
      claimDeadline: null,
      attempts: input.nextDueAtMs === null ? row.attempts : 0,
      transientFailures: 0,
      lastError: input.error ?? null,
      durationHistory,
      restartCursor:
        hasRestart && input.restartCursorOverride !== undefined
          ? input.restartCursorOverride
          : row.restartCursor,
      updatedAt: new Date(now).toISOString(),
    });
    return { accepted: true, state: nextState, nextDueAt: toIso(now) };
  }

  private settlePassError(
    mapKey: string,
    row: ScheduledPassEntry,
    input: SettlePassInput,
    now: number,
    durationHistory: ScheduledPassEntry["durationHistory"],
  ): SettlePassResult {
    const failureKind = input.failureKind ?? "permanent";
    if (failureKind === "interrupted") {
      return { accepted: false, state: row.state, nextDueAt: row.nextDueAt };
    }
    const fundingWoken = this.fundingWokenPasses.delete(mapKey);

    if (failureKind === "deferred" || failureKind === "paused") {
      const cause: KernelWaitCause | null =
        input.waitCause ??
        (failureKind === "paused" ? "provider_capacity" : null);
      if (cause === "funding" && fundingWoken) {
        const gated =
          row.routine &&
          row.admittedAt === null &&
          quietHoursEndAt(now) !== null;
        const nextState: ScheduledPassState = gated ? "waiting" : "due";
        this.passes.set(mapKey, {
          ...row,
          state: nextState,
          nextDueAt: toIso(now),
          waitCause: gated ? "quiet_hours" : null,
          yieldedToDaylight: false,
          claimToken: null,
          claimDeadline: null,
          lastError: input.error ?? null,
          durationHistory,
          updatedAt: new Date(now).toISOString(),
        });
        return { accepted: true, state: nextState, nextDueAt: toIso(now) };
      }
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
      this.passes.set(mapKey, {
        ...row,
        state: "waiting",
        nextDueAt: toIso(due),
        waitCause: cause,
        yieldedToDaylight: morning !== null ? true : row.yieldedToDaylight,
        admittedAt: morning !== null ? null : row.admittedAt,
        routine: morning !== null ? true : row.routine,
        claimToken: null,
        claimDeadline: null,
        lastError: input.error ?? null,
        durationHistory,
        updatedAt: new Date(now).toISOString(),
      });
      return { accepted: true, state: "waiting", nextDueAt: toIso(due) };
    }

    const isTransient = failureKind === "transient";
    const nextTransient = isTransient ? row.transientFailures + 1 : 0;
    const chargeAttempt =
      !isTransient || nextTransient % PASS_TRANSIENT_FAILURES_PER_ATTEMPT === 0;
    const rawAttempts = chargeAttempt ? row.attempts + 1 : row.attempts;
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

    this.passes.set(mapKey, {
      ...row,
      state: nextState,
      nextDueAt: toIso(nextDueAtMs),
      waitCause: isTransient ? (input.waitCause ?? null) : null,
      claimToken: null,
      claimDeadline: null,
      attempts: input.retryExhausted
        ? Math.min(rawAttempts, row.maxAttempts + 1)
        : rawAttempts,
      transientFailures: nextTransient,
      lastError: input.error ?? null,
      durationHistory,
      updatedAt: new Date(now).toISOString(),
    });
    return {
      accepted: true,
      state: nextState,
      nextDueAt: toIso(nextDueAtMs),
    };
  }

  async settlePass(input: SettlePassInput): Promise<SettlePassResult> {
    const now = input.now ?? Date.now();
    const mapKey = passKey(input.name, input.key);
    const row = this.passes.get(mapKey);
    if (!row || row.claimToken !== input.token) {
      return {
        accepted: false,
        state: row?.state ?? "idle",
        nextDueAt: row?.nextDueAt ?? null,
      };
    }

    const durationHistory = [...row.durationHistory];
    if (input.durationSample) {
      durationHistory.push(input.durationSample);
      if (durationHistory.length > DURATION_HISTORY_LIMIT) {
        durationHistory.splice(
          0,
          durationHistory.length - DURATION_HISTORY_LIMIT,
        );
      }
    }

    return input.outcome === "ok"
      ? this.settlePassOk(mapKey, row, input, now, durationHistory)
      : this.settlePassError(mapKey, row, input, now, durationHistory);
  }

  async checkpointPass(input: CheckpointPassInput): Promise<{ ok: boolean }> {
    const row = this.passes.get(passKey(input.name, input.key));
    if (!row || row.claimToken !== input.token) return { ok: false };
    row.cursor = input.cursor;
    if (input.restartCursorOverride !== undefined && row.restartPending) {
      row.restartCursor = input.restartCursorOverride;
    }
    row.updatedAt = new Date(input.now ?? Date.now()).toISOString();
    return { ok: true };
  }

  async renewPassClaim(
    name: string,
    key: string,
    token: string,
    leaseMs = PASS_CLAIM_LEASE_MS,
  ): Promise<{ ok: boolean; deadlineMs: number | null }> {
    const now = Date.now();
    const row = this.passes.get(passKey(name, key));
    if (
      !row ||
      row.claimToken !== token ||
      (row.claimDeadline !== null && Date.parse(row.claimDeadline) <= now)
    ) {
      return { ok: false, deadlineMs: null };
    }
    const deadlineMs = now + Math.max(15_000, leaseMs);
    row.claimDeadline = new Date(deadlineMs).toISOString();
    row.updatedAt = new Date(now).toISOString();
    return { ok: true, deadlineMs };
  }

  async cancelPass(name: string, key: string): Promise<void> {
    const mapKey = passKey(name, key);
    this.fundingWokenPasses.delete(mapKey);
    const row = this.passes.get(mapKey);
    if (!row) return;
    if (row.ephemeral) {
      this.passes.delete(mapKey);
      return;
    }
    this.passes.set(mapKey, {
      ...row,
      state: "idle",
      nextDueAt: null,
      waitCause: null,
      yieldedToDaylight: false,
      admittedAt: null,
      claimToken: null,
      claimDeadline: null,
      restartPending: false,
      restartCursor: null,
      updatedAt: new Date().toISOString(),
    });
  }

  async getScheduledPass(
    name: string,
    key = "default",
  ): Promise<ScheduledPassEntry | null> {
    const row = this.passes.get(passKey(name, key));
    return row ? { ...row } : null;
  }

  async listScheduledPasses(): Promise<ScheduledPassEntry[]> {
    return [...this.passes.values()].map((r) => ({ ...r }));
  }

  async wakePasses(
    targets: readonly WakePassTarget[],
    options?: { member?: boolean; now?: number },
  ): Promise<WakePassesResult> {
    const now = options?.now ?? Date.now();
    const member = options?.member === true;
    const expanded = new Map<string, WakePassTarget>();
    for (const target of targets) {
      expanded.set(passKey(target.name, target.key), target);
      if (target.name === STATEMENT_HISTORY_PASS && target.key !== "default") {
        expanded.set(passKey(STATEMENT_HISTORY_PASS, "default"), {
          name: STATEMENT_HISTORY_PASS,
          key: "default",
        });
      }
    }
    let woken = 0;
    const inQuiet = quietHoursEndAt(now) !== null;
    for (const target of expanded.values()) {
      const row = this.passes.get(passKey(target.name, target.key));
      if (!row) {
        if (
          target.name === STATEMENT_HISTORY_PASS &&
          target.key === "default"
        ) {
          this.passes.set(passKey(STATEMENT_HISTORY_PASS, "default"), {
            name: STATEMENT_HISTORY_PASS,
            key: "default",
            state: "due",
            routine: false,
            priority: 0,
            admittedAt: new Date(now).toISOString(),
            nextDueAt: new Date(now).toISOString(),
            waitCause: null,
            yieldedToDaylight: false,
            claimToken: null,
            claimDeadline: null,
            attempts: 0,
            maxAttempts: DEFAULT_MAX_ATTEMPTS,
            transientFailures: 0,
            lastStartedAt: null,
            lastDoneAt: null,
            lastError: null,
            durationHistory: [],
            cursor: null,
            restartPending: false,
            restartCursor: null,
            restartFloorMs: null,
            censusStartedAt: null,
            ephemeral: false,
            updatedAt: new Date(now).toISOString(),
          });
          woken++;
          continue;
        }
        if (target.name === IMAGE_METADATA_PASS) {
          const imageId = target.key.split(":")[0]?.trim();
          if (imageId) {
            this.passes.set(passKey(IMAGE_METADATA_PASS, target.key), {
              name: IMAGE_METADATA_PASS,
              key: target.key,
              state: "due",
              routine: false,
              priority: 0,
              admittedAt: new Date(now).toISOString(),
              nextDueAt: new Date(now).toISOString(),
              waitCause: null,
              yieldedToDaylight: false,
              claimToken: null,
              claimDeadline: null,
              attempts: 0,
              maxAttempts: DEFAULT_MAX_ATTEMPTS,
              transientFailures: 0,
              lastStartedAt: null,
              lastDoneAt: null,
              lastError: null,
              durationHistory: [],
              cursor: { imageId },
              restartPending: false,
              restartCursor: null,
              restartFloorMs: null,
              censusStartedAt: null,
              ephemeral: true,
              updatedAt: new Date(now).toISOString(),
            });
            woken++;
          }
          continue;
        }
        continue;
      }
      if (
        row.state === "idle" ||
        row.state === "failed" ||
        row.state === "running"
      ) {
        continue;
      }
      if (member) {
        row.routine = false;
        row.admittedAt = row.admittedAt ?? new Date(now).toISOString();
      }
      const nextDueMs = row.nextDueAt
        ? Math.min(Date.parse(row.nextDueAt), now)
        : now;
      const gated = row.routine && row.admittedAt === null && inQuiet;
      row.nextDueAt = toIso(nextDueMs);
      row.waitCause = gated ? "quiet_hours" : null;
      row.yieldedToDaylight = false;
      row.state = gated ? "waiting" : "due";
      row.updatedAt = new Date(now).toISOString();
      woken++;
    }
    return { woken };
  }

  async wakeWaitingByCause(
    input: WakeWaitingByCauseInput,
  ): Promise<WakeWaitingByCauseResult> {
    const now = input.now ?? Date.now();
    const causeSet = new Set(input.causes);
    if (causeSet.size === 0) return { runsWoken: 0, passesWoken: 0 };
    const inQuiet = quietHoursEndAt(now) !== null;
    let passesWoken = 0;
    for (const row of this.passes.values()) {
      if (
        row.state !== "waiting" ||
        row.claimToken !== null ||
        !row.waitCause ||
        !causeSet.has(row.waitCause)
      ) {
        continue;
      }
      if (
        input.evidence &&
        !row.lastError?.includes(input.evidence) &&
        !JSON.stringify(row.cursor ?? null).includes(input.evidence)
      ) {
        continue;
      }
      const gated = row.routine && row.admittedAt === null && inQuiet;
      row.state = gated ? "waiting" : "due";
      row.nextDueAt = new Date(now).toISOString();
      row.waitCause = gated ? "quiet_hours" : null;
      row.yieldedToDaylight = false;
      row.updatedAt = new Date(now).toISOString();
      passesWoken++;
    }

    if (causeSet.has("funding")) {
      for (const [mapKey, row] of this.passes.entries()) {
        if (row.state !== "running" || row.claimToken === null) continue;
        if (
          input.evidence &&
          !row.lastError?.includes(input.evidence) &&
          !JSON.stringify(row.cursor ?? null).includes(input.evidence)
        ) {
          continue;
        }
        this.fundingWokenPasses.add(mapKey);
      }
    }

    let runsWoken = 0;
    for (const run of this.runs.values()) {
      if (
        run.finishedAt !== null ||
        !run.waitingCause ||
        !causeSet.has(run.waitingCause)
      ) {
        continue;
      }
      if (input.evidence && !run.waitingDetail?.includes(input.evidence)) {
        continue;
      }
      this.wokenRuns.push({
        runId: run.runId,
        reason: `cause:${run.waitingCause}`,
      });
      runsWoken++;
    }
    return { runsWoken, passesWoken };
  }

  async retryPass(
    name: string,
    key: string,
    now = Date.now(),
  ): Promise<{ retried: boolean }> {
    const mapKey = passKey(name, key);
    const row = this.passes.get(mapKey);
    if (!row) return { retried: false };
    this.fundingWokenPasses.delete(mapKey);
    row.state = "due";
    row.routine = false;
    row.admittedAt = new Date(now).toISOString();
    row.nextDueAt = new Date(now).toISOString();
    row.waitCause = null;
    row.yieldedToDaylight = false;
    row.claimToken = null;
    row.claimDeadline = null;
    row.attempts = 0;
    row.transientFailures = 0;
    row.lastError = null;
    row.updatedAt = new Date(now).toISOString();
    return { retried: true };
  }

  async promotePass(
    name: string,
    key: string,
    now = Date.now(),
  ): Promise<{ promoted: boolean }> {
    const row = this.passes.get(passKey(name, key));
    if (!row || row.state === "idle" || row.state === "failed") {
      return { promoted: false };
    }
    const isRunning = row.state === "running";
    row.routine = false;
    row.admittedAt = row.admittedAt ?? new Date(now).toISOString();
    row.yieldedToDaylight = false;
    if (row.waitCause === "quiet_hours") row.waitCause = null;
    if (!isRunning) {
      row.state = "due";
      row.nextDueAt = toIso(
        Math.min(row.nextDueAt ? Date.parse(row.nextDueAt) : now, now),
      );
    }
    row.updatedAt = new Date(now).toISOString();
    return { promoted: true };
  }

  // --- Drain, Schedule State, Watchdog, History ---

  async drainProgress(): Promise<DrainProgressState | null> {
    const row = this.passes.get(passKey(DRAIN_PASS, "default"));
    if (!row) return null;
    const parsed = drainProgressSchema.safeParse(row.cursor);
    if (!parsed.success) return null;
    if (
      row.state === "failed" ||
      (row.state !== "idle" && row.attempts >= row.maxAttempts)
    ) {
      return { ...parsed.data, phase: "failed" };
    }
    if (row.state === "idle") return { ...parsed.data, phase: "idle" };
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
    return {
      lastMailCheckSlot: this.schedule.lastMailCheckSlot,
      lastGmailHourSlot: this.schedule.lastGmailHourSlot,
      lastUpkeepDay: this.schedule.lastUpkeepDay,
      lastOauthPruneSlot: this.schedule.lastOauthPruneSlot,
      lastStaleRunCheckAt: toIso(this.schedule.lastStaleRunCheckMs),
      lastPassFinishedAt: this.history[0]?.doneAt ?? null,
      neonParkedProbes: this.schedule.neonParkedProbesAtMs > 0,
      neonFundingWaits: this.schedule.neonFundingWaitsAtMs > 0,
    };
  }

  async noteParkedCause(
    kind: ParkedCauseKind,
    now = Date.now(),
  ): Promise<void> {
    const stamp = Math.max(1, now);
    if (kind === "probe") this.schedule.neonParkedProbesAtMs = stamp;
    else this.schedule.neonFundingWaitsAtMs = stamp;
  }

  private hasProbeWaiters(): boolean {
    if (this.schedule.neonParkedProbesAtMs > 0) return true;
    for (const run of this.runs.values()) {
      if (
        run.finishedAt === null &&
        run.waitingCause !== null &&
        PROBE_WAIT_CAUSES.has(run.waitingCause)
      ) {
        return true;
      }
    }
    for (const pass of this.passes.values()) {
      if (
        pass.state === "waiting" &&
        pass.waitCause !== null &&
        PROBE_WAIT_CAUSES.has(pass.waitCause)
      ) {
        return true;
      }
    }
    return false;
  }

  private hasFundingWaiters(): boolean {
    if (this.schedule.neonFundingWaitsAtMs > 0) return true;
    for (const run of this.runs.values()) {
      if (run.finishedAt === null && run.waitingCause === "funding") {
        return true;
      }
    }
    for (const pass of this.passes.values()) {
      if (pass.state === "waiting" && pass.waitCause === "funding") {
        return true;
      }
    }
    return false;
  }

  async passHistory(sinceMs?: number): Promise<PassHistoryEntry[]> {
    return this.history
      .filter(
        (entry) => sinceMs === undefined || Date.parse(entry.doneAt) >= sinceMs,
      )
      .slice(0, PASS_HISTORY_LIMIT);
  }

  async watchdogTick(scheduledTimeMs?: number): Promise<WatchdogTickResult> {
    const now = scheduledTimeMs ?? Date.now();
    const slotInfo = currentDaytimeSlot(now);
    const hourInfo = currentDaytimeHourSlot(now);
    let slotAdmitted: string | null = null;
    let upkeepAdmittedDay: string | null = null;
    let staleRunsWoken = 0;

    if (slotInfo) {
      if (hourInfo && (this.schedule.lastGmailHourSlot ?? "") < hourInfo.slot) {
        this.schedule.lastGmailHourSlot = hourInfo.slot;
        await this.schedulePass({
          name: "purchase.mailbox-discovery",
          key: "default",
          routine: true,
          activeStart: "restart",
          now,
        });
      }
      if ((this.schedule.lastMailCheckSlot ?? "") < slotInfo.slot) {
        slotAdmitted = slotInfo.slot;
        this.schedule.lastMailCheckSlot = slotInfo.slot;
        this.schedule.lastOauthPruneSlot = slotInfo.slot;
        const slotNames = [
          ...(this.hasProbeWaiters() ? [PROBE_RELEASE_PASS] : []),
          ...(this.hasFundingWaiters() ? [FUNDING_RESUME_PASS] : []),
          "shop.discovery",
          "purchase.recorded-order-history",
          "oauth.prune",
          "product.cover-lookup",
        ];
        for (const name of slotNames) {
          await this.schedulePass({
            name,
            key: "default",
            routine: true,
            revive: true,
            now,
          });
        }
        const nextSeq = this.dirtyState.dirtySeq + 1;
        this.dirtyState.routineDirty = true;
        this.dirtyState.routineDirtySeq = nextSeq;
        this.dirtyState.neonHasDirty = true;
        this.dirtyState.dirtySeq = nextSeq;
        this.dirtyState.lastNotifiedAtMs = now;
      }
      if ((this.schedule.lastUpkeepDay ?? "") < slotInfo.day) {
        upkeepAdmittedDay = slotInfo.day;
        this.schedule.lastUpkeepDay = slotInfo.day;
        for (const name of [
          "runs.retire-hosted-turns",
          "retention",
          "kernel.recheck-cause",
          "purchase.discovery",
          "embedding.sync",
          "photo-embedding.sync",
          "derived.snapshot",
          "daily.maintenance",
          STATEMENT_HISTORY_PASS,
        ]) {
          await this.schedulePass({
            name,
            key: "default",
            routine: true,
            revive: true,
            ...(name === "daily.maintenance"
              ? {
                  cursor: { householdDate: slotInfo.day },
                  availableAtMs:
                    now + DAILY_MAINTENANCE_STAGGER_MINUTES * 60_000,
                }
              : {}),
            now,
          });
        }
      }
      const cutoff = now - STALE_RUN_GRACE_MS;
      this.schedule.lastStaleRunCheckMs = now;
      for (const run of this.runs.values()) {
        if (run.finishedAt !== null) continue;
        const stale =
          (run.status === "running" &&
            run.waitingCause === null &&
            Date.parse(run.updatedAt) <= cutoff) ||
          (run.status === "waiting" &&
            run.retryAt !== null &&
            Date.parse(run.retryAt) <= cutoff);
        if (stale) {
          this.wokenRuns.push({ runId: run.runId, reason: "watchdog" });
          staleRunsWoken++;
        }
      }
    }

    return {
      alarmArmed: true,
      slotAdmitted,
      upkeepAdmittedDay,
      staleRunsWoken,
      dispatched: false,
    };
  }

  // --- Wake Recovery & Pending Kernel Wake ---

  async armWakeRecovery(input: ArmWakeRecoveryInput): Promise<void> {
    if (!this.recoveries.has(input.token)) {
      this.recoveries.set(input.token, input);
    }
  }

  async offerKernelWake(input: OfferKernelWakeInput): Promise<string | null> {
    const marker: KernelWakeMarker = {
      at: input.at,
      ...(input.arm && { token: input.arm.token }),
    };
    if (!kernelWakeOfferWins(this.kernelWake, marker, Date.now())) return null;
    this.kernelWake = marker;
    if (input.arm) {
      await this.armWakeRecovery({ ...input.arm, at: input.at });
    }
    return input.at;
  }

  async clearKernelWake(delivered: readonly string[]): Promise<void> {
    if (this.kernelWake && delivered.includes(this.kernelWake.at)) {
      this.kernelWake = undefined;
    }
  }

  async hasPendingWakeRecovery(token: string): Promise<boolean> {
    return this.recoveries.has(token);
  }

  async claimWakeRecoveryBatch(
    _id: string,
    tokens: readonly string[],
  ): Promise<string[]> {
    const claimed = [...new Set(tokens)].filter(
      (token) =>
        this.recoveries.has(token) && !this.claimedRecoveries.has(token),
    );
    for (const token of claimed) this.claimedRecoveries.add(token);
    return claimed;
  }

  async ackWakeRecovery(tokens: readonly string[]): Promise<void> {
    for (const token of tokens) {
      this.recoveries.delete(token);
      this.claimedRecoveries.delete(token);
    }
  }
}
