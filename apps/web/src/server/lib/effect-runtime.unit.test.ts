import { AsyncLocalStorage } from "node:async_hooks";

import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  call,
  leased,
  runEffect,
  Thrown,
  traced,
  Wave,
} from "./effect-runtime";

afterEach(() => vi.useRealTimers());

// Failure modes: a caller's `instanceof` check fails on a rewrapped error; a
// program loses its caller's async context.
describe("program boundary", () => {
  it("rejects with the thrown value and keeps the caller's context", async () => {
    const failure = new Error("synthetic failure");
    const home = new AsyncLocalStorage<string>();
    await expect(
      home.run("caller", () =>
        traced("synthetic.span", {}, async () => {
          await Promise.resolve();
          expect(home.getStore()).toBe("caller");
          throw failure;
        }),
      ),
    ).rejects.toBe(failure);
    await expect(runEffect(Effect.fail(new Thrown(failure)))).rejects.toBe(
      failure,
    );
  });
});

// Failure modes: a renewal starts while the previous one is pending; a tick
// that lands during a renewal waits for a later tick, past the lease's expiry;
// a failed renewal ends the heartbeat; leaving interrupts a billed request; a
// renewal runs after its owner released the claim.
describe("leased", () => {
  it("renews on every tick without overlap and stops on leaving", async () => {
    vi.useFakeTimers({ now: 0 });
    const renewals: number[] = [];
    let release = () => {};
    // Every renewal fails once it is released.
    const renew = call(async () => {
      renewals.push(Date.now());
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      throw new Error("synthetic renewal failure");
    });
    const settleAfter = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      release();
      await vi.advanceTimersByTimeAsync(0);
    };
    const work = Promise.withResolvers<string>();
    const done = runEffect(
      leased(
        1_000,
        renew,
        call(() => work.promise),
      ),
    );
    // The ticks at 2000 and 3000 land during the first renewal: nothing
    // overlaps, and one renewal follows as soon as it settles.
    await settleAfter(3_500);
    expect(renewals).toEqual([1_000, 3_500]);
    // A renewal that a tick lands during, or that ends on one, is followed
    // at once, and the ticks keep the start's grid.
    await settleAfter(1_000);
    await settleAfter(500);
    expect(renewals).toEqual([1_000, 3_500, 4_500, 5_000]);
    // The work is never interrupted; leaving drops the pending ticks and
    // waits for the renewal in flight.
    let left = false;
    work.resolve("billed answer");
    void done.then(() => {
      left = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(left).toBe(false);
    release();
    await expect(done).resolves.toBe("billed answer");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(renewals).toHaveLength(4);
    // Failed work stops the heartbeat before its program goes on.
    const cleanup = Promise.withResolvers<void>();
    const failed = runEffect(
      leased(1_000, renew, Effect.fail(new Thrown("failed work"))).pipe(
        Effect.catch(() => call(() => cleanup.promise)),
      ),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(renewals).toHaveLength(4);
    cleanup.resolve();
    await failed;
  });
});

// Failure modes: a wave dispatches before every participant reported (one
// paid call becomes many); the call leaves the last reporter's context (its
// cost is booked elsewhere); one failed call strands or fails its siblings;
// a call that throws while it is built interrupts a sibling's billed call.
describe("Wave", () => {
  it("closes on the last report, inside that reporter's call", async () => {
    const context = new AsyncLocalStorage<string>();
    const failure = new Error("synthetic call failure");
    const calls: unknown[] = [];
    const wave = new Wave<{ n: number }, number>(
      "synthetic.wave",
      3,
      (chunk) =>
        call(async () => {
          calls.push([context.getStore(), ...chunk.map(({ n }) => n)]);
          await Promise.resolve();
          if (chunk[0]!.n === 1) throw failure;
          return chunk.map(({ n }) => n * 10);
        }),
      { group: ({ n }) => String(n % 2), concurrency: 1 },
    );
    const first = context.run("a", () => wave.ask(0, { n: 1 }));
    const second = context.run("b", () => wave.ask(1, { n: 2 }));
    const third = context.run("b", () => wave.ask(1, { n: 3 }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toEqual([]);
    expect(wave.isPreparing(2)).toBe(true);
    context.run("c", () => wave.pass(2));
    expect(calls).toEqual([["c", 1, 3]]);
    // The first call fails alone; the call queued behind it still runs.
    await expect(first).rejects.toBe(failure);
    await expect(third).rejects.toBe(failure);
    await expect(second).resolves.toBe(20);
    expect(calls).toEqual([
      ["c", 1, 3],
      ["c", 2],
    ]);
    await expect(wave.ask(0, { n: 5 })).resolves.toBe(50);
  });

  it("fails only the chunk whose call throws while it is built", async () => {
    const failure = new Error("synthetic synchronous failure");
    let interrupted = false;
    const wave = new Wave<{ n: number }, number>(
      "synthetic.wave",
      2,
      ([question]) => {
        if (question!.n === 1) throw failure;
        return Effect.promise(
          (signal) =>
            new Promise<number[]>((resolve) => {
              signal.addEventListener("abort", () => {
                interrupted = true;
              });
              setTimeout(() => resolve([question!.n * 10]), 10);
            }),
        );
      },
      { fits: () => false },
    );
    const sibling = wave.ask(0, { n: 2 });
    const thrower = wave.ask(1, { n: 1 });
    await expect(thrower).rejects.toBe(failure);
    await expect(sibling).resolves.toBe(20);
    expect(interrupted).toBe(false);
  });

  it("fails every question of a wave that cannot be chunked", async () => {
    const failure = new Error("synthetic chunking failure");
    const wave = new Wave<{ n: number }, number>(
      "synthetic.wave",
      2,
      () => call(() => []),
      {
        fits: () => {
          throw failure;
        },
      },
    );
    const early = wave.ask(0, { n: 1 });
    const late = wave.ask(1, { n: 2 });
    await expect(early).rejects.toBe(failure);
    await expect(late).rejects.toBe(failure);
  });
});
