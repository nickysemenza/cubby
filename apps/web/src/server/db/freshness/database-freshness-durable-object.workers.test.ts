import { BACKGROUND_TASK_MESSAGE_VERSION } from "@cubby/schemas/queue-messages";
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
        expect(sendBatch).toHaveBeenCalledExactlyOnceWith(
          expect.arrayContaining([
            {
              body: {
                version: BACKGROUND_TASK_MESSAGE_VERSION,
                queueType: "background",
                recovery: second,
                ring: true,
              },
            },
            {
              body: {
                version: BACKGROUND_TASK_MESSAGE_VERSION,
                queueType: "background",
                recovery: third,
                at,
              },
            },
          ]),
        );
        expect(sendBatch.mock.calls[0]?.[0]).toHaveLength(2);
        // A Queue-accepted permit can still exhaust delivery. Its recovery remains armed.
        expect(await state.storage.getAlarm()).toBe(Date.now() + 60_000);
        await instance.ackWakeRecovery([second, third, first]);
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
    for (const token of tokens) await stub.armWakeRecovery({ token, at });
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
        await instance.alarm();
        expect(sendBatch.mock.calls[0]?.[0]).toHaveLength(50);
        await instance.alarm();
        expect(sendBatch.mock.calls[1]?.[0]).toHaveLength(22);
        await instance.alarm();
        expect(sendBatch).toHaveBeenCalledTimes(2);
        expect(await state.storage.getAlarm()).toBe(now + 60_000);
        clock.mockReturnValue(now + 60_000);
        await instance.alarm();
        await instance.alarm();
        expect(sendBatch.mock.calls[2]?.[0]).toHaveLength(50);
        expect(sendBatch.mock.calls[3]?.[0]).toHaveLength(22);
        expect(await state.storage.getAlarm()).toBe(now + 180_000);
        await instance.ackWakeRecovery(tokens);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        clock.mockRestore();
      }
    });
  });
});
