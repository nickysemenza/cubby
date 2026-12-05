import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { householdDateTime, householdLocalDate } from "~/lib/household-date";
import type { DurableSqlEntrypointRpc } from "~/server/durable-sql-rpc";

describe("ProviderGateDurableObject in workerd", () => {
  it("tracks 429 exponential backoff, priority waiter wakeup, quiet hours, and operatorSql auto-rearm", async () => {
    const key = `gmail:test-${crypto.randomUUID()}`;
    const gate = env.PROVIDER_GATE.getByName(key);
    const operator: DurableSqlEntrypointRpc =
      createExecutionContext().exports.DurableObjectSql;

    const configured = await gate.configure({
      gateKey: key,
      provider: "gmail",
      label: "Gmail · Test",
      connected: true,
    });
    expect(configured).toMatchObject({
      gateKey: key,
      provider: "gmail",
      label: "Gmail · Test",
      connected: true,
      status: "open",
      blockedUntil: null,
      streak: 0,
    });

    // Daytime (12:00 PT = 20:00 UTC on 2026-01-15)
    const daytime = Date.parse("2026-01-15T20:00:00.000Z");
    const first = await gate.reportOutcome({
      outcome: "rate_limited",
      detail: "Gmail 429 quota exceeded",
      now: daytime,
    });
    expect(first.blockedUntil).toBe(new Date(daytime + 60_000).toISOString());
    expect(first.state).toMatchObject({
      status: "rate_limited",
      streak: 1,
      upstream429Count: 1,
      lastErrorDetail: "Gmail 429 quota exceeded",
    });

    // Second consecutive 429 doubles backoff to 120s.
    const second = await gate.reportOutcome({
      outcome: "rate_limited",
      now: daytime,
    });
    expect(second.blockedUntil).toBe(new Date(daytime + 120_000).toISOString());
    expect(second.state.streak).toBe(2);
    expect(second.state.upstream429Count).toBe(2);

    // Acquire while blocked parks the caller as a waiter and counts local deferral.
    const parkedLow = await gate.acquireOrPark({
      runId: "run-backfill",
      priority: 10,
      now: daytime,
    });
    expect(parkedLow).toMatchObject({
      ok: false,
      cause: "rate_limited",
      retryAt: new Date(daytime + 120_000).toISOString(),
    });
    const parkedHigh = await gate.acquireOrPark({
      runId: "run-member",
      priority: 100,
      now: daytime,
    });
    expect(parkedHigh.ok).toBe(false);

    const stateWhileBlocked = await gate.gateState(daytime);
    expect(stateWhileBlocked.localDeferralCount).toBe(2);
    expect(stateWhileBlocked.waitingRunCount).toBe(2);

    // Name-based operatorSql read works without knowing hex object ID.
    const readRes = await operator.execute(
      { binding: "PROVIDER_GATE", name: key },
      {
        kind: "query",
        sql: "SELECT run_id, priority FROM gate_waiters ORDER BY priority DESC",
        params: [],
        write: false,
      },
    );
    expect(readRes).toMatchObject({
      ok: true,
      rows: [
        ["run-member", 100],
        ["run-backfill", 10],
      ],
    });

    // Quiet hours (01:00 PT) stretches display blockedUntil to 07:00 PT,
    // while enforcedRetryAt keeps the raw short upstream retry window.
    await runInDurableObject(gate, async (instance, state) => {
      const clock = Symbol.for("cubby.test.admission-clock-offset");
      const holder = globalThis as { [clock]?: number };
      const quietWall = householdDateTime(
        householdLocalDate(),
        1 * 60,
      ).getTime();
      holder[clock] = quietWall - Date.now();
      try {
        const enforced = await instance.enforcedRetryAt(daytime);
        expect(enforced).toBe(new Date(daytime + 120_000).toISOString());
        await instance.alarm();
        const quietAlarm = await state.storage.getAlarm();
        expect(quietAlarm).not.toBeNull();
      } finally {
        delete holder[clock];
      }
    });

    // Operator write resets blocked_until_ms to past and auto-rearms alarm via onOperatorWrite.
    const writeRes = await operator.execute(
      { binding: "PROVIDER_GATE", name: key },
      {
        kind: "query",
        sql: "UPDATE gate_state SET blocked_until_ms = ?, status = 'open' WHERE id = 1",
        params: [Date.now() - 10_000],
        write: true,
      },
    );
    expect(writeRes).toMatchObject({ ok: true });
    if (!writeRes.ok) throw new Error(writeRes.error);
    expect(writeRes.rowsWritten).toBeGreaterThanOrEqual(1);
    const rearmedAlarm = await runInDurableObject(gate, (_i, state) =>
      state.storage.getAlarm(),
    );
    expect(rearmedAlarm).not.toBeNull();

    // Clear gate opens cleanly.
    const cleared = await gate.clearGate(daytime);
    expect(cleared).toMatchObject({
      status: "open",
      blockedUntil: null,
      streak: 0,
      lastErrorDetail: null,
    });
  });
});
