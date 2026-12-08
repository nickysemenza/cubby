import type {
  KernelJson,
  KernelWaitCause,
} from "@cubby/schemas/kernel/machinery";
import { DISPATCH_PASS_BATCH_SIZE } from "@cubby/schemas/queue-messages";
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
  ne,
  or,
} from "drizzle-orm";

import {
  allocateFairSlots,
  createFairShareState,
  type FairShareBucket,
} from "~/server/kernel/fair-share";
import { quietHoursEndAt } from "~/server/machinery/provider-gate/policy";

import {
  BACKOFF_MAX_MS,
  backoffMs,
  CALENDAR_INVALIDATE_PASS,
  computeQuietWait,
  DEFAULT_MAX_ATTEMPTS,
  DRAIN_PASS,
  drainProgressSchema,
  DURATION_HISTORY_LIMIT,
  IMAGE_METADATA_PASS,
  isJsonObject,
  mergeResultCursorField,
  parseDurationHistory,
  parseJson,
  parsePassState,
  parseWaitCause,
  PASS_CLAIM_LEASE_MS,
  PASS_HISTORY_LIMIT,
  PASS_TRANSIENT_FAILURES_PER_ATTEMPT,
  STALLED_QUIET_HOURS_WAIT_CAUSES,
  STATEMENT_HISTORY_PASS,
  toIso,
  toScheduledPassEntry,
  type HouseholdStoreDeps,
} from "./household-helpers";
import type {
  CheckpointPassInput,
  DrainProgressState,
  PassHistoryEntry,
  ScheduledPassEntry,
  ScheduledPassState,
  SchedulePassInput,
  SchedulePassResult,
  SettlePassInput,
  SettlePassResult,
  StartDrainResult,
  WakePassesResult,
  WakePassTarget,
  WakeWaitingByCauseInput,
  WakeWaitingByCauseResult,
} from "./rpc";
import { activeRuns, passHistory, scheduledPasses } from "./sql-schema";

/** Scheduled pass lifecycle, fencing, fair-share selection, history, and drain coordination. */
export class HouseholdPassScheduler {
  private readonly passFairState = createFairShareState(0);

  constructor(
    private readonly deps: HouseholdStoreDeps,
    private readonly clearCompletedParkedCause: (
      passName: string,
      startedAtMs: number,
    ) => Promise<void>,
  ) {}

  async recordPassHistory(
    name: string,
    startedAtMs: number,
    doneAtMs: number,
  ): Promise<void> {
    await this.deps.db.insert(passHistory).values({
      name,
      startedAtMs,
      doneAtMs,
    });
    const recent = await this.deps.db
      .select({ id: passHistory.id })
      .from(passHistory)
      .orderBy(desc(passHistory.id))
      .limit(PASS_HISTORY_LIMIT);
    if (recent.length >= PASS_HISTORY_LIMIT) {
      const oldestKept = recent[recent.length - 1];
      if (oldestKept) {
        await this.deps.db
          .delete(passHistory)
          .where(lt(passHistory.id, oldestKept.id));
      }
    }
  }

