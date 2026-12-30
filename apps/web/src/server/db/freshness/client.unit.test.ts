import { fromPartial } from "@total-typescript/shoehorn";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { setCfEnv } from "~/server/cf-env";

import {
  notifyCaptureCommands,
  notifyDatabaseChanges,
  warmCaptureCommands,
} from "./client";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  setCfEnv(undefined);
});
describe("change notification failure policy", () => {
  it("keeps a failed warmup local to the command owner and never rings", async () => {
    const notifyCaptureCommands = vi.fn();
    const warm = vi
      .fn()
      .mockRejectedValue(new Error("Synthetic cold start failure"));
    const getByName = vi.fn(() => ({
      warmCaptureCommands: warm,
      notifyCaptureCommands,
    }));
    setCfEnv(fromPartial<Env>({ DB_FRESHNESS: { getByName } }));
    await expect(warmCaptureCommands("owner")).resolves.toBeUndefined();
    expect(getByName).toHaveBeenCalledWith("capture:owner", {
      locationHint: "wnam",
    });
    expect(warm).toHaveBeenCalledTimes(1);
    expect(notifyCaptureCommands).not.toHaveBeenCalled();
  });
  it("never rejects an already committed write when its notification fails", async () => {
    setCfEnv(
      fromPartial<Env>({
        DB_FRESHNESS: {
          getByName: () => ({
            publishChanges: async () => {
              throw new Error("Synthetic notification failure");
            },
          }),
        },
      }),
    );
    await expect(
      notifyDatabaseChanges({ task: null }),
    ).resolves.toBeUndefined();
  });
  it("bounds an unresponsive notification without a per-read RPC", async () => {
    vi.useFakeTimers();
    const publishChanges = vi.fn(() => new Promise<void>(() => {}));
    setCfEnv(
      fromPartial<Env>({
        DB_FRESHNESS: {
          getByName: () => ({ publishChanges }),
        },
      }),
    );
    let settled = false;
    const pending = notifyDatabaseChanges({ task: null }).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(publishChanges).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeUndefined();
    expect(settled).toBe(true);
  });
});

describe("Capture command pickup", () => {
  it("separates queue-to-dispatch time from notification time without logging the member", async () => {
    vi.useFakeTimers();
    const sink = vi.spyOn(console, "info").mockImplementation(() => {});
    const commandId = crypto.randomUUID();
    setCfEnv(
      fromPartial<Env>({
        DB_FRESHNESS: {
          getByName: () => ({
            notifyCaptureCommands: async () => {
              await new Promise((resolve) => setTimeout(resolve, 27));
              return 0;
            },
          }),
        },
      }),
    );
    const pending = notifyCaptureCommands(
      "private-member",
      commandId,
      Date.now() - 13,
    );
    await vi.advanceTimersByTimeAsync(27);
    await pending;
    expect(sink).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId,
        dispatchMs: 13,
        notificationMs: 27,
        socketsSent: 0,
      }),
    );
    expect(JSON.stringify(sink.mock.calls)).not.toContain("private-member");
  });

  it("keeps a committed command available after notification timeout", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    setCfEnv(
      fromPartial<Env>({
        DB_FRESHNESS: {
          getByName: () => ({
            notifyCaptureCommands: () => new Promise<number>(() => {}),
          }),
        },
      }),
    );
    const commandId = crypto.randomUUID();
    const pending = notifyCaptureCommands(
      "private-member",
      commandId,
      Date.now(),
    );
    await vi.advanceTimersByTimeAsync(5000);
    await expect(pending).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ commandId, notificationMs: 5000 }),
    );
  });
});
