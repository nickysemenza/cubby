import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createSnapshotStream } from "./snapshot-stream";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function createMockWatch() {
  let listener: (() => void | Promise<void>) | undefined;
  const stop = vi.fn();
  return {
    watch: {
      start: vi.fn((fn: () => void | Promise<void>) => {
        listener = fn;
      }),
      stop,
    },
    emit: () => {
      void listener?.();
    },
    stop,
  };
}

describe("createSnapshotStream", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds only 1 initial frame during a burst when consumer does not read, then coalesces on next pull", async () => {
    vi.useFakeTimers();
    const { watch, emit, stop } = createMockWatch();
    const abort = new AbortController();
    let version = 0;
    const frame = vi.fn(async () =>
      encoder.encode(`data: {"v":${version}}\n\n`),
    );

    const stream = createSnapshotStream({
      watch,
      frame,
      signal: abort.signal,
      activeModelTurns: () => 0,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(frame).toHaveBeenCalledTimes(1);

    for (let i = 1; i <= 20; i++) {
      version = i;
      emit();
    }
    await vi.advanceTimersByTimeAsync(0);
    // Still only 1 frame built because the stream queue is full (no reader pulled).
    expect(frame).toHaveBeenCalledTimes(1);

    const reader = stream.getReader();
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe('data: {"v":0}\n\n');

    // Reading the first frame schedules the next pull, gated by the 2,000 ms floor.
    const nextPromise = reader.read();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(frame).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const second = await nextPromise;
    expect(decoder.decode(second.value)).toBe('data: {"v":20}\n\n');
    expect(frame).toHaveBeenCalledTimes(2);

    await reader.cancel();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("sends the first frame immediately, defers later frames during active model turns, and caps deferral", async () => {
    vi.useFakeTimers();
    const { watch, emit, stop } = createMockWatch();
    const abort = new AbortController();
    let activeTurns = 1;
    let version = 1;
    const frame = vi.fn(async () =>
      encoder.encode(`data: {"v":${version}}\n\n`),
    );

    const stream = createSnapshotStream({
      watch,
      frame,
      signal: abort.signal,
      activeModelTurns: () => activeTurns,
    });
    const reader = stream.getReader();

    // First frame goes out immediately even when a model turn is active.
    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe('data: {"v":1}\n\n');
    expect(frame).toHaveBeenCalledTimes(1);

    // Subsequent frame pauses while activeModelTurns > 0, then emits once settled.
    version = 2;
    emit();
    const secondPromise = reader.read();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(frame).toHaveBeenCalledTimes(1);

    activeTurns = 0;
    await vi.advanceTimersByTimeAsync(250);
    const second = await secondPromise;
    expect(decoder.decode(second.value)).toBe('data: {"v":2}\n\n');
    expect(frame).toHaveBeenCalledTimes(2);

    // If activeModelTurns stays > 0 past the deferral cap, emit anyway so viewers never starve.
    activeTurns = 1;
    version = 3;
    emit();
    const thirdPromise = reader.read();
    await vi.advanceTimersByTimeAsync(11_999);
    expect(frame).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    const third = await thirdPromise;
    expect(decoder.decode(third.value)).toBe('data: {"v":3}\n\n');
    expect(frame).toHaveBeenCalledTimes(3);

    await reader.cancel();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("cleans up watch, abort listener, and pending timers on cancel and abort", async () => {
    vi.useFakeTimers();
    const first = createMockWatch();
    const firstAbort = new AbortController();
    const removeSpy = vi.spyOn(firstAbort.signal, "removeEventListener");

    const streamA = createSnapshotStream({
      watch: first.watch,
      frame: async () => encoder.encode('data: {"v":1}\n\n'),
      signal: firstAbort.signal,
      activeModelTurns: () => 0,
    });
    const readerA = streamA.getReader();
    await readerA.read();
    first.emit();
    // Advance briefly so the 2,000 ms throttle timer is active when cancelled.
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.getTimerCount()).toBe(1);
    const cancelPromise = readerA.cancel();
    await cancelPromise;
    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);

    const second = createMockWatch();
    const secondAbort = new AbortController();
    const streamB = createSnapshotStream({
      watch: second.watch,
      frame: async () => encoder.encode('data: {"v":2}\n\n'),
      signal: secondAbort.signal,
      activeModelTurns: () => 0,
    });
    const readerB = streamB.getReader();
    await readerB.read();
    const waiting = readerB.read();
    secondAbort.abort();
    const done = await waiting;
    expect(done.done).toBe(true);
    expect(second.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