  async passHistory(sinceMs?: number): Promise<PassHistoryEntry[]> {
    await this.deps.ensureInitialized();
    const rows =
      sinceMs !== undefined
        ? await this.deps.db
            .select()
            .from(passHistory)
            .where(gte(passHistory.doneAtMs, sinceMs))
            .orderBy(desc(passHistory.doneAtMs), desc(passHistory.id))
            .limit(PASS_HISTORY_LIMIT)
        : await this.deps.db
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
    const waitCause = computeQuietWait(
      availableAtMs,
      now,
      routine,
      admittedAtMs,
    );
    const state: ScheduledPassState =
      availableAtMs <= now && waitCause === null ? "due" : "waiting";

    await this.deps.db.insert(scheduledPasses).values({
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
      fundingWoken: 0,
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
    await this.deps.rearmAlarm(now);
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
    const waitCause = computeQuietWait(
      freshDueAtMs,
      now,
      routine,
      admittedAtMs,
    );
    const nextState: ScheduledPassState =
      freshDueAtMs <= now && waitCause === null ? "due" : "waiting";

    await this.deps.db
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
        fundingWoken: 0,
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
    await this.deps.rearmAlarm(now);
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
    await this.deps.ensureInitialized();
    const now = input.now ?? Date.now();
    const key = input.key ?? "default";
    const memberRequested = input.memberRequested === true;
    const routine = memberRequested ? false : (input.routine ?? true);
    const availableAtMs = input.availableAtMs ?? now;

    const [existing] = await this.deps.db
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
      draft.waitCause = computeQuietWait(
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

    await this.deps.db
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
        fundingWoken: draft.isRunning ? existing.fundingWoken : 0,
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

    await this.deps.rearmAlarm(now);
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
        await this.deps.db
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
        await this.deps.rearmAlarm(now);
        return { accepted: true, state: "deleted", nextDueAt: null };
      }
      await this.deps.db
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
          fundingWoken: 0,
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
      await this.deps.rearmAlarm(now);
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
      const waitCause = computeQuietWait(due, now, isRoutine, admittedAtMs);
      const nextState: ScheduledPassState =
        due <= now && waitCause === null ? "due" : "waiting";

      await this.deps.db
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
          fundingWoken: 0,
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
      await this.deps.rearmAlarm(now);
      return { accepted: true, state: nextState, nextDueAt: toIso(due) };
    }

    if (input.waitCause === "funding" && row.fundingWoken !== 0) {
      return this.settleFundingReleasedPass(
        row,
        input,
        now,
        durationHistoryJson,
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

    const nextAdmittedAtMs = releasesAdmission ? null : row.admittedAtMs;
    const nextRoutine =
      yieldedToDaylight || input.waitForDaylight === true ? 1 : row.routine;

    const waitCause: KernelWaitCause | null =
      input.waitCause ??
      (yieldedToDaylight || input.waitForDaylight === true
        ? "quiet_hours"
        : computeQuietWait(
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

    await this.deps.db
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
        fundingWoken: 0,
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
    await this.deps.rearmAlarm(now);
    return {
      accepted: true,
      state: nextState,
      nextDueAt: toIso(nextDueAtMs),
    };
  }

  private async settleFundingReleasedPass(
    row: typeof scheduledPasses.$inferSelect,
    input: SettlePassInput,
    now: number,
    durationHistoryJson: string,
    hasRestart: boolean,
  ): Promise<SettlePassResult> {
    const gated =
      row.routine !== 0 &&
      row.admittedAtMs === null &&
      quietHoursEndAt(now) !== null;
    const nextState: ScheduledPassState = gated ? "waiting" : "due";
    const nextRestartCursorJson =
      hasRestart && input.restartCursorOverride !== undefined
        ? JSON.stringify(input.restartCursorOverride)
        : row.restartCursorJson;
    await this.deps.db
      .update(scheduledPasses)
      .set({
        state: nextState,
        cursorJson: JSON.stringify(input.cursor),
        nextDueAtMs: now,
        waitCause: gated ? "quiet_hours" : null,
        yieldedToDaylight: 0,
        claimToken: null,
        claimDeadlineMs: null,
        fundingWoken: 0,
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
    await this.deps.rearmAlarm(now);
    return { accepted: true, state: nextState, nextDueAt: toIso(now) };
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
      if (cause === "funding" && row.fundingWoken !== 0) {
        const gated =
          row.routine !== 0 &&
          row.admittedAtMs === null &&
          quietHoursEndAt(now) !== null;
        const nextState: ScheduledPassState = gated ? "waiting" : "due";
        await this.deps.db
          .update(scheduledPasses)
          .set({
            state: nextState,
            nextDueAtMs: now,
            waitCause: gated ? "quiet_hours" : null,
            yieldedToDaylight: 0,
            claimToken: null,
            claimDeadlineMs: null,
            fundingWoken: 0,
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
        await this.deps.rearmAlarm(now);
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
      await this.deps.db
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
          fundingWoken: 0,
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
      await this.deps.rearmAlarm(now);
      return { accepted: true, state: "waiting", nextDueAt: toIso(due) };
    }

    if (failureKind === "transient" && input.waitCause === "gate_contention") {
      const morning = quietHoursEndAt(now);
      const retrying =
        input.retryExhausted === true && row.attempts >= row.maxAttempts;
      const baseDelay = retrying ? BACKOFF_MAX_MS : backoffMs(1);
      const due =
        morning !== null ? Math.max(now + baseDelay, morning) : now + baseDelay;
      await this.deps.db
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
          fundingWoken: 0,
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
      await this.deps.rearmAlarm(now);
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

    await this.deps.db
      .update(scheduledPasses)
      .set({
        state: nextState,
        nextDueAtMs,
        waitCause: null,
        claimToken: null,
        claimDeadlineMs: null,
        fundingWoken: 0,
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
    await this.deps.rearmAlarm(now);
    return {
      accepted: true,
      state: nextState,
      nextDueAt: toIso(nextDueAtMs),
    };
  }

  async settlePass(input: SettlePassInput): Promise<SettlePassResult> {
    await this.deps.ensureInitialized();
    const now = input.now ?? Date.now();
    const [row] = await this.deps.db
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
    await this.deps.ensureInitialized();
    const now = input.now ?? Date.now();
    const [row] = await this.deps.db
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
    await this.deps.db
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
    await this.deps.ensureInitialized();
    const now = Date.now();
    const [row] = await this.deps.db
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
    await this.deps.db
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
    await this.deps.ensureInitialized();
    const now = Date.now();
    const [row] = await this.deps.db
      .select()
      .from(scheduledPasses)
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)))
      .limit(1);
    if (!row) return;
    if (row.ephemeral !== 0) {
      await this.deps.db
        .delete(scheduledPasses)
        .where(
          and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)),
        );
    } else {
      await this.deps.db
        .update(scheduledPasses)
        .set({
          state: "idle",
          nextDueAtMs: null,
          waitCause: null,
          yieldedToDaylight: 0,
          admittedAtMs: null,
          claimToken: null,
          claimDeadlineMs: null,
          fundingWoken: 0,
          restartPending: 0,
          restartCursorJson: null,
          updatedAtMs: now,
        })
        .where(
          and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)),
        );
    }
    await this.deps.rearmAlarm(now);
  }

  async getScheduledPass(
    name: string,
    key = "default",
  ): Promise<ScheduledPassEntry | null> {
    await this.deps.ensureInitialized();
    const [row] = await this.deps.db
      .select()
      .from(scheduledPasses)
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)))
      .limit(1);
    return row ? toScheduledPassEntry(row) : null;
  }

  async listScheduledPasses(): Promise<ScheduledPassEntry[]> {
    await this.deps.ensureInitialized();
    const rows = await this.deps.db.select().from(scheduledPasses);
    return rows.map(toScheduledPassEntry);
  }

  async wakePasses(
    targets: readonly WakePassTarget[],
    options?: { member?: boolean; now?: number },
  ): Promise<WakePassesResult> {
    await this.deps.ensureInitialized();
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
      const [row] = await this.deps.db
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
          await this.deps.db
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
              fundingWoken: 0,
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
            await this.deps.db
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
                fundingWoken: 0,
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
      if (state === "idle" || state === "failed" || state === "running") {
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

      await this.deps.db
        .update(scheduledPasses)
        .set({
          state: nextState,
          routine: nextRoutine,
          admittedAtMs: nextAdmittedAtMs,
          nextDueAtMs,
          waitCause: nextWaitCause,
          yieldedToDaylight: 0,
          fundingWoken: 0,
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

    if (woken > 0) await this.deps.rearmAlarm(now);
    return { woken };
  }

  async wakeWaitingByCause(
    input: WakeWaitingByCauseInput,
  ): Promise<WakeWaitingByCauseResult> {
    await this.deps.ensureInitialized();
    const now = input.now ?? Date.now();
    if (input.causes.length === 0) {
      return { runsWoken: 0, passesWoken: 0 };
    }
    const causes = [...input.causes];
    const inQuiet = quietHoursEndAt(now) !== null;

    // 1. Wake matching waiting passes
    const waitingPasses = await this.deps.db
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
      await this.deps.db
        .update(scheduledPasses)
        .set({
          state: gated ? "waiting" : "due",
          nextDueAtMs: now,
          waitCause: gated ? "quiet_hours" : null,
          yieldedToDaylight: 0,
          fundingWoken: 0,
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

    // 1b. Mark currently running passes so a funding reset that landed between
    //     refusal and settlePass releases their funding wait immediately.
    if (causes.includes("funding")) {
      const runningPasses = await this.deps.db
        .select({
          name: scheduledPasses.name,
          key: scheduledPasses.key,
          lastError: scheduledPasses.lastError,
          cursorJson: scheduledPasses.cursorJson,
        })
        .from(scheduledPasses)
        .where(
          and(
            eq(scheduledPasses.state, "running"),
            isNotNull(scheduledPasses.claimToken),
          ),
        );
      for (const row of runningPasses) {
        if (
          input.evidence &&
          !row.lastError?.includes(input.evidence) &&
          !row.cursorJson?.includes(input.evidence)
        ) {
          continue;
        }
        await this.deps.db
          .update(scheduledPasses)
          .set({ fundingWoken: 1, updatedAtMs: now })
          .where(
            and(
              eq(scheduledPasses.name, row.name),
              eq(scheduledPasses.key, row.key),
              eq(scheduledPasses.state, "running"),
              isNotNull(scheduledPasses.claimToken),
            ),
          );
      }
    }

    // 2. Wake matching active RunDO actors
    const waitingRuns = await this.deps.db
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
    const env = this.deps.getEnv();
    if (matchingRuns.length > 0 && env.RUN) {
      const results = await Promise.allSettled(
        matchingRuns.map(async (run) => {
          const stub = env.RUN.getByName(run.runId);
          await stub.wake(`cause:${run.waitingCause ?? "unknown"}`);
        }),
      );
      runsWoken = results.filter((r) => r.status === "fulfilled").length;
    }

    if (passesWoken > 0) await this.deps.rearmAlarm(now);
    return { runsWoken, passesWoken };
  }

  async retryPass(
    name: string,
    key: string,
    now = Date.now(),
  ): Promise<{ retried: boolean }> {
    await this.deps.ensureInitialized();
    const [row] = await this.deps.db
      .select()
      .from(scheduledPasses)
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)))
      .limit(1);
    if (!row) return { retried: false };
    await this.deps.db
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
        fundingWoken: 0,
        attempts: 0,
        transientFailures: 0,
        lastError: null,
        updatedAtMs: now,
      })
      .where(and(eq(scheduledPasses.name, name), eq(scheduledPasses.key, key)));
    await this.deps.rearmAlarm(now);
    return { retried: true };
  }

  async promotePass(
    name: string,
    key: string,
    now = Date.now(),
  ): Promise<{ promoted: boolean }> {
    await this.deps.ensureInitialized();
    const [row] = await this.deps.db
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

    await this.deps.db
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
    await this.deps.rearmAlarm(now);
    return { promoted: true };
  }

  async drainProgress(): Promise<DrainProgressState | null> {
    await this.deps.ensureInitialized();
    const [row] = await this.deps.db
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

  async reapExpiredPassClaims(now: number): Promise<void> {
    const expired = await this.deps.db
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
      await this.deps.db
        .update(scheduledPasses)
        .set({
          state: exhausted ? "failed" : "waiting",
          nextDueAtMs: exhausted ? null : now + backoffMs(nextAttempts),
          claimToken: null,
          claimDeadlineMs: null,
          fundingWoken: 0,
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

  async selectDuePasses(
    now: number,
    inQuiet: boolean,
  ): Promise<(typeof scheduledPasses.$inferSelect)[]> {
    const activeRunningRows = await this.deps.db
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
    if (passClaimCapacity <= 0) return [];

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
    const dueNames = await this.deps.db
      .selectDistinct({ name: scheduledPasses.name })
      .from(scheduledPasses)
      .where(duePassWhere)
      .orderBy(asc(scheduledPasses.name));
    const candidatePassRows: (typeof scheduledPasses.$inferSelect)[] = [];
    for (const { name } of dueNames) {
      const rows = await this.deps.db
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
    return this.selectFairDuePasses(candidatePassRows, passClaimCapacity);
  }

  async claimPassesForDispatch(
    rows: readonly (typeof scheduledPasses.$inferSelect)[],
    now: number,
  ): Promise<{ row: typeof scheduledPasses.$inferSelect; token: string }[]> {
    const claimed: {
      row: typeof scheduledPasses.$inferSelect;
      token: string;
    }[] = [];
    for (const row of rows) {
      const token = crypto.randomUUID();
      const deadlineMs = now + PASS_CLAIM_LEASE_MS;
      await this.deps.db
        .update(scheduledPasses)
        .set({
          state: "running",
          claimToken: token,
          claimDeadlineMs: deadlineMs,
          fundingWoken: 0,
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
    return claimed;
  }

  async rollbackPassClaims(
    claimed: readonly {
      row: typeof scheduledPasses.$inferSelect;
      token: string;
    }[],
    now: number,
  ): Promise<void> {
    for (const { row, token } of claimed) {
      await this.deps.db
        .update(scheduledPasses)
        .set({
          state: "due",
          claimToken: null,
          claimDeadlineMs: null,
          fundingWoken: 0,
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
  }
}
