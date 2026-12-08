import { CUBBY_AI_GATEWAY_ID } from "@cubby/shared/ai/gateway-metadata";
import { createLogger } from "@cubby/worker-tracing";
import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
} from "drizzle-orm";

import { withCfEnv } from "~/server/cf-env";
import { DAILY_MAINTENANCE_STAGGER_MINUTES } from "~/server/machinery/schedule-descriptors";

import {
  backoffMs,
  CALENDAR_INVALIDATE_PASS,
  calendarInvalidateCursorSchema,
  currentDaytimeHourSlot,
  currentDaytimeSlot,
  FAILED_EPHEMERAL_PRUNE_AGE_MS,
  FUNDING_RESUME_PASS,
  parseJson,
  PROBE_RELEASE_PASS,
  PROBE_WAIT_CAUSES,
  SCHEDULE_STATE_ROW_ID,
  STATEMENT_HISTORY_PASS,
  toIso,
  type HouseholdStoreDeps,
} from "./household-helpers";
import type {
  ParkedCauseKind,
  SchedulePassInput,
  ScheduleStateSnapshot,
  WakeWaitingByCauseInput,
} from "./rpc";
import {
  activeRuns,
  passHistory,
  scheduledPasses,
  scheduleState,
} from "./sql-schema";

const log = createLogger("household-machinery.do");

/** Daytime slot admission (07:00/19:00 PT & hourly Gmail), parked-cause state, and zero-Neon calendar invalidations. */
export class HouseholdDaytimeSchedule {
  constructor(
    private readonly deps: HouseholdStoreDeps,
    private readonly callbacks: {
      readonly schedulePass: (input: SchedulePassInput) => Promise<unknown>;
      readonly wakeWaitingByCause: (
        input: WakeWaitingByCauseInput,
      ) => Promise<unknown>;
      readonly markRoutineDirtyBackstop: (now: number) => Promise<void>;
      readonly recordPassHistory: (
        name: string,
        startedAtMs: number,
        doneAtMs: number,
      ) => Promise<void>;
    },
  ) {}

  async ensureScheduleStateRow() {
    await this.deps.ensureInitialized();
    const existing = await this.deps.db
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
    await this.deps.db
      .insert(scheduleState)
      .values(initial)
      .onConflictDoNothing({ target: scheduleState.id });
    return initial;
  }

  async scheduleState(): Promise<ScheduleStateSnapshot> {
    const row = await this.ensureScheduleStateRow();
    const [latestHistory] = await this.deps.db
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
    await this.deps.db
      .update(scheduleState)
      .set(
        kind === "probe"
          ? { neonParkedProbesAtMs: stamp }
          : { neonFundingWaitsAtMs: stamp },
      )
      .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID));
  }

  async clearCompletedParkedCause(
    passName: string,
    startedAtMs: number,
  ): Promise<void> {
    if (passName !== PROBE_RELEASE_PASS && passName !== FUNDING_RESUME_PASS) {
      return;
    }
    await this.ensureScheduleStateRow();
    if (passName === PROBE_RELEASE_PASS) {
      await this.deps.db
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
      await this.deps.db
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
    const [parkedRun] = await this.deps.db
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
    const [parkedPass] = await this.deps.db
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
    const [parkedRun] = await this.deps.db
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
    const [parkedPass] = await this.deps.db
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
    const env = this.deps.getEnv();
    if (env.AI_GATEWAY_EGRESS) {
      try {
        const aiGate =
          await env.AI_GATEWAY_EGRESS.getByName(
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

  async admitDaytimeSlot(now: number): Promise<{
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
      await this.deps.db
        .update(scheduleState)
        .set({ lastGmailHourSlot: hourInfo.slot })
        .where(eq(scheduleState.id, SCHEDULE_STATE_ROW_ID));
      await this.callbacks.schedulePass({
        name: "purchase.mailbox-discovery",
        key: "default",
        routine: true,
        activeStart: "restart",
        now,
      });
    }

    if ((sched.lastMailCheckSlot ?? "") < slotInfo.slot) {
      slotAdmitted = slotInfo.slot;
      await this.deps.db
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
        // Repairs lost save-time wakes for automatic Product cover requests.
        {
          name: "product.cover-lookup",
          key: "default",
          routine: true,
          revive: true,
          now,
        },
      ];
      for (const spec of slotPasses) {
        await this.callbacks.schedulePass(spec);
      }
      // Backstop Neon drain on every daytime slot admission (07:00 / 19:00 PT).
      await this.callbacks.markRoutineDirtyBackstop(now);

      // Prune failed ephemeral passes older than 7 days.
      await this.deps.db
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
      await this.callbacks.wakeWaitingByCause({
        causes: ["configuration", "rendition", "sweep_turn"],
        now,
      });
    }

    if ((sched.lastUpkeepDay ?? "") < slotInfo.day) {
      upkeepAdmittedDay = slotInfo.day;
      await this.deps.db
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
        await this.callbacks.schedulePass(spec);
      }
    }

    return { slotAdmitted, upkeepAdmittedDay };
  }

  /** Direct zero-Neon execution for calendar.invalidate using lazy imports so workers tests stay hermetic. */
  async runDueCalendarInvalidations(now: number): Promise<void> {
    const due = await this.deps.db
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

    const { calendarFeedStateFor } =
      await this.deps.loaders.loadCalendarClient();
    const env = this.deps.getEnv();

    for (const row of due) {
      const parsed = calendarInvalidateCursorSchema.safeParse(
        parseJson(row.cursorJson),
      );
      if (!parsed.success) {
        await this.deps.db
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
        await withCfEnv(env, async () => {
          const feed = await calendarFeedStateFor(parsed.data.origin);
          await feed.markDirty(parsed.data.reason);
        });
        await this.callbacks.recordPassHistory(row.name, startedAt, Date.now());
        await this.deps.db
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
        await this.deps.db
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
}
