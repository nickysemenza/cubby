import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createDatabase } from "~/server/db/database-runtime";
import * as kernelApi from "~/server/kernel/api";
import { fingerprint } from "~/server/kernel/fingerprint";
import { productionKernel } from "~/server/kernel/kernel";
import { canonicalJson } from "~/server/kernel/keys";
import {
  KERNEL_BACKGROUND_MAX_ROUNDS,
  KERNEL_SLICE_MS,
} from "~/server/kernel/runner";

import { handleBackgroundQueueBatch } from "./consume";

const unavailable = createDatabase(() => {
  throw new Error("Synthetic database unavailable");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("permit consumption", () => {
  // Registry initialization is setup, independent of the transport retry.
  beforeAll(async () => {
    await productionKernel();
  });

  it("retries a permit whose selection cannot reach the database", async () => {
    const message = {
      body: { version: 3, queueType: "background" },
      ack: vi.fn(),
      retry: vi.fn(),
    };
    const captureException = vi.fn();
    await handleBackgroundQueueBatch(
      unavailable,
      { queue: "cubby-background", messages: [message] },
      {
        captureException,
      },
    );
    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(message.ack).not.toHaveBeenCalled();
    expect(captureException).toHaveBeenCalledOnce();
  });

  it("shares one slice budget between dispatched passes and scope draining without doubling the slice", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T20:00:00Z"),
    });
    const runPassSpy = vi
      .spyOn(kernelApi, "runDispatchedPass")
      .mockImplementation(async () => {
        // Simulate a pass consuming the entire shared slice budget.
        vi.advanceTimersByTime(KERNEL_SLICE_MS);
        return true;
      });
    const runKernelSpy = vi.spyOn(kernelApi, "runProductionKernel");
    const db = createDatabase(() => {
      throw new Error("Synthetic next-wake probe stopped after pass");
    });
    const message = {
      body: {
        version: 3,
        queueType: "background",
        dispatchPasses: [
          { name: "derived.snapshot", key: "default", token: "tok-1" },
        ],
      },
      ack: vi.fn(),
      retry: vi.fn(),
    };
    await handleBackgroundQueueBatch(
      db,
      { queue: "cubby-background", messages: [message] },
      { captureException: vi.fn() },
    );
    expect(runPassSpy).toHaveBeenCalledOnce();
    // Because the dispatched pass exhausted the shared slice deadline, scope
    // draining must not start a second full KERNEL_SLICE_MS run in this invocation.
    expect(runKernelSpy).not.toHaveBeenCalled();
  });

  it("passes only the remaining shared slice budget and round cap to scope draining after a pass", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T20:00:00Z"),
    });
    vi.spyOn(kernelApi, "runDispatchedPass").mockImplementation(async () => {
      vi.advanceTimersByTime(4_000);
      return true;
    });
    const runKernelSpy = vi
      .spyOn(kernelApi, "runProductionKernel")
      .mockResolvedValueOnce({ ran: 2, exhausted: true });
    const db = createDatabase(() => {
      throw new Error("Synthetic next-wake probe stopped after kernel");
    });
    const message = {
      body: {
        version: 3,
        queueType: "background",
        dispatchPasses: [
          { name: "derived.snapshot", key: "default", token: "tok-2" },
        ],
      },
      ack: vi.fn(),
      retry: vi.fn(),
    };
    await handleBackgroundQueueBatch(
      db,
      { queue: "cubby-background", messages: [message] },
      { captureException: vi.fn() },
    );
    expect(runKernelSpy).toHaveBeenCalledWith(db, {
      budgetMs: KERNEL_SLICE_MS - 4_000,
      maxRounds: KERNEL_BACKGROUND_MAX_ROUNDS,
    });
  });

  it("keeps single-pass canonicalJson and fingerprint identical across edge values", () => {
    const sample = {
      b: 1,
      a: undefined,
      d: [1, undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -0],
      c: new Date("2026-01-01T00:00:00.000Z"),
      big: 42n,
    };
    // canonicalJson omits undefined object entries; fingerprint normalizes them to null.
    expect(canonicalJson(sample)).toBe(
      '{"b":1,"big":"42","c":"2026-01-01T00:00:00.000Z","d":[1,null,null,null,null,0]}',
    );
    expect(fingerprint(sample)).toBe(
      fingerprint({
        a: null,
        b: 1,
        big: "42",
        c: new Date("2026-01-01T00:00:00.000Z"),
        d: [1, null, null, null, null, 0],
      }),
    );
    expect(fingerprint(new Map([["k", new Set([1, 2])]]))).toBe(
      fingerprint([["k", [1, 2]]]),
    );
    expect(fingerprint(new Uint8Array([3, 4]))).toBe(fingerprint([3, 4]));
  });
});
