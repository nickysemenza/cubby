import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { DurableSqlEntrypointRpc } from "~/server/durable-sql-rpc";

import type { RunActorHost } from "./host";

describe("RunDurableObject in workerd", () => {
  it("manages start, confirm, pause, resume, promote, operatorSql auto-rearm, and cancel teardown", async () => {
    const runId = crypto.randomUUID();
    const runStub = env.RUN.getByName(runId);
    const machinery = env.HOUSEHOLD_MACHINERY.getByName("household");
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;

    const futureMs = Date.now() + 300_000;
    const started = await runStub.start({
      runId,
      purpose: "shop_sync",
      generation: 1,
      trigger: "manual",
      memberRequested: false,
      neonRowConfirmed: false,
      runAfterMs: futureMs,
      confirmDeadlineMs: Date.now() + 60_000,
      input: { kind: "shop_sync", mode: "incremental" },
      initialCursor: { from: "2026-01-01", to: "2026-01-14" },
    });
    expect(started).toMatchObject({
      runId,
      purpose: "shop_sync",
      generation: 1,
      status: "starting",
      memberRequested: false,
      commitSeqLanded: 0,
      commitSeqNext: 1,
    });

    const confirmed = await runStub.confirm(1);
    expect(confirmed.status).toBe("running");

    // HouseholdMachineryDO hot cache reflects the active Run.
    const cached = await machinery.listRuns({ limit: 50 });
    expect(
      cached.some(
        (r: { runId: string; status: string }) =>
          r.runId === runId && r.status === "running",
      ),
    ).toBe(true);

    // Pause parks the actor and clears its alarm.
    const paused = await runStub.pause("member_paused");
    expect(paused).toMatchObject({
      status: "parked",
      waitCause: null,
      retryAt: null,
    });

    // Promote raises memberRequested without overriding an explicit pause.
    const promoted = await runStub.promote(1);
    expect(promoted).toMatchObject({
      memberRequested: true,
      status: "parked",
      waitCause: null,
    });

    // Resume with higher generation bumps generation idempotently; stale generation ignored.
    const resumed = await runStub.resume({
      generation: 2,
      memberRequested: true,
      runAfterMs: futureMs,
      reason: "retry",
    });
    expect(resumed).toMatchObject({
      generation: 2,
      memberRequested: true,
      status: "running",
    });
    const staleResume = await runStub.resume({
      generation: 1,
      memberRequested: false,
    });
    expect(staleResume.generation).toBe(2);

    // operatorSql can inspect run_meta & cursor_state and trigger onOperatorWrite re-arm.
    const readRes = await operator.execute(
      { binding: "RUN", name: runId },
      {
        kind: "query",
        sql: "SELECT run_id, generation, status FROM run_meta",
        params: [],
        write: false,
      },
    );
    expect(readRes).toMatchObject({
      ok: true,
      rows: [[runId, 2, "running"]],
    });

    const newRetry = Date.now() + 120_000;
    const writeRes = await operator.execute(
      { binding: "RUN", name: runId },
      {
        kind: "query",
        sql: "UPDATE run_meta SET retry_at_ms = ? WHERE id = 1",
        params: [newRetry],
        write: true,
      },
    );
    expect(writeRes.ok).toBe(true);
    const alarmAfterWrite = await runInDurableObject(runStub, (_inst, state) =>
      state.storage.getAlarm(),
    );
    expect(alarmAfterWrite).toBeGreaterThanOrEqual(newRetry - 1_000);

    // Cancel marks finishing and alarm cleans up DO storage via deleteAll().
    const cancelling = await runStub.cancel({
      generation: 2,
      reason: "member_cancel",
    });
    expect(cancelling.status).toBe("finishing");

    const ran = await runDurableObjectAlarm(runStub);
    expect(ran).toBe(true);

    const afterTeardown = await runStub.state();
    expect(afterTeardown.status).toBe("empty");

    const cachedAfter = await machinery.listRuns({ limit: 50 });
    expect(
      cachedAfter.some(
        (r: { runId: string; status: string }) =>
          r.runId === runId && r.status === "cancelled",
      ),
    ).toBe(true);

    // P0-1 regression: retrying a cancelled Run after deleteAll() seeds commitSeqBase from Neon.
    const retried = await runStub.start({
      runId,
      purpose: "shop_sync",
      generation: 3,
      trigger: "manual",
      memberRequested: true,
      commitSeqBase: 2,
      neonRowConfirmed: true,
      runAfterMs: futureMs,
      input: { kind: "shop_sync", mode: "incremental" },
    });
    expect(retried).toMatchObject({
      generation: 3,
      status: "running",
      commitSeqLanded: 2,
      commitSeqNext: 3,
    });
  });

  it("keeps unused RunDO at zero tables on read-only state()", async () => {
    const runId = crypto.randomUUID();
    const runStub = env.RUN.getByName(runId);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;

    expect((await runStub.state()).status).toBe("empty");
    const schema = await operator.execute(
      { binding: "RUN", name: runId },
      { kind: "schema" },
    );
    expect(schema).toMatchObject({ ok: true, rows: [] });
  });

  it("queues coordinator events via enqueueEvent and syncs waitingCause to HouseholdMachineryDO", async () => {
    const runId = crypto.randomUUID();
    const runStub = env.RUN.getByName(runId);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;

    await runStub.start({
      runId,
      purpose: "mail_import",
      generation: 1,
      trigger: "event",
      memberRequested: false,
      neonRowConfirmed: true,
      runAfterMs: Date.now() + 300_000,
      input: { kind: "mail_import" },
    });

    const queued = await runStub.enqueueEvent(
      { kind: "start", eventId: "evt-1" },
      {
        generation: 1,
        memberRequested: true,
        drainAdmitted: true,
        runAfterMs: Date.now() + 300_000,
      },
    );
    expect(queued).toMatchObject({
      purpose: "mail_import",
      memberRequested: true,
      status: "running",
    });

    const eventsRow = await operator.execute(
      { binding: "RUN", name: runId },
      {
        kind: "query",
        sql: "SELECT cursor_json FROM cursor_state WHERE step_key = 'events'",
        params: [],
        write: false,
      },
    );
    expect(eventsRow.ok).toBe(true);
    if (!eventsRow.ok) throw new Error(eventsRow.error);
    expect(JSON.parse(String(eventsRow.rows[0]?.[0]))).toEqual([
      { kind: "start", eventId: "evt-1" },
    ]);
  });

  it("wakes a RunDO waiter directly from ProviderGateDurableObject when host is run", async () => {
    const runId = crypto.randomUUID();
    const gateKey = `gmail:test-${crypto.randomUUID()}`;
    const gate = env.PROVIDER_GATE.getByName(gateKey);
    const runStub = env.RUN.getByName(runId);

    await gate.configure({
      gateKey,
      provider: "gmail",
      label: "Gmail · Test",
      connected: true,
    });
    await runStub.start({
      runId,
      purpose: "mail_discovery",
      generation: 1,
      trigger: "manual",
      memberRequested: true,
      neonRowConfirmed: true,
      runAfterMs: Date.now() + 600_000,
      input: { kind: "mail_discovery" },
    });
    await runStub.pause("waiting_on_gmail");

    // Rate-limit the gate far enough in the past (>60s base backoff) so the alarm wakes the waiter immediately.
    const past = Date.now() - 120_000;
    await gate.reportOutcome({
      outcome: "rate_limited",
      retryAfterMs: 1_000,
      detail: "429 test",
      now: past,
    });
    const parked = await gate.acquireOrPark({
      runId,
      priority: 100,
      respectQuietHours: false,
      now: past,
    });
    expect(parked.ok).toBe(false);

    // Fire the ProviderGate alarm; it should call env.RUN.wake("provider_gate").
    await runDurableObjectAlarm(gate);

    const woken = await runStub.state();
    expect(woken.status).toBe("running");
    expect(woken.waitCause).toBeNull();
    expect((await gate.gateState()).waitingRunCount).toBe(0);

    // Stale-generation wakes and shop_prefetch wakes on a manually paused run are ignored.
    await runStub.pause("manual_pause");
    await runStub.wake("shop_prefetch", undefined, { generation: 1 });
    expect((await runStub.state()).status).toBe("parked");

    await runStub.resume({ generation: 2, memberRequested: true });
    await runStub.pause("paused_gen2");
    await runStub.wake("provider_gate", undefined, { generation: 1 });
    expect((await runStub.state()).status).toBe("parked");
  });

  it("auto-cleans an unconfirmed starting Run once confirmDeadlineMs passes", async () => {
    const runId = crypto.randomUUID();
    const runStub = env.RUN.getByName(runId);
    const expiredDeadline = Date.now() - 1_000;

    await runStub.start({
      runId,
      purpose: "shop_sync",
      generation: 1,
      trigger: "manual",
      memberRequested: true,
      neonRowConfirmed: false,
      confirmDeadlineMs: expiredDeadline,
      input: { kind: "shop_sync", mode: "incremental" },
    });
    await runDurableObjectAlarm(runStub);
    expect((await runStub.state()).status).toBe("empty");
  });

  it("syncs held for paused runs and cancelling (without finishedAt) on cancel before teardown", async () => {
    const runId = crypto.randomUUID();
    const runStub = env.RUN.getByName(runId);
    const machinery = env.HOUSEHOLD_MACHINERY.getByName("household");
    const futureMs = Date.now() + 300_000;

    await runStub.start({
      runId,
      purpose: "shop_sync",
      generation: 1,
      trigger: "manual",
      memberRequested: false,
      neonRowConfirmed: true,
      runAfterMs: futureMs,
      input: { kind: "shop_sync", mode: "incremental" },
    });

    await runStub.pause("member_paused");
    const heldSummary = await machinery.getRun(runId);
    expect(heldSummary).toMatchObject({
      runId,
      status: "held",
      waitingCause: null,
      finishedAt: null,
    });

    await runStub.cancel({ generation: 1, reason: "member_cancel" });
    const cancellingSummary = await machinery.getRun(runId);
    expect(cancellingSummary).toMatchObject({
      runId,
      status: "cancelling",
      finishedAt: null,
    });

    await runDurableObjectAlarm(runStub);
    const cancelledSummary = await machinery.getRun(runId);
    expect(cancelledSummary?.status).toBe("cancelled");
    expect(cancelledSummary?.finishedAt).not.toBeNull();
  });

  it("rejects enqueueEvent while flushing or finishing without mutating state or queueing events", async () => {
    const runId = crypto.randomUUID();
    const runStub = env.RUN.getByName(runId);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;

    await runStub.start({
      runId,
      purpose: "mail_import",
      generation: 1,
      trigger: "event",
      memberRequested: false,
      neonRowConfirmed: true,
      runAfterMs: Date.now() + 300_000,
      input: { kind: "mail_import" },
    });

    const markFlushing = await operator.execute(
      { binding: "RUN", name: runId },
      {
        kind: "query",
        sql: "UPDATE run_meta SET status = 'flushing', terminal_status = 'cancelled' WHERE id = 1",
        params: [],
        write: true,
      },
    );
    expect(markFlushing.ok).toBe(true);

    const rejectedFlushing = await runStub.enqueueEvent(
      { kind: "start", eventId: "evt-during-flush" },
      { generation: 1, memberRequested: true },
    );
    expect(rejectedFlushing.status).toBe("flushing");

    const eventsWhileFlushing = await operator.execute(
      { binding: "RUN", name: runId },
      {
        kind: "query",
        sql: "SELECT cursor_json FROM cursor_state WHERE step_key = 'events'",
        params: [],
        write: false,
      },
    );
    expect(eventsWhileFlushing).toMatchObject({ ok: true, rows: [] });

    // Also verify finishing rejects enqueueEvent.
    const markFinishing = await operator.execute(
      { binding: "RUN", name: runId },
      {
        kind: "query",
        sql: "UPDATE run_meta SET status = 'finishing', terminal_status = 'cancelled' WHERE id = 1",
        params: [],
        write: true,
      },
    );
    expect(markFinishing.ok).toBe(true);

    const rejectedFinishing = await runStub.enqueueEvent(
      { kind: "start", eventId: "evt-during-finish" },
      { generation: 1 },
    );
    expect(rejectedFinishing.status).toBe("finishing");
  });

  it("adopts a newer generation in place via adoptGeneration without tearing down the DO", async () => {
    const runId = crypto.randomUUID();
    const runStub = env.RUN.getByName(runId);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;

    await runStub.start({
      runId,
      purpose: "sweep",
      generation: 1,
      trigger: "scheduled",
      memberRequested: false,
      commitSeqBase: 2,
      neonRowConfirmed: true,
      runAfterMs: Date.now() + 300_000,
      input: { kind: "sweep", families: [] },
    });

    const adoptionResult = await runInDurableObject(
      runStub,
      async (instance) => {
        const shell = instance as unknown as {
          getImpl: () => Promise<{
            readMetaRow: () => unknown;
            createHost: (
              row: unknown,
              options?: {
                onAdoptGeneration?: (nextGeneration: number) => void;
              },
            ) => RunActorHost;
          }>;
        };
        const internal = await shell.getImpl();
        const row = internal.readMetaRow();
        const observed: number[] = [];
        const host = internal.createHost(row, {
          onAdoptGeneration: (next) => {
            observed.push(next);
          },
        });
        host.adoptGeneration(3);
        // Lower/equal generations are ignored.
        host.adoptGeneration(2);
        host.adoptGeneration(3);
        return {
          generationAfter: host.meta.generation,
          commitSeqLanded: host.meta.commitSeqLanded,
          observed,
        };
      },
    );

    expect(adoptionResult).toEqual({
      generationAfter: 3,
      commitSeqLanded: 2,
      observed: [3],
    });

    const publicState = await runStub.state();
    expect(publicState).toMatchObject({
      runId,
      generation: 3,
      status: "running",
      commitSeqLanded: 2,
      commitSeqNext: 3,
    });

    const persisted = await operator.execute(
      { binding: "RUN", name: runId },
      {
        kind: "query",
        sql: "SELECT generation, status FROM run_meta WHERE id = 1",
        params: [],
        write: false,
      },
    );
    expect(persisted).toMatchObject({
      ok: true,
      rows: [[3, "running"]],
    });
  });

  it("wakes quiet-hours runs on drain without sticking memberRequested=true and skips explicit pauses", async () => {
    const runId = crypto.randomUUID();
    const runStub = env.RUN.getByName(runId);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;

    await runStub.start({
      runId,
      purpose: "shop_sync",
      generation: 1,
      trigger: "scheduled",
      memberRequested: false,
      neonRowConfirmed: true,
      runAfterMs: Date.now() + 300_000,
      input: { kind: "shop_sync", mode: "incremental" },
    });

    // Explicit pause is untouched by wake("drain").
    await runStub.pause("member_paused");
    const stillPaused = await runStub.wake("drain");
    expect(stillPaused).toMatchObject({
      status: "parked",
      memberRequested: false,
    });

    // Quiet-hours wait is woken by wake("drain") with a one-shot drain token, not sticky memberRequested.
    const markQuiet = await operator.execute(
      { binding: "RUN", name: runId },
      {
        kind: "query",
        sql: "UPDATE run_meta SET status = 'parked', wait_cause = 'quiet_hours', retry_at_ms = ? WHERE id = 1",
        params: [Date.now() + 300_000],
        write: true,
      },
    );
    expect(markQuiet.ok).toBe(true);

    const drained = await runStub.wake("drain");
    expect(drained).toMatchObject({
      status: "running",
      waitCause: null,
      memberRequested: false,
    });

    const drainCursor = await operator.execute(
      { binding: "RUN", name: runId },
      {
        kind: "query",
        sql: "SELECT cursor_json FROM cursor_state WHERE step_key = '_drain_admitted'",
        params: [],
        write: false,
      },
    );
    expect(drainCursor.ok).toBe(true);
    if (!drainCursor.ok) throw new Error(drainCursor.error);
    expect(
      typeof JSON.parse(String(drainCursor.rows[0]?.[0])).admittedAtMs,
    ).toBe("number");
  });
});
