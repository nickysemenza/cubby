import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { DurableSqlEntrypointRpc } from "~/server/durable-sql-rpc";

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
      host: "run",
      now: past,
    });
    expect(parked.ok).toBe(false);

    // Fire the ProviderGate alarm; it should call env.RUN.wake("provider_gate").
    await runDurableObjectAlarm(gate);

    const woken = await runStub.state();
    expect(woken.status).toBe("running");
    expect(woken.waitCause).toBeNull();
    expect((await gate.gateState()).waitingRunCount).toBe(0);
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
});
