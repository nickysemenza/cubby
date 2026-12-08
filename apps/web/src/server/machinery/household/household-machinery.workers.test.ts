import { backgroundTaskMessageSchema } from "@cubby/schemas/queue-messages";
import {
  createExecutionContext,
  evictDurableObject,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import type { DurableSqlEntrypointRpc } from "~/server/durable-sql-rpc";
import type { PassHistoryEntry } from "~/server/machinery/household/rpc";

// 2027-01-15 is PST (UTC-8), far in the future so Miniflare never auto-fires alarms during mocked-clock tests:
// - 18:00Z = 10:00 PT (morning daytime slot 2027-01-15/07)
// - 2027-01-16T03:30Z = 2027-01-15 19:30 PT (evening daytime slot 2027-01-15/19)
// - 2027-01-16T07:00Z = 2027-01-15 23:00 PT (quiet hours; ends at 2027-01-16T15:00Z = 07:00 PT)
const DAYTIME_DAY = "2027-01-15";
const DAYTIME_MORNING_SLOT = `${DAYTIME_DAY}/07`;
const DAYTIME_EVENING_SLOT = `${DAYTIME_DAY}/19`;
const DAYTIME_MORNING_MS = Date.parse("2027-01-15T18:00:00.000Z");
const DAYTIME_EVENING_MS = Date.parse("2027-01-16T03:30:00.000Z");
const QUIET_NIGHT_MS = Date.parse("2027-01-16T07:00:00.000Z");
const NEXT_DAYLIGHT_MS = Date.parse("2027-01-16T15:00:00.000Z");

const DAYTIME_MORNING_HOUR_SLOT = `${DAYTIME_DAY}/10`;

async function seedScheduleSlot(
  operator: DurableSqlEntrypointRpc,
  name: string,
  slot = DAYTIME_MORNING_SLOT,
  day = DAYTIME_DAY,
  hourSlot = DAYTIME_MORNING_HOUR_SLOT,
) {
  const res = await operator.execute(
    { binding: "HOUSEHOLD_MACHINERY", name },
    {
      kind: "query",
      sql: "INSERT OR REPLACE INTO schedule_state (id, last_mail_check_slot, last_gmail_hour_slot, last_upkeep_day, last_oauth_prune_slot) VALUES (1, ?, ?, ?, ?)",
      params: [slot, hourSlot, day, slot],
      write: true,
    },
  );
  expect(res).toMatchObject({ ok: true });
}

describe("HouseholdMachineryDurableObject in workerd", () => {
  it("tracks active runs, prunes finished cache to 100, signals dirty Neon work, and rearms on operatorSql write", async () => {
    const name = `household-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;

    const now = DAYTIME_MORNING_MS;
    await machinery.upsertRun({
      runId: "run-active-1",
      shortcode: "RUN-ACTV1",
      purpose: "shop_sync",
      status: "waiting",
      waitingCause: "rate_limited",
      waitingGateKey: "shop:MEM-0001",
      waitingDetail: "Shop 429",
      retryAt: new Date(now + 60_000).toISOString(),
      yieldedToDaylight: false,
      updatedAt: new Date(now).toISOString(),
      finishedAt: null,
    });

    // Look up by both UUID and shortcode.
    expect(await machinery.getRun("RUN-ACTV1")).toMatchObject({
      runId: "run-active-1",
      waitingCause: "rate_limited",
      waitingGateKey: "shop:MEM-0001",
    });

    // Insert 105 finished runs and verify hot cache prunes to 100 finished + 1 active = 101 total.
    for (let i = 0; i < 105; i++) {
      const ts = new Date(now + i * 1_000).toISOString();
      await machinery.finishRun({
        runId: `run-done-${i}`,
        shortcode: `RUN-D${String(i).padStart(4, "0")}`,
        purpose: "mail_discovery",
        status: "completed",
        waitingCause: null,
        waitingGateKey: null,
        waitingDetail: null,
        retryAt: null,
        yieldedToDaylight: false,
        updatedAt: ts,
        finishedAt: ts,
      });
    }

    const activeOnly = await machinery.listRuns({ includeFinished: false });
    expect(activeOnly.map((r: { runId: string }) => r.runId)).toEqual([
      "run-active-1",
    ]);

    const countRes = await operator.execute(
      { binding: "HOUSEHOLD_MACHINERY", name },
      {
        kind: "query",
        sql: "SELECT COUNT(*) FILTER (WHERE finished_at_ms IS NOT NULL) AS finished_cnt, COUNT(*) FILTER (WHERE finished_at_ms IS NULL) AS active_cnt FROM active_runs",
        params: [],
        write: false,
      },
    );
    expect(countRes).toMatchObject({
      ok: true,
      rows: [[100, 1]],
    });

    // Oldest finished run (0) pruned; newest (104) retained.
    expect(await machinery.getRun("run-done-0")).toBeNull();
    expect(await machinery.getRun("run-done-104")).not.toBeNull();

    // Dirty signaling arms the alarm immediately; markDirtyDrained clears dirty state.
    expect(await machinery.dirtyStatus()).toMatchObject({
      neonHasDirty: false,
    });
    const dirty = await machinery.notifyDirty({ now, routine: false });
    expect(dirty.neonHasDirty).toBe(true);
    const alarmAfterDirty = await runInDurableObject(machinery, (_i, state) =>
      state.storage.getAlarm(),
    );
    expect(alarmAfterDirty).not.toBeNull();

    const drained = await machinery.markDirtyDrained(now + 1_000);
    expect(drained.neonHasDirty).toBe(false);

    // Operator write to scheduled_passes auto-rearms alarm via onOperatorWrite.
    const writeRes = await operator.execute(
      { binding: "HOUSEHOLD_MACHINERY", name },
      {
        kind: "query",
        sql: "INSERT INTO scheduled_passes (name, key, state, next_due_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?)",
        params: [
          "derived.snapshot",
          "default",
          "due",
          Date.now() + 60_000,
          Date.now(),
        ],
        write: true,
      },
    );
    expect(writeRes).toMatchObject({ ok: true });
    if (!writeRes.ok) throw new Error(writeRes.error);
    expect(writeRes.rowsWritten).toBeGreaterThanOrEqual(1);
    const alarmAfterWrite = await runInDurableObject(machinery, (_i, state) =>
      state.storage.getAlarm(),
    );
    expect(alarmAfterWrite).not.toBeNull();
  });

  it("enforces 4-slot coordinator concurrency leases with expiry reaping and release", async () => {
    const name = `household-slots-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const now = Date.now();

    for (let i = 1; i <= 4; i++) {
      const res = await machinery.acquireCoordinatorSlot(`run-${i}`, {
        maxSlots: 4,
        leaseMs: 60_000,
        now,
      });
      expect(res.ok).toBe(true);
    }

    // 5th distinct run is deferred until a slot frees or expires.
    const fifth = await machinery.acquireCoordinatorSlot("run-5", {
      maxSlots: 4,
      leaseMs: 60_000,
      now: now + 1_000,
    });
    expect(fifth).toMatchObject({ ok: false, activeCount: 4 });

    // Re-acquiring an already-held slot renews cleanly.
    const renew = await machinery.acquireCoordinatorSlot("run-1", {
      maxSlots: 4,
      leaseMs: 60_000,
      now: now + 1_000,
    });
    expect(renew.ok).toBe(true);

    // Releasing frees capacity immediately.
    await machinery.releaseCoordinatorSlot("run-2");
    const fifthAfterRelease = await machinery.acquireCoordinatorSlot("run-5", {
      maxSlots: 4,
      leaseMs: 60_000,
      now: now + 2_000,
    });
    expect(fifthAfterRelease.ok).toBe(true);

    // Expired leases are reaped automatically.
    const sixthAfterExpiry = await machinery.acquireCoordinatorSlot("run-6", {
      maxSlots: 4,
      leaseMs: 60_000,
      now: now + 120_000,
    });
    expect(sixthAfterExpiry.ok).toBe(true);
  });

  it("schedules, dispatches, checkpoints, settles passes and auto-deletes ephemeral passes", async () => {
    const name = `household-passes-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: { BACKGROUND_QUEUE: { sendBatch } },
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        const scheduled = await instance.schedulePass({
          name: "derived.snapshot",
          key: "default",
          routine: false,
          priority: 10,
          cursor: { afterId: null },
          now: DAYTIME_MORNING_MS,
        });
        expect(scheduled).toMatchObject({
          scheduled: true,
          live: true,
          state: "due",
        });

        await instance.schedulePass({
          name: "location.inventory",
          key: "loc-1",
          routine: false,
          ephemeral: true,
          cursor: { locationId: "loc-1" },
          now: DAYTIME_MORNING_MS,
        });

        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(1);
        const message = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[0]?.[0]?.[0]?.body,
        );
        expect(message.admitted).toBe(true);
        expect(message.dispatchPasses).toHaveLength(2);

        const snapshotDispatch = message.dispatchPasses?.find(
          (p) => p.name === "derived.snapshot",
        );
        const ephemeralDispatch = message.dispatchPasses?.find(
          (p) => p.name === "location.inventory",
        );
        expect(snapshotDispatch).toBeDefined();
        expect(ephemeralDispatch).toBeDefined();

        // Fenced checkpoint: wrong token rejected, active token updates cursor.
        expect(
          await instance.checkpointPass({
            name: "derived.snapshot",
            key: "default",
            token: "wrong-token",
            cursor: { afterId: "bad" },
          }),
        ).toEqual({ ok: false });
        expect(
          await instance.checkpointPass({
            name: "derived.snapshot",
            key: "default",
            token: snapshotDispatch!.token,
            cursor: { afterId: "ent-42" },
            now: DAYTIME_MORNING_MS + 500,
          }),
        ).toEqual({ ok: true });
        expect(
          (await instance.getScheduledPass("derived.snapshot"))?.cursor,
        ).toEqual({ afterId: "ent-42" });

        // Fenced settle: wrong token rejected.
        expect(
          await instance.settlePass({
            name: "derived.snapshot",
            key: "default",
            token: "wrong-token",
            outcome: "ok",
            done: true,
            cursor: null,
          }),
        ).toMatchObject({ accepted: false });

        // Valid settle records durationHistory, passHistory, and returns to idle.
        const settled = await instance.settlePass({
          name: "derived.snapshot",
          key: "default",
          token: snapshotDispatch!.token,
          outcome: "ok",
          done: true,
          cursor: {
            cleanAt: new Date(DAYTIME_MORNING_MS + 1_000).toISOString(),
          },
          durationSample: {
            ms: 250,
            at: new Date(DAYTIME_MORNING_MS + 1_000).toISOString(),
          },
          now: DAYTIME_MORNING_MS + 1_000,
        });
        expect(settled).toEqual({
          accepted: true,
          state: "idle",
          nextDueAt: null,
        });

        const afterSnapshot =
          await instance.getScheduledPass("derived.snapshot");
        expect(afterSnapshot).toMatchObject({
          state: "idle",
          claimToken: null,
          durationHistory: [{ ms: 250 }],
        });

        // Ephemeral pass auto-deletes on completion while recording history.
        const ephemeralSettled = await instance.settlePass({
          name: "location.inventory",
          key: "loc-1",
          token: ephemeralDispatch!.token,
          outcome: "ok",
          done: true,
          cursor: null,
          now: DAYTIME_MORNING_MS + 1_500,
        });
        expect(ephemeralSettled).toEqual({
          accepted: true,
          state: "deleted",
          nextDueAt: null,
        });
        expect(
          await instance.getScheduledPass("location.inventory", "loc-1"),
        ).toBeNull();

        const history = await instance.passHistory();
        expect(history.map((h: PassHistoryEntry) => h.name)).toEqual([
          "location.inventory",
          "derived.snapshot",
        ]);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("gates routine passes and routine dirty signals during quiet hours and records yieldedToDaylight", async () => {
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(
      `household-quiet-${crypto.randomUUID()}`,
    );

    await runInDurableObject(machinery, async (instance, state) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: { BACKGROUND_QUEUE: { sendBatch } },
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(QUIET_NIGHT_MS);
      try {
        // Routine dirty signal during quiet hours holds until 07:00 PT without sending to queue.
        await instance.notifyDirty({ routine: true, now: QUIET_NIGHT_MS });
        expect(await state.storage.getAlarm()).toBe(NEXT_DAYLIGHT_MS);

        // Routine pass scheduled during quiet hours enters waiting/quiet_hours.
        const routinePass = await instance.schedulePass({
          name: "retention",
          key: "default",
          routine: true,
          now: QUIET_NIGHT_MS,
        });
        expect(routinePass).toMatchObject({
          scheduled: true,
          state: "waiting",
        });
        expect(await instance.getScheduledPass("retention")).toMatchObject({
          waitCause: "quiet_hours",
        });

        // Alarm firing during quiet hours dispatches nothing for routine work.
        await instance.alarm();
        expect(sendBatch).not.toHaveBeenCalled();

        // Immediate dirty signal + member pass DO dispatch during quiet hours.
        await instance.notifyDirty({ routine: false, now: QUIET_NIGHT_MS });
        await instance.schedulePass({
          name: "purchase.discovery",
          key: "default",
          memberRequested: true,
          now: QUIET_NIGHT_MS,
        });
        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(1);
        const msg = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[0]?.[0]?.[0]?.body,
        );
        expect(msg.admitted).toBe(true);
        expect(msg.drainScopes).toBe(true);
        expect(msg.dispatchPasses?.map((p) => p.name)).toEqual([
          "purchase.discovery",
        ]);

        // Settling with waitForDaylight yields to 07:00 PT and releases admission.
        const token = msg.dispatchPasses![0]!.token;
        const yielded = await instance.settlePass({
          name: "purchase.discovery",
          key: "default",
          token,
          outcome: "ok",
          done: false,
          cursor: { emailAfter: null },
          waitForDaylight: true,
          now: QUIET_NIGHT_MS + 1_000,
        });
        expect(yielded).toEqual({
          accepted: true,
          state: "waiting",
          nextDueAt: new Date(NEXT_DAYLIGHT_MS).toISOString(),
        });
        expect(
          await instance.getScheduledPass("purchase.discovery"),
        ).toMatchObject({
          yieldedToDaylight: true,
          waitCause: "quiet_hours",
          routine: true,
          admittedAt: null,
        });

        // markDirtyDrained with future routine deadline clamps alarm to daylight.
        await instance.markDirtyDrained({
          now: QUIET_NIGHT_MS + 2_000,
          nextRoutineAtMs: QUIET_NIGHT_MS + 60_000,
        });
        expect((await instance.dirtyStatus()).neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).toBe(NEXT_DAYLIGHT_MS);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("admits 07:00/19:00 PT slots, daily upkeep once per day, and nudges stale RunDOs in watchdogTick", async () => {
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(
      `household-watchdog-${crypto.randomUUID()}`,
    );

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      const wakeCalls: Array<{ runId: string; reason: string | undefined }> =
        [];
      const runNamespace = {
        getByName: (runId: string) => ({
          wake: async (reason?: string) => {
            wakeCalls.push({ runId, reason });
          },
        }),
      };
      Object.defineProperty(instance, "env", {
        value: {
          BACKGROUND_QUEUE: { sendBatch },
          RUN: runNamespace,
        },
      });

      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        await instance.upsertRun({
          runId: "run-stale-1",
          shortcode: "RUN-STALE",
          purpose: "mail_discovery",
          status: "running",
          waitingCause: null,
          waitingGateKey: null,
          waitingDetail: null,
          retryAt: null,
          yieldedToDaylight: false,
          updatedAt: new Date(DAYTIME_MORNING_MS - 20 * 60_000).toISOString(),
          finishedAt: null,
        });
        await instance.upsertRun({
          runId: "run-fresh-1",
          shortcode: "RUN-FRESH",
          purpose: "shop_sync",
          status: "running",
          waitingCause: null,
          waitingGateKey: null,
          waitingDetail: null,
          retryAt: null,
          yieldedToDaylight: false,
          updatedAt: new Date(DAYTIME_MORNING_MS - 60_000).toISOString(),
          finishedAt: null,
        });

        const first = await instance.watchdogTick(DAYTIME_MORNING_MS);
        expect(first).toEqual({
          alarmArmed: true,
          slotAdmitted: DAYTIME_MORNING_SLOT,
          upkeepAdmittedDay: DAYTIME_DAY,
          staleRunsWoken: 1,
          dispatched: true,
        });
        expect(wakeCalls).toEqual([
          { runId: "run-stale-1", reason: "watchdog" },
        ]);
        expect(await instance.scheduleState()).toMatchObject({
          lastMailCheckSlot: DAYTIME_MORNING_SLOT,
          lastUpkeepDay: DAYTIME_DAY,
          lastOauthPruneSlot: DAYTIME_MORNING_SLOT,
        });

        // Second tick in the same slot does not re-admit slot, upkeep, or stale check.
        clock.mockReturnValue(DAYTIME_MORNING_MS + 60_000);
        const second = await instance.watchdogTick(DAYTIME_MORNING_MS + 60_000);
        expect(second.slotAdmitted).toBeNull();
        expect(second.upkeepAdmittedDay).toBeNull();
        expect(second.staleRunsWoken).toBe(0);

        // Evening tick admits 19:00 slot without repeating daily upkeep.
        clock.mockReturnValue(DAYTIME_EVENING_MS);
        const evening = await instance.watchdogTick(DAYTIME_EVENING_MS);
        expect(evening.slotAdmitted).toBe(DAYTIME_EVENING_SLOT);
        expect(evening.upkeepAdmittedDay).toBeNull();
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("executes calendar.invalidate directly inside alarm() with backoff on failure and zero queue dispatches", async () => {
    const name = `household-calendar-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      const markDirty = vi
        .fn()
        .mockRejectedValueOnce(new Error("Synthetic calendar DO outage"))
        .mockResolvedValueOnce(undefined);
      Object.defineProperty(instance, "env", {
        value: {
          BACKGROUND_QUEUE: { sendBatch },
          CALENDAR_FEED: {
            getByName: () => ({ markDirty }),
          },
        },
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        await instance.schedulePass({
          name: "calendar.invalidate",
          key: "https://cubby.example.test",
          routine: false,
          ephemeral: true,
          cursor: {
            origin: "https://cubby.example.test",
            reason: "task.updated",
          },
          now: DAYTIME_MORNING_MS,
        });

        // First attempt fails -> exponential backoff (30s), zero queue send.
        await instance.alarm();
        expect(markDirty).toHaveBeenCalledTimes(1);
        expect(sendBatch).not.toHaveBeenCalled();
        const failed = await instance.getScheduledPass(
          "calendar.invalidate",
          "https://cubby.example.test",
        );
        expect(failed).toMatchObject({
          state: "waiting",
          attempts: 1,
          lastError: "Synthetic calendar DO outage",
        });

        // Advance past backoff -> direct execution succeeds, row deleted, history recorded.
        clock.mockReturnValue(DAYTIME_MORNING_MS + 35_000);
        await instance.alarm();
        expect(markDirty).toHaveBeenCalledTimes(2);
        expect(markDirty).toHaveBeenLastCalledWith(
          "task.updated",
          "https://cubby.example.test",
        );
        expect(sendBatch).not.toHaveBeenCalled();
        expect(
          await instance.getScheduledPass(
            "calendar.invalidate",
            "https://cubby.example.test",
          ),
        ).toBeNull();
        expect(
          (await instance.passHistory()).map((h: PassHistoryEntry) => h.name),
        ).toContain("calendar.invalidate");
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("manages pending kernel wake offers and wake_recovery replay/claim/ack across eviction", async () => {
    const name = `household-wake-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);
    const minutes = (count: number) =>
      new Date(DAYTIME_MORNING_MS + count * 60_000).toISOString();
    const [sooner, later, latest] = [minutes(5), minutes(10), minutes(11)];
    const token = crypto.randomUUID();
    const refused = crypto.randomUUID();
    const arm = (t: string) => ({ token: t, admitted: true as const });

    await runInDurableObject(machinery, async (instance) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        expect(
          await instance.offerKernelWake({ at: later, arm: arm(token) }),
        ).toBe(later);
        // Retry of the same token wins idempotently.
        expect(
          await instance.offerKernelWake({ at: later, arm: arm(token) }),
        ).toBe(later);
        // Competing token at same/later time is refused.
        expect(
          await instance.offerKernelWake({ at: later, arm: arm(refused) }),
        ).toBeNull();
        expect(await instance.offerKernelWake({ at: latest })).toBeNull();
        expect(await instance.hasPendingWakeRecovery(token)).toBe(true);
        expect(await instance.hasPendingWakeRecovery(refused)).toBe(false);

        // Sooner wake replaces pending wake; clearing superseded timestamp keeps sooner.
        expect(await instance.offerKernelWake({ at: sooner })).toBe(sooner);
        await instance.clearKernelWake([later]);
        expect(await instance.offerKernelWake({ at: sooner })).toBeNull();
        await instance.clearKernelWake([sooner]);
        expect(await instance.offerKernelWake({ at: later })).toBe(later);
      } finally {
        clock.mockRestore();
      }
    });

    // Arm additional wakes, ack one, evict DO, and verify batched replay + isolated claim.
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    await machinery.armWakeRecovery({
      token: first,
      admitted: true,
      at: null,
    });
    await machinery.armWakeRecovery({
      token: second,
      at: later,
      ring: true,
    });
    await machinery.ackWakeRecovery([first]);
    await evictDurableObject(machinery);

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: { BACKGROUND_QUEUE: { sendBatch } },
      });
      const replayNow = Date.parse(later) + 60_001;
      const clock = vi.spyOn(Date, "now").mockReturnValue(replayNow);
      try {
        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(1);
        const batch = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[0]?.[0]?.[0]?.body,
        ).recoveryBatch;
        if (!batch) throw new Error("Expected recoveryBatch publication");
        expect(batch.wakes).toEqual(
          expect.arrayContaining([
            { token, at: later },
            { token: second, ring: true },
          ]),
        );

        const firstClaim = await instance.claimWakeRecoveryBatch(batch.id, [
          token,
          second,
        ]);
        expect(firstClaim.sort()).toEqual([token, second].sort());
        const secondClaim = await instance.claimWakeRecoveryBatch(batch.id, [
          token,
          second,
        ]);
        expect(secondClaim).toEqual([]);

        await instance.ackWakeRecovery([token, second], batch.id);
        expect(await instance.hasPendingWakeRecovery(token)).toBe(false);
        expect(await instance.hasPendingWakeRecovery(second)).toBe(false);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("supports startDrain/drainProgress, retryPass, promotePass, wakePasses, and wakeWaitingByCause", async () => {
    const name = `household-control-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);

    // Drain lifecycle: startDrain -> idempotent second start -> settle -> idle.
    const started = await machinery.startDrain(DAYTIME_MORNING_MS);
    expect(started.existing).toBe(false);
    expect(await machinery.drainProgress()).toMatchObject({
      id: started.id,
      phase: "admitting",
      processed: 0,
    });
    const duplicate = await machinery.startDrain(DAYTIME_MORNING_MS + 100);
    expect(duplicate).toEqual({ id: started.id, existing: true });

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      const runWakes: Array<{ runId: string; reason: string | undefined }> = [];
      Object.defineProperty(instance, "env", {
        value: {
          BACKGROUND_QUEUE: { sendBatch },
          RUN: {
            getByName: (runId: string) => ({
              wake: async (reason?: string) => {
                runWakes.push({ runId, reason });
              },
            }),
          },
        },
      });
      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        await instance.alarm();
        const drainDispatch = backgroundTaskMessageSchema
          .parse(sendBatch.mock.calls[0]?.[0]?.[0]?.body)
          .dispatchPasses?.find((p) => p.name === "household.drain");
        expect(drainDispatch).toBeDefined();

        await instance.settlePass({
          name: "household.drain",
          key: "default",
          token: drainDispatch!.token,
          outcome: "ok",
          done: true,
          cursor: {
            id: started.id,
            phase: "idle",
            startedAt: new Date(DAYTIME_MORNING_MS).toISOString(),
            processed: 3,
          },
          now: DAYTIME_MORNING_MS + 1_000,
        });
        expect(await instance.drainProgress()).toMatchObject({
          id: started.id,
          phase: "idle",
          processed: 3,
        });

        // promotePass lifts a quiet-hours pass to due immediately.
        clock.mockReturnValue(QUIET_NIGHT_MS);
        await instance.schedulePass({
          name: "embedding.sync",
          key: "default",
          routine: true,
          now: QUIET_NIGHT_MS,
        });
        expect(await instance.getScheduledPass("embedding.sync")).toMatchObject(
          {
            state: "waiting",
            waitCause: "quiet_hours",
          },
        );
        expect(
          await instance.promotePass(
            "embedding.sync",
            "default",
            QUIET_NIGHT_MS,
          ),
        ).toEqual({ promoted: true });
        expect(await instance.getScheduledPass("embedding.sync")).toMatchObject(
          {
            state: "due",
            routine: false,
            waitCause: null,
          },
        );

        // retryPass revives an exhausted failed pass.
        clock.mockReturnValue(DAYTIME_MORNING_MS + 5_000);
        await instance.schedulePass({
          name: "retention",
          key: "default",
          routine: false,
          maxAttempts: 1,
          now: DAYTIME_MORNING_MS + 5_000,
        });
        await instance.alarm();
        const retentionDispatch = backgroundTaskMessageSchema
          .parse(
            sendBatch.mock.calls[sendBatch.mock.calls.length - 1]?.[0]?.[0]
              ?.body,
          )
          .dispatchPasses?.find((p) => p.name === "retention");
        await instance.settlePass({
          name: "retention",
          key: "default",
          token: retentionDispatch!.token,
          outcome: "error",
          done: false,
          cursor: null,
          failureKind: "permanent",
          error: "Synthetic fatal failure",
          now: DAYTIME_MORNING_MS + 6_000,
        });
        expect(await instance.getScheduledPass("retention")).toMatchObject({
          state: "failed",
          attempts: 1,
          lastError: "Synthetic fatal failure",
        });
        expect(
          await instance.retryPass(
            "retention",
            "default",
            DAYTIME_MORNING_MS + 7_000,
          ),
        ).toEqual({ retried: true });
        expect(await instance.getScheduledPass("retention")).toMatchObject({
          state: "due",
          attempts: 0,
          lastError: null,
        });

        // wakePasses wakes keyed image.metadata and maps statement.classify-history:<selection> to default.
        await instance.schedulePass({
          name: "image.metadata",
          key: "img-1:rev1",
          routine: false,
          availableAtMs: DAYTIME_MORNING_MS + 600_000,
          now: DAYTIME_MORNING_MS + 7_000,
        });
        await instance.schedulePass({
          name: "statement.classify-history",
          key: "default",
          routine: false,
          availableAtMs: DAYTIME_MORNING_MS + 600_000,
          now: DAYTIME_MORNING_MS + 7_000,
        });
        const wakeRes = await instance.wakePasses(
          [
            { name: "image.metadata", key: "img-1:rev1" },
            { name: "statement.classify-history", key: "selection-uuid-1" },
          ],
          { member: true, now: DAYTIME_MORNING_MS + 8_000 },
        );
        expect(wakeRes).toEqual({ woken: 2 });
        expect(
          await instance.getScheduledPass("image.metadata", "img-1:rev1"),
        ).toMatchObject({ state: "due" });
        expect(
          await instance.getScheduledPass(
            "statement.classify-history",
            "default",
          ),
        ).toMatchObject({ state: "due" });

        // wakeWaitingByCause wakes matching waiting pass and matching active RunDO filtered by evidence.
        clock.mockReturnValue(DAYTIME_MORNING_MS + 8_000);
        await instance.schedulePass({
          name: "shop.discovery",
          key: "default",
          routine: false,
          now: DAYTIME_MORNING_MS + 8_000,
        });
        await instance.alarm();
        const shopDispatch = backgroundTaskMessageSchema
          .parse(
            sendBatch.mock.calls[sendBatch.mock.calls.length - 1]?.[0]?.[0]
              ?.body,
          )
          .dispatchPasses?.find((p) => p.name === "shop.discovery");
        await instance.settlePass({
          name: "shop.discovery",
          key: "default",
          token: shopDispatch!.token,
          outcome: "error",
          done: false,
          cursor: null,
          failureKind: "deferred",
          waitCause: "configuration",
          error: "missing config cfg-1",
          nextDueAtMs: DAYTIME_MORNING_MS + 600_000,
          now: DAYTIME_MORNING_MS + 9_000,
        });
        await instance.upsertRun({
          runId: "run-wait-match",
          shortcode: "RUN-WMAT",
          purpose: "mail_discovery",
          status: "waiting",
          waitingCause: "configuration",
          waitingGateKey: null,
          waitingDetail: "needs cfg-1",
          retryAt: null,
          yieldedToDaylight: false,
          updatedAt: new Date(DAYTIME_MORNING_MS + 9_000).toISOString(),
          finishedAt: null,
        });
        await instance.upsertRun({
          runId: "run-wait-other",
          shortcode: "RUN-WOTH",
          purpose: "mail_discovery",
          status: "waiting",
          waitingCause: "configuration",
          waitingGateKey: null,
          waitingDetail: "needs cfg-2",
          retryAt: null,
          yieldedToDaylight: false,
          updatedAt: new Date(DAYTIME_MORNING_MS + 9_000).toISOString(),
          finishedAt: null,
        });
        const causeWake = await instance.wakeWaitingByCause({
          causes: ["configuration"],
          evidence: "cfg-1",
          now: DAYTIME_MORNING_MS + 10_000,
        });
        expect(causeWake).toEqual({ runsWoken: 1, passesWoken: 1 });
        expect(runWakes).toEqual([
          { runId: "run-wait-match", reason: "cause:configuration" },
        ]);
        expect(await instance.getScheduledPass("shop.discovery")).toMatchObject(
          {
            state: "due",
            waitCause: null,
          },
        );
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("caps passHistory at 500 entries on completion", async () => {
    const name = `household-history-cap-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);

    // Seed 505 pass_history rows directly in DO SQLite and verify one settle prunes back to 500.
    await runInDurableObject(machinery, async (instance, state) => {
      state.storage.sql.exec(
        "WITH RECURSIVE cnt(x) AS (SELECT 0 UNION ALL SELECT x + 1 FROM cnt WHERE x < 504) INSERT INTO pass_history (name, started_at_ms, done_at_ms) SELECT 'pass-' || x, ? + x, ? + x + 10 FROM cnt",
        DAYTIME_MORNING_MS,
        DAYTIME_MORNING_MS,
      );
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: { BACKGROUND_QUEUE: { sendBatch } },
      });
      const clock = vi
        .spyOn(Date, "now")
        .mockReturnValue(DAYTIME_MORNING_MS + 20_000);
      try {
        await instance.schedulePass({
          name: "oauth.prune",
          key: "default",
          routine: false,
          now: DAYTIME_MORNING_MS + 20_000,
        });
        await instance.alarm();
        const dispatch = backgroundTaskMessageSchema
          .parse(sendBatch.mock.calls[0]?.[0]?.[0]?.body)
          .dispatchPasses?.find((p) => p.name === "oauth.prune");
        await instance.settlePass({
          name: "oauth.prune",
          key: "default",
          token: dispatch!.token,
          outcome: "ok",
          done: true,
          cursor: null,
          now: DAYTIME_MORNING_MS + 21_000,
        });
      } finally {
        clock.mockRestore();
      }
    });

    const history = await machinery.passHistory();
    expect(history).toHaveLength(500);
    expect(history[0]?.name).toBe("oauth.prune");
    const countHistory = await operator.execute(
      { binding: "HOUSEHOLD_MACHINERY", name },
      {
        kind: "query",
        sql: "SELECT COUNT(*) FROM pass_history",
        params: [],
        write: false,
      },
    );
    expect(countHistory).toMatchObject({ ok: true, rows: [[500]] });
  });

  it("preserves immediateDirty when notifyDirty arrives after drainStartedAtMs", async () => {
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(
      `household-drain-race-${crypto.randomUUID()}`,
    );

    await runInDurableObject(machinery, async (instance, state) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        // Initial dirty write before drain starts, then a newer notifyDirty during drain.
        await instance.notifyDirty({
          routine: false,
          now: DAYTIME_MORNING_MS,
        });
        const drainStartedAtMs = DAYTIME_MORNING_MS + 1_000;
        await instance.notifyDirty({
          routine: false,
          now: DAYTIME_MORNING_MS + 2_000,
        });

        // Drain completes and reports drainStartedAtMs before the concurrent notifyDirty.
        clock.mockReturnValue(DAYTIME_MORNING_MS + 3_000);
        const drained = await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 3_000,
          drainStartedAtMs,
        });
        expect(drained.neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).not.toBeNull();

        // A subsequent drain starting after the newer notifyDirty clears it cleanly.
        const secondDrainStart = DAYTIME_MORNING_MS + 4_000;
        clock.mockReturnValue(DAYTIME_MORNING_MS + 5_000);
        const cleared = await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 5_000,
          drainStartedAtMs: secondDrainStart,
        });
        expect(cleared.neonHasDirty).toBe(false);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("uses monotonic dirtySeq to survive Worker-vs-DO clock skew and prunes ghost active_runs", async () => {
    const name = `household-seq-ghost-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: {
          ...env,
          BACKGROUND_QUEUE: { sendBatch },
        },
        configurable: true,
      });

      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        await instance.notifyDirty({ routine: false, now: DAYTIME_MORNING_MS });
        await instance.alarm();
        const dispatched = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[0]?.[0]?.[0]?.body,
        );
        expect(dispatched.drainScopes).toBe(true);
        expect(dispatched.dirtySeq).toBe(1);

        // A second notifyDirty arrives even with an earlier wall-clock timestamp (clock skew).
        await instance.notifyDirty({
          routine: false,
          now: DAYTIME_MORNING_MS - 5_000,
        });
        const stillDirty = await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 5_000,
          dirtySeq: dispatched.dirtySeq,
          drainStartedAtMs: DAYTIME_MORNING_MS + 10_000,
        });
        expect(stillDirty.neonHasDirty).toBe(true);

        // Draining with the current dirtySeq (2) clears it cleanly.
        const cleared = await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 6_000,
          dirtySeq: 2,
        });
        expect(cleared.neonHasDirty).toBe(false);

        // Insert a stale active_run whose RunDO is empty (already deleted itself).
        const ghostRunId = crypto.randomUUID();
        await instance.upsertRun({
          runId: ghostRunId,
          shortcode: "run-ghost",
          purpose: "mail_discovery",
          status: "running",
          waitingCause: null,
          waitingGateKey: null,
          waitingDetail: null,
          retryAt: null,
          yieldedToDaylight: false,
          updatedAt: new Date(DAYTIME_MORNING_MS - 30 * 60_000).toISOString(),
          finishedAt: null,
        });

        clock.mockReturnValue(DAYTIME_MORNING_MS + 20 * 60_000);
        const tick = await instance.watchdogTick(
          DAYTIME_MORNING_MS + 20 * 60_000,
        );
        expect(tick.staleRunsWoken).toBe(0);
        const pruned = await instance.getRun(ghostRunId);
        expect(pruned?.finishedAt).not.toBeNull();
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("schedules Gmail hourly during daytime and gates probe.release / funding.resume on waiters", async () => {
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(
      `household-hourly-gated-${crypto.randomUUID()}`,
    );

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: {
          ...env,
          BACKGROUND_QUEUE: { sendBatch },
        },
        configurable: true,
      });

      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        await instance.watchdogTick(DAYTIME_MORNING_MS);
        const sched1 = await instance.scheduleState();
        expect(sched1.lastGmailHourSlot).toMatch(/\/10$/);
        expect(await instance.getScheduledPass("probe.release")).toBeNull();
        expect(await instance.getScheduledPass("funding.resume")).toBeNull();
        expect(
          await instance.getScheduledPass("purchase.mailbox-discovery"),
        ).not.toBeNull();

        // Advance 1 hour (still daytime, same 07:00 twice-daily slot): Gmail advances!
        const nextHourMs = DAYTIME_MORNING_MS + 60 * 60_000;
        clock.mockReturnValue(nextHourMs);
        await instance.watchdogTick(nextHourMs);
        const sched2 = await instance.scheduleState();
        expect(sched2.lastGmailHourSlot).toMatch(/\/11$/);
        expect(sched2.lastMailCheckSlot).toBe(sched1.lastMailCheckSlot);

        // Record parked probe & funding waits; evening 19:00 PT slot schedules both.
        await instance.noteParkedCause("probe", nextHourMs);
        await instance.noteParkedCause("funding", nextHourMs);
        clock.mockReturnValue(DAYTIME_EVENING_MS);
        await instance.watchdogTick(DAYTIME_EVENING_MS);
        expect(await instance.getScheduledPass("probe.release")).not.toBeNull();
        expect(
          await instance.getScheduledPass("funding.resume"),
        ).not.toBeNull();
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("upserts missing statement.classify-history:default and image.metadata:<id>:<k> rows as due in wakePasses", async () => {
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(
      `household-wake-upsert-${crypto.randomUUID()}`,
    );

    await runInDurableObject(machinery, async (instance, state) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        const res = await instance.wakePasses(
          [
            {
              name: "statement.classify-history",
              key: "00000000-0000-0000-0000-000000000001",
            },
            {
              name: "image.metadata",
              key: "00000000-0000-0000-0000-000000000002:rev1",
            },
            {
              name: "image.metadata",
              key: ":invalid-empty-id",
            },
          ],
          { now: DAYTIME_MORNING_MS },
        );
        expect(res).toEqual({ woken: 2 });

        expect(
          await instance.getScheduledPass(
            "statement.classify-history",
            "default",
          ),
        ).toMatchObject({
          state: "due",
          routine: false,
          ephemeral: false,
          nextDueAt: new Date(DAYTIME_MORNING_MS).toISOString(),
        });
        expect(
          await instance.getScheduledPass(
            "statement.classify-history",
            "00000000-0000-0000-0000-000000000001",
          ),
        ).toBeNull();

        expect(
          await instance.getScheduledPass(
            "image.metadata",
            "00000000-0000-0000-0000-000000000002:rev1",
          ),
        ).toMatchObject({
          state: "due",
          routine: false,
          ephemeral: true,
          cursor: { imageId: "00000000-0000-0000-0000-000000000002" },
          nextDueAt: new Date(DAYTIME_MORNING_MS).toISOString(),
        });
        expect(
          await instance.getScheduledPass(
            "image.metadata",
            ":invalid-empty-id",
          ),
        ).toBeNull();
        expect(await state.storage.getAlarm()).not.toBeNull();
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("fair-shares pass dispatch so a burst of one pass name cannot starve sibling passes", async () => {
    const name = `household-fair-passes-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: {
          ...env,
          BACKGROUND_QUEUE: { sendBatch },
        },
        configurable: true,
      });

      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        // Flood with 12 immediate ephemeral image.metadata passes alongside 3 sibling pass names.
        for (let i = 0; i < 12; i++) {
          await instance.schedulePass({
            name: "image.metadata",
            key: `00000000-0000-0000-0000-${String(i + 1).padStart(12, "0")}:rev1`,
            routine: false,
            ephemeral: true,
            now: DAYTIME_MORNING_MS,
          });
        }
        await instance.schedulePass({
          name: "statement.classify-history",
          key: "default",
          routine: false,
          ephemeral: false,
          now: DAYTIME_MORNING_MS,
        });
        await instance.schedulePass({
          name: "shop.discovery",
          key: "default",
          routine: true,
          ephemeral: false,
          now: DAYTIME_MORNING_MS,
        });
        await instance.schedulePass({
          name: "purchase.mailbox-discovery",
          key: "default",
          routine: true,
          ephemeral: false,
          now: DAYTIME_MORNING_MS,
        });

        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(1);
        const dispatched = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[0]?.[0]?.[0]?.body,
        );
        const names = (dispatched.dispatchPasses ?? []).map((p) => p.name);
        expect(names).toHaveLength(8);
        // Immediate and routine siblings both make progress in the first dispatch batch
        // despite 12 due image.metadata passes.
        expect(names).toContain("image.metadata");
        expect(names).toContain("statement.classify-history");
        expect(names).toContain("shop.discovery");
        expect(names).toContain("purchase.mailbox-discovery");
        // Work-conserving refill gives remaining capacity back to image.metadata.
        expect(names.filter((n) => n === "image.metadata").length).toBe(5);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("rotates across more than 8 distinct due pass names over consecutive ticks without starving tail names", async () => {
    const name = `household-fair-rotate-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: {
          ...env,
          BACKGROUND_QUEUE: { sendBatch },
        },
        configurable: true,
      });

      const passNames = Array.from(
        { length: 10 },
        (_, i) => `synthetic.pass.${String(i).padStart(2, "0")}`,
      );
      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        for (const passName of passNames) {
          await instance.schedulePass({
            name: passName,
            key: "default",
            routine: true,
            ephemeral: false,
            now: DAYTIME_MORNING_MS,
          });
        }

        // First alarm dispatches 8 distinct passes.
        await instance.alarm();
        const firstBatch = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[0]?.[0]?.[0]?.body,
        );
        const firstPasses = firstBatch.dispatchPasses ?? [];
        expect(firstPasses).toHaveLength(8);

        // Re-schedule all 8 dispatched passes as immediately due again so a static
        // alphabetical ORDER BY would starve synthetic.pass.08 and synthetic.pass.09 forever.
        const secondNow = DAYTIME_MORNING_MS + 10_000;
        clock.mockReturnValue(secondNow);
        for (const p of firstPasses) {
          await instance.settlePass({
            name: p.name,
            key: p.key,
            token: p.token,
            outcome: "ok",
            done: false,
            nextDueAtMs: secondNow,
            now: secondNow,
          });
        }

        await instance.alarm();
        const secondBatch = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[1]?.[0]?.[0]?.body,
        );
        const secondPasses = secondBatch.dispatchPasses ?? [];
        const seenAcrossTwoTicks = new Set([
          ...firstPasses.map((p) => p.name),
          ...secondPasses.map((p) => p.name),
        ]);
        expect(seenAcrossTwoTicks.size).toBe(10);
        expect(seenAcrossTwoTicks.has("synthetic.pass.08")).toBe(true);
        expect(seenAcrossTwoTicks.has("synthetic.pass.09")).toBe(true);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("preserves routineDirty and nextRoutineWakeAtMs when an immediate drain completes during quiet hours", async () => {
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(
      `household-quiet-routine-preserve-${crypto.randomUUID()}`,
    );

    await runInDurableObject(machinery, async (instance, state) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: {
          ...env,
          BACKGROUND_QUEUE: { sendBatch },
        },
        configurable: true,
      });

      const clock = vi.spyOn(Date, "now").mockReturnValue(QUIET_NIGHT_MS);
      try {
        // Routine work becomes dirty during quiet hours, followed by an immediate notification.
        await instance.notifyDirty({ routine: true, now: QUIET_NIGHT_MS });
        await instance.notifyDirty({
          routine: false,
          now: QUIET_NIGHT_MS + 500,
        });

        // Quiet-hours alarm dispatches immediate drain only; routineDirty stays set.
        clock.mockReturnValue(QUIET_NIGHT_MS + 1_000);
        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(1);
        const dispatched = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[0]?.[0]?.[0]?.body,
        );
        expect(dispatched.drainScopes).toBe(true);
        expect(dispatched.dirtySeq).toBe(2);

        // Immediate consumer finishes during quiet hours with matching dirtySeq and null wakes.
        clock.mockReturnValue(QUIET_NIGHT_MS + 2_000);
        const afterImmediate = await instance.markDirtyDrained({
          now: QUIET_NIGHT_MS + 2_000,
          dirtySeq: dispatched.dirtySeq,
          drainStartedAtMs: QUIET_NIGHT_MS + 1_000,
          nextImmediateAtMs: null,
          nextRoutineAtMs: null,
          exhausted: false,
        });
        expect(afterImmediate.neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).toBe(NEXT_DAYLIGHT_MS);

        // Even a consumer that started during quiet hours and finishes just after 07:00 PT
        // must not wipe routineDirty because routine work was not eligible when it started.
        clock.mockReturnValue(NEXT_DAYLIGHT_MS + 2_000);
        const acrossBoundary = await instance.markDirtyDrained({
          now: NEXT_DAYLIGHT_MS + 2_000,
          dirtySeq: dispatched.dirtySeq,
          drainStartedAtMs: NEXT_DAYLIGHT_MS - 1_000,
          nextImmediateAtMs: null,
          nextRoutineAtMs: null,
          exhausted: false,
        });
        expect(acrossBoundary.neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).toBe(
          NEXT_DAYLIGHT_MS + 2_000 + 100,
        );

        // Once daylight arrives and the routine drain runs, routineDirty dispatches and clears cleanly.
        clock.mockReturnValue(NEXT_DAYLIGHT_MS + 3_000);
        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(2);
        const morningDispatch = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[1]?.[0]?.[0]?.body,
        );
        expect(morningDispatch.drainScopes).toBe(true);

        clock.mockReturnValue(NEXT_DAYLIGHT_MS + 4_000);
        const cleared = await instance.markDirtyDrained({
          now: NEXT_DAYLIGHT_MS + 4_000,
          dirtySeq: morningDispatch.dirtySeq,
          drainStartedAtMs: NEXT_DAYLIGHT_MS + 3_000,
          nextImmediateAtMs: null,
          nextRoutineAtMs: null,
          exhausted: false,
          routineDrained: true,
        });
        expect(cleared.neonHasDirty).toBe(false);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("prevents out-of-order, duplicate, and overlapping markDirtyDrained calls from clobbering scheduled wakes", async () => {
    const name = `household-out-of-order-drain-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);

    await runInDurableObject(machinery, async (instance, state) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: {
          ...env,
          BACKGROUND_QUEUE: { sendBatch },
        },
        configurable: true,
      });

      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        // Tick 1 dispatches consumer A (dirtySeq = 1).
        await instance.notifyDirty({ routine: false, now: DAYTIME_MORNING_MS });
        await instance.alarm();
        const dispatchA = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[0]?.[0]?.[0]?.body,
        );
        expect(dispatchA.dirtySeq).toBe(1);

        // Tick 2 dispatches consumer B (dirtySeq = 2).
        clock.mockReturnValue(DAYTIME_MORNING_MS + 1_000);
        await instance.notifyDirty({
          routine: false,
          now: DAYTIME_MORNING_MS + 1_000,
        });
        await instance.alarm();
        const dispatchB = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[1]?.[0]?.[0]?.body,
        );
        expect(dispatchB.dirtySeq).toBe(2);

        // Consumer B completes first and schedules immediate + routine retry wakes.
        const immediateRetryAt = DAYTIME_MORNING_MS + 60_000;
        const routineRetryAt = DAYTIME_MORNING_MS + 120_000;
        clock.mockReturnValue(DAYTIME_MORNING_MS + 2_000);
        const afterB = await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 2_000,
          dirtySeq: dispatchB.dirtySeq,
          drainStartedAtMs: DAYTIME_MORNING_MS + 1_000,
          nextImmediateAtMs: immediateRetryAt,
          nextRoutineAtMs: routineRetryAt,
        });
        expect(afterB.neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).toBe(immediateRetryAt);

        // Stale consumer A (dirtySeq = 1) completes out of order with null wakes:
        // must preserve consumer B's scheduled wakes and alarm.
        clock.mockReturnValue(DAYTIME_MORNING_MS + 3_000);
        const afterStaleA = await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 3_000,
          dirtySeq: dispatchA.dirtySeq,
          drainStartedAtMs: DAYTIME_MORNING_MS,
          nextImmediateAtMs: null,
          nextRoutineAtMs: null,
        });
        expect(afterStaleA.neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).toBe(immediateRetryAt);

        // Duplicate redelivery of consumer B (same dirtySeq = 2) with null wakes also preserves wakes.
        clock.mockReturnValue(DAYTIME_MORNING_MS + 3_500);
        const afterDupB = await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 3_500,
          dirtySeq: dispatchB.dirtySeq,
          drainStartedAtMs: DAYTIME_MORNING_MS + 1_000,
          nextImmediateAtMs: null,
          nextRoutineAtMs: null,
        });
        expect(afterDupB.neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).toBe(immediateRetryAt);

        // Overlapping consumer without dirtySeq (started before B settled) also preserves wakes.
        clock.mockReturnValue(DAYTIME_MORNING_MS + 4_000);
        const afterNoSeq = await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 4_000,
          drainStartedAtMs: DAYTIME_MORNING_MS + 500,
          nextImmediateAtMs: null,
          nextRoutineAtMs: null,
        });
        expect(afterNoSeq.neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).toBe(immediateRetryAt);

        // A stale consumer reporting an EARLIER retry tightens the alarm instead of dropping it.
        const earlierRetryAt = DAYTIME_MORNING_MS + 30_000;
        clock.mockReturnValue(DAYTIME_MORNING_MS + 4_500);
        const afterEarlier = await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 4_500,
          dirtySeq: dispatchA.dirtySeq,
          drainStartedAtMs: DAYTIME_MORNING_MS,
          nextImmediateAtMs: earlierRetryAt,
          nextRoutineAtMs: null,
        });
        expect(afterEarlier.neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).toBe(earlierRetryAt);

        // When the tightened retry fires and drains cleanly, everything clears.
        clock.mockReturnValue(earlierRetryAt);
        await instance.alarm();
        const dispatchC = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[2]?.[0]?.[0]?.body,
        );
        clock.mockReturnValue(earlierRetryAt + 1_000);
        const cleared = await instance.markDirtyDrained({
          now: earlierRetryAt + 1_000,
          dirtySeq: dispatchC.dirtySeq,
          drainStartedAtMs: earlierRetryAt,
          nextImmediateAtMs: null,
          nextRoutineAtMs: null,
        });
        expect(cleared.neonHasDirty).toBe(false);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("does not clobber wakes or notifications written concurrently while runSchedulerTick awaits sendBatch", async () => {
    const name = `household-sendbatch-race-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;
    await machinery.scheduleState();
    await seedScheduleSlot(operator, name);

    await runInDurableObject(machinery, async (instance, state) => {
      let onSendBatch: ((body: unknown) => Promise<void>) | null = null;
      const sendBatch = vi.fn(
        async (messages: readonly { body: unknown }[]) => {
          await onSendBatch?.(messages[0]?.body);
        },
      );
      Object.defineProperty(instance, "env", {
        value: {
          ...env,
          BACKGROUND_QUEUE: { sendBatch },
        },
        configurable: true,
      });

      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        // Case 1: Due nextImmediateWakeAtMs dispatches, and a fast consumer settles a new future wake
        // before sendBatch resolves. runSchedulerTick must not wipe the new wake.
        const firstDueAt = DAYTIME_MORNING_MS + 10_000;
        const secondDueAt = DAYTIME_MORNING_MS + 45_000;
        await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS,
          nextImmediateAtMs: firstDueAt,
        });

        onSendBatch = async (body) => {
          const msg = backgroundTaskMessageSchema.parse(body);
          await instance.markDirtyDrained({
            now: firstDueAt + 50,
            dirtySeq: msg.dirtySeq,
            drainStartedAtMs: firstDueAt,
            nextImmediateAtMs: secondDueAt,
          });
        };

        clock.mockReturnValue(firstDueAt);
        await instance.alarm();
        expect((await instance.dirtyStatus()).neonHasDirty).toBe(true);
        expect(await state.storage.getAlarm()).toBe(secondDueAt);

        // Case 2: During quiet hours, an immediate tick awaits sendBatch while a concurrent
        // routine notifyDirty arrives. immediateDirty must still clear while routineDirty stays set.
        clock.mockReturnValue(QUIET_NIGHT_MS);
        await instance.markDirtyDrained({
          now: DAYTIME_MORNING_MS + 100_000,
          dirtySeq: 99,
          nextImmediateAtMs: null,
          nextRoutineAtMs: null,
        });
        await instance.notifyDirty({ routine: false, now: QUIET_NIGHT_MS });
        onSendBatch = async () => {
          await instance.notifyDirty({
            routine: true,
            now: QUIET_NIGHT_MS + 10,
          });
        };
        await instance.alarm();
        expect((await instance.dirtyStatus()).neonHasDirty).toBe(true);
        // Alarm is clamped to daylight (07:00 PT), proving immediateDirty cleared cleanly
        // and routineDirty remained armed.
        expect(await state.storage.getAlarm()).toBe(NEXT_DAYLIGHT_MS);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("releases a running pass's funding wait immediately when wakeWaitingByCause(funding) lands before settlePass (#4025)", async () => {
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(
      `household-funding-pass-race-${crypto.randomUUID()}`,
    );

    await runInDurableObject(machinery, async (instance) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: {
          ...env,
          BACKGROUND_QUEUE: { sendBatch },
        },
        configurable: true,
      });

      const clock = vi.spyOn(Date, "now").mockReturnValue(DAYTIME_MORNING_MS);
      try {
        await instance.schedulePass({
          name: "embedding.sync",
          key: "default",
          routine: false,
          priority: 10,
          now: DAYTIME_MORNING_MS,
        });
        await instance.alarm();
        const firstBatch = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls.at(-1)?.[0]?.[0]?.body,
        );
        const claimed = firstBatch.dispatchPasses?.find(
          (p) => p.name === "embedding.sync",
        );
        expect(claimed).toBeDefined();

        // Funding reset lands while embedding.sync is still running.
        await instance.wakeWaitingByCause({
          causes: ["funding"],
          now: DAYTIME_MORNING_MS + 1_000,
        });

        const sixHoursLater = DAYTIME_MORNING_MS + 6 * 60 * 60_000;
        const racedSettle = await instance.settlePass({
          name: "embedding.sync",
          key: "default",
          token: claimed!.token,
          outcome: "error",
          done: false,
          cursor: null,
          failureKind: "deferred",
          waitCause: "funding",
          nextDueAtMs: sixHoursLater,
          error: "Synthetic funding refusal",
          now: DAYTIME_MORNING_MS + 2_000,
        });
        expect(racedSettle).toMatchObject({
          accepted: true,
          state: "due",
          nextDueAt: new Date(DAYTIME_MORNING_MS + 2_000).toISOString(),
        });
        expect(
          await instance.getScheduledPass("embedding.sync", "default"),
        ).toMatchObject({
          state: "due",
          waitCause: null,
        });

        // Re-claim without an intervening funding reset -> parks normally for 6 hours.
        for (const other of firstBatch.dispatchPasses ?? []) {
          if (other.name === "embedding.sync") continue;
          await instance.settlePass({
            name: other.name,
            key: other.key,
            token: other.token,
            outcome: "ok",
            done: true,
            cursor: null,
            now: DAYTIME_MORNING_MS + 2_000,
          });
        }
        sendBatch.mockClear();
        clock.mockReturnValue(DAYTIME_MORNING_MS + 3_000);
        await instance.alarm();
        const secondBatch = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls.at(-1)?.[0]?.[0]?.body,
        );
        const reclaimed = secondBatch.dispatchPasses?.find(
          (p) => p.name === "embedding.sync",
        );
        expect(reclaimed).toBeDefined();

        const unracedSettle = await instance.settlePass({
          name: "embedding.sync",
          key: "default",
          token: reclaimed!.token,
          outcome: "error",
          done: false,
          cursor: null,
          failureKind: "deferred",
          waitCause: "funding",
          nextDueAtMs: sixHoursLater,
          error: "Synthetic unraced funding refusal",
          now: DAYTIME_MORNING_MS + 4_000,
        });
        expect(unracedSettle).toMatchObject({
          accepted: true,
          state: "waiting",
          nextDueAt: new Date(sixHoursLater).toISOString(),
        });
        expect(
          await instance.getScheduledPass("embedding.sync", "default"),
        ).toMatchObject({
          state: "waiting",
          waitCause: "funding",
        });
      } finally {
        clock.mockRestore();
      }
    });
  });
});
