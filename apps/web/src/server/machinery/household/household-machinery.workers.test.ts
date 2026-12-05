import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { DurableSqlEntrypointRpc } from "~/server/durable-sql-rpc";

describe("HouseholdMachineryDurableObject in workerd", () => {
  it("tracks active runs, prunes finished cache to 100, signals dirty Neon work, and rearms on operatorSql write", async () => {
    const name = `household-${crypto.randomUUID()}`;
    const machinery = env.HOUSEHOLD_MACHINERY.getByName(name);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;

    const now = Date.now();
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

    // Dirty signaling records state cleanly without duplicating wakeKernel queue dispatches in Ship 1.
    expect(await machinery.dirtyStatus()).toMatchObject({
      neonHasDirty: false,
    });
    const dirty = await machinery.notifyDirty(now);
    expect(dirty.neonHasDirty).toBe(true);
    const alarmAfterDirty = await runInDurableObject(machinery, (_i, state) =>
      state.storage.getAlarm(),
    );
    expect(alarmAfterDirty).toBeNull();

    const drained = await machinery.markDirtyDrained(now + 1_000);
    expect(drained.neonHasDirty).toBe(false);

    // Operator write to scheduled_passes auto-rearms alarm via onOperatorWrite.
    const writeRes = await operator.execute(
      { binding: "HOUSEHOLD_MACHINERY", name },
      {
        kind: "query",
        sql: "INSERT INTO scheduled_passes (name, key, next_due_at_ms, updated_at_ms) VALUES (?, ?, ?, ?)",
        params: [
          "fields.reconcile",
          "default",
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
});
