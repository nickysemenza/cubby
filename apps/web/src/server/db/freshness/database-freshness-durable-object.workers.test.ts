import { backgroundTaskMessageSchema } from "@cubby/schemas/queue-messages";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

describe("database notification Durable Object", () => {
  it("rings household.changed over a hibernating socket without a household freshness gate", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const response = await stub.fetch(
      new Request("https://example.test/socket", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const socket = response.webSocket;
    if (!socket) throw new Error("Missing subscription socket");
    socket.accept();
    const received = new Promise<string>((resolve) =>
      socket.addEventListener(
        "message",
        (event: MessageEvent) => resolve(String(event.data)),
        { once: true },
      ),
    );
    await evictDurableObject(stub);
    await stub.publishChanges({ task: ["TSK-A3F2"] });
    expect(JSON.parse(await received)).toEqual({
      type: "ring",
      topic: "household.changed",
      changes: { task: ["TSK-A3F2"] },
    });
    socket.close();
  });

  it("keeps one pending kernel wake, arms its recovery with the win and clears only a delivered one", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const minutes = (count: number) =>
      new Date(Date.now() + count * 60_000).toISOString();
    const [sooner, later, latest] = [minutes(5), minutes(10), minutes(11)];
    const token = crypto.randomUUID();
    const refused = crypto.randomUUID();
    const arm = (token: string) => ({ token, admitted: true as const });
    expect(await stub.offerKernelWake({ at: later, arm: arm(token) })).toBe(
      later,
    );
    // A retry after a lost response wins again and keeps one recovery record.
    expect(await stub.offerKernelWake({ at: later, arm: arm(token) })).toBe(
      later,
    );
    expect(
      await stub.offerKernelWake({ at: later, arm: arm(refused) }),
    ).toBeNull();
    expect(await stub.offerKernelWake({ at: latest })).toBeNull();
    expect(await stub.hasPendingWakeRecovery(token)).toBe(true);
    expect(await stub.hasPendingWakeRecovery(refused)).toBe(false);
    await runInDurableObject(stub, async (_, state) => {
      expect(
        await state.storage.list({ prefix: "wake-recovery:due:" }),
      ).toHaveProperty("size", 1);
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
    expect(await stub.offerKernelWake({ at: sooner })).toBe(sooner);
    // A superseded permit's delivery leaves the pending wake; its own clears it.
    await stub.clearKernelWake([later]);
    expect(await stub.offerKernelWake({ at: sooner })).toBeNull();
    await stub.clearKernelWake([sooner]);
    expect(await stub.offerKernelWake({ at: later })).toBe(later);
    // A pending wake already due, its permit lost, no longer blocks.
    await runInDurableObject(stub, async (instance) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(later));
      try {
        expect(await instance.offerKernelWake({ at: latest })).toBe(latest);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("admits a verified doorbell session until expiry or revocation", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const now = Date.now();
    const [phone, browser, laptop] = ["a", "b", "c"].map((digit) =>
      digit.repeat(64),
    );
    const entry = (tokenHash: string, sessionId: string) => ({
      tokenHash,
      userId: "synthetic-member",
      sessionId,
      expiresAtMs: now + 60 * 60_000,
      cachedUntilMs: now + 24 * 60 * 60_000,
    });
    await stub.putCachedDoorbellSession(entry(phone!, "session-phone"));
    await stub.putCachedDoorbellSession({
      ...entry(browser!, "session-browser"),
      expiresAtMs: null,
    });
    expect(await stub.getCachedDoorbellSession(phone!)).toEqual({
      userId: "synthetic-member",
      sessionId: "session-phone",
      expiresAtMs: now + 60 * 60_000,
    });
    // Capped at the session's expiry, and at 12 hours without one.
    expect(
      await stub.getCachedDoorbellSession(phone!, now + 60 * 60_000),
    ).toBeNull();
    // The Durable Object's clock caps it, a moment after this test's.
    expect(
      await stub.getCachedDoorbellSession(
        browser!,
        now + 12 * 60 * 60_000 + 60_000,
      ),
    ).toBeNull();

    await stub.putCachedDoorbellSession(entry(phone!, "session-phone"));
    await stub.putCachedDoorbellSession(entry(laptop!, "session-laptop"));
    await stub.invalidateDoorbellSessions({ sessionId: "session-phone" });
    expect(await stub.getCachedDoorbellSession(phone!)).toBeNull();
    expect(await stub.getCachedDoorbellSession(laptop!)).not.toBeNull();
    // A verification that read the session before its deletion cannot re-admit it.
    await stub.putCachedDoorbellSession(entry(phone!, "session-phone"));
    expect(await stub.getCachedDoorbellSession(phone!)).toBeNull();
    await stub.invalidateDoorbellSessions({ userId: "synthetic-member" });
    expect(await stub.getCachedDoorbellSession(laptop!)).toBeNull();
  });

  it("recovers an unacknowledged deadline after eviction and keeps reordered acknowledgements isolated", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const third = crypto.randomUUID();
    const at = new Date(Date.now() + 3_600_000).toISOString();
    await Promise.all([
      stub.armWakeRecovery({ token: first, admitted: true, at: null }),
      stub.armWakeRecovery({ token: second, at, ring: true }),
      stub.armWakeRecovery({ token: third, admitted: true, at }),
    ]);
    // A lost arm response repeats the same token instead of appending a second wake.
    await stub.armWakeRecovery({ token: second, at, ring: true });
    await stub.ackWakeRecovery([first]);
    await evictDurableObject(stub);
    await stub.ackWakeRecovery([first, crypto.randomUUID()]);
    await runInDurableObject(stub, async (instance, state) => {
      const sendBatch = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: { BACKGROUND_QUEUE: { sendBatch } },
      });
      const originalAlarm = await state.storage.getAlarm();
      const clock = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.parse(at) + 60_001);
      try {
        const ingress = Array.from({ length: 64 }, () => crypto.randomUUID());
        for (const token of ingress) {
          await instance.armWakeRecovery({ token, admitted: true, at: null });
          expect(await state.storage.getAlarm()).toBe(originalAlarm);
        }
        await instance.ackWakeRecovery(ingress);
        expect(await state.storage.getAlarm()).toBe(originalAlarm);
        await instance.alarm();
        const [message] = sendBatch.mock.calls[0]?.[0] ?? [];
        const batch = backgroundTaskMessageSchema.parse(
          message?.body,
        ).recoveryBatch;
        if (!batch) throw new Error("Recovery did not publish a batch");
        expect(sendBatch.mock.calls[0]?.[0]).toHaveLength(1);
        expect(batch.wakes).toEqual(
          expect.arrayContaining([
            { token: second, ring: true },
            { token: third, at },
          ]),
        );
        expect(batch.wakes).toHaveLength(2);
        expect(await instance.hasPendingWakeRecovery(first)).toBe(false);
        // An original permit can acknowledge after publication but before admission.
        await instance.ackWakeRecovery([third]);
        expect(await instance.hasPendingWakeRecovery(second)).toBe(true);
        const claims = await Promise.all([
          instance.claimWakeRecoveryBatch(batch.id, [second, third]),
          instance.claimWakeRecoveryBatch(batch.id, [second, third]),
        ]);
        expect(claims.flat()).toEqual([second]);
        expect(await state.storage.getAlarm()).toBe(Date.now() + 60_000);
        await instance.ackWakeRecovery([second, third, first], batch.id);
        expect(await state.storage.getAlarm()).toBeNull();
        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(1);
      } finally {
        clock.mockRestore();
      }
    });
  });

  it("bounds recovery batches and backs off while the Queue fails", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const tokens = Array.from({ length: 72 }, () => crypto.randomUUID());
    await runInDurableObject(stub, async (instance, state) => {
      const sendBatch = vi
        .fn()
        .mockRejectedValueOnce(new Error("Synthetic Queue outage"))
        .mockResolvedValue(undefined);
      Object.defineProperty(instance, "env", {
        value: { BACKGROUND_QUEUE: { sendBatch } },
      });
      const now = Date.parse(at) + 60_001;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        // Retries can outlive the invocation that reserved them.
        const nextAttemptAt = now;
        for (const token of tokens) {
          await state.storage.put({
            [`wake-recovery:token:${token}`]: nextAttemptAt,
            [`wake-recovery:due:${String(nextAttemptAt).padStart(16, "0")}:${token}`]:
              { token, at, admitted: true, nextAttemptAt, attempts: 1 },
          });
        }
        const orphan = crypto.randomUUID();
        await state.storage.put(
          `wake-recovery:due:${String(now).padStart(16, "0")}:${orphan}`,
          { token: orphan, at, nextAttemptAt: now, attempts: 1 },
        );
        await instance.alarm();
        await instance.alarm();
        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(2);
        const batches = sendBatch.mock.calls.map(([messages]) => {
          expect(messages).toHaveLength(1);
          const batch = backgroundTaskMessageSchema.parse(
            messages[0]?.body,
          ).recoveryBatch;
          if (!batch) throw new Error("Recovery did not publish a batch");
          return batch;
        });
        expect(batches.flatMap(({ wakes }) => wakes)).toHaveLength(72);
        expect(
          Math.max(...batches.map(({ wakes }) => wakes.length)),
        ).toBeLessThanOrEqual(50);
        expect(
          batches.flatMap(({ wakes }) => wakes.map(({ token }) => token)),
        ).not.toContain(orphan);
        expect(await state.storage.getAlarm()).toBe(now + 120_000);
        clock.mockReturnValue(now + 120_000);
        await instance.alarm();
        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(4);
        const replay = backgroundTaskMessageSchema.parse(
          sendBatch.mock.calls[2]?.[0]?.[0]?.body,
        ).recoveryBatch;
        if (!replay)
          throw new Error("Recovery did not retry a failed publication");
        expect(replay.wakes).toHaveLength(50);
        const replayTokens = replay.wakes.map(({ token }) => token);
        const delayed = batches[0];
        if (!delayed) throw new Error("Missing first recovery batch");
        const delayedTokens = delayed.wakes.map(({ token }) => token);
        expect(
          await instance.claimWakeRecoveryBatch(delayed.id, delayedTokens),
        ).toHaveLength(delayedTokens.length);
        await instance.ackWakeRecovery(delayedTokens, delayed.id);
        expect(
          await instance.claimWakeRecoveryBatch(replay.id, replayTokens),
        ).toHaveLength(
          replayTokens.filter((token) => !delayedTokens.includes(token)).length,
        );
        await instance.ackWakeRecovery(tokens);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        clock.mockRestore();
      }
    });
  });
});

