import { backgroundTaskMessageSchema } from "@cubby/schemas/queue-messages";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import type { DatabaseFreshnessRpc } from "./rpc";

describe("database notification Durable Object", () => {
  it("retains one concurrent schedule edit and opens a newly active window on the next minute", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const owner: DatabaseFreshnessRpc = stub;
    const initial = await owner.readWorkSchedule();
    expect(initial.windows.map((w) => [w.startHour, w.startMinute])).toEqual([
      [7, 0],
      [19, 0],
    ]);
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2030-01-15T20:11:15Z"),
    });
    try {
      const missed = new Date("2030-01-16T15:09:00Z").getTime();
      vi.setSystemTime(missed);
      expect((await owner.scheduledOpening(missed))?.window.occurrence).toBe(
        "2030-01-16T07",
      );
      vi.setSystemTime(new Date("2030-01-15T20:11:15Z"));
      const windows = [
        {
          ...initial.windows[0]!,
          startHour: 12,
          startMinute: 6,
          durationMinutes: 30,
        },
      ];
      const edit = { expectedVersion: initial.version, windows };
      const saves = await Promise.all([
        owner.editWorkSchedule(edit),
        owner.editWorkSchedule(edit),
      ]);
      expect(saves.map((s) => s.kind).sort()).toEqual(["conflict", "saved"]);
      await evictDurableObject(stub);
      expect(await owner.readWorkSchedule()).toEqual({ version: 2, windows });
      const tick = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
      const opened = await owner.scheduledOpening(tick);
      expect(opened?.schedule.version).toBe(2);
      expect((await owner.scheduledOpening(tick))?.window.occurrence).toBe(
        opened?.window.occurrence,
      );
      // A missed tick or a failed partial opening has no receipt.
      expect(
        (await owner.scheduledOpening(tick + 60_000))?.window.occurrence,
      ).toBe(opened!.window.occurrence);
      await owner.acknowledgeOpening(opened!.window.occurrence, 2);
      await evictDurableObject(stub);
      expect(await owner.scheduledOpening(tick + 120_000)).toBeNull();
      await owner.editWorkSchedule({
        expectedVersion: 2,
        windows: windows.map((w) => ({ ...w, durationMinutes: 2 })),
      });
      expect(await owner.scheduledOpening(tick)).toBeNull();
      await owner.editWorkSchedule({ expectedVersion: 3, windows });
      // A delayed receipt from the old opening cannot suppress this drain.
      await owner.acknowledgeOpening(opened!.window.occurrence, 2);
      expect((await owner.scheduledOpening(tick))?.schedule.version).toBe(4);
      await owner.acknowledgeOpening(opened!.window.occurrence, 4);
      expect(await owner.scheduledOpening(tick)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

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

  it("recovers an unacknowledged deadline after eviction and keeps reordered acknowledgements isolated", async () => {
    const stub = env.DB_FRESHNESS.getByName(crypto.randomUUID());
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const third = crypto.randomUUID();
    const at = new Date(Date.now() + 3_600_000).toISOString();
    await Promise.all([
      stub.armWakeRecovery({ token: first, at: null }),
      stub.armWakeRecovery({ token: second, at, ring: true }),
      stub.armWakeRecovery({ token: third, at }),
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
          await instance.armWakeRecovery({ token, at: null });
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
              { token, at, nextAttemptAt, attempts: 1 },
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