it("retains snapshots through eviction, dirty marking and out-of-order writers", async () => {
  const port = env.DB_FRESHNESS.getByName(crypto.randomUUID());
  expect(await port.readObservabilitySnapshot("sources")).toBeNull();
  const now = "2026-12-03T18:00:00.000Z";
  await port.writeObservabilitySnapshot("sources", 1, "{}", now);
  await port.writeObservabilitySnapshot("quality", 1, "{}", now);
  await evictDurableObject(port);
  await port.markObservabilitySnapshotDirty(["sources"]);
  expect(await port.readObservabilitySnapshot("sources")).toEqual({
    version: 1,
    computedAt: now,
    payload: "{}",
    dirty: 1,
  });
  expect((await port.readObservabilitySnapshot("quality"))?.dirty).toBe(0);
  await port.writeObservabilitySnapshot(
    "sources",
    1,
    "older",
    "2026-12-02T12:00:00.000Z",
  );
  expect((await port.readObservabilitySnapshot("sources"))?.payload).toBe("{}");
  await port.markObservabilitySnapshotDirty();
  expect((await port.readObservabilitySnapshot("quality"))?.dirty).toBe(1);
  await port.writeObservabilitySnapshot(
    "quality",
    1,
    "{}",
    new Date(Date.now() - 2000).toISOString(),
  );
  expect((await port.readObservabilitySnapshot("quality"))?.dirty).toBe(1);
});
