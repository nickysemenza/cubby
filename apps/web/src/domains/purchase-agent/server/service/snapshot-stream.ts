/**
 * Backpressure-aware, throttled SSE snapshot stream for a Run coordinator.
 *
 * The watch listener only marks the stream dirty and wakes a waiting `pull()`,
 * so a burst of commits (or a slow/non-reading client) never rebuilds snapshots
 * or queues unbounded frames in the Durable Object.
 */

const SNAPSHOT_MIN_INTERVAL_MS = 2_000;
const MODEL_TURN_POLL_MS = 250;
const MAX_MODEL_TURN_DEFER_MS = 10_000;

export function createSnapshotStream(options: {
  watch: {
    start(listener: () => void | Promise<void>): void;
    stop(): unknown;
  };
  frame: () => Promise<Uint8Array>;
  signal: AbortSignal;
  onError?: (error: unknown) => void;
  minIntervalMs?: number;
  pollIntervalMs?: number;
  maxDeferMs?: number;
  activeModelTurns?: () => number;
  now?: () => number;
}): ReadableStream<Uint8Array> {
  const minIntervalMs = options.minIntervalMs ?? SNAPSHOT_MIN_INTERVAL_MS;
  const pollIntervalMs = options.pollIntervalMs ?? MODEL_TURN_POLL_MS;
  const maxDeferMs = options.maxDeferMs ?? MAX_MODEL_TURN_DEFER_MS;
  const activeModelTurns = options.activeModelTurns ?? (() => 0);
  const now = options.now ?? Date.now;

  let closed = false;
  const isClosed = () => closed;
  let dirty = true;
  let lastSentAt: number | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let wakeWaiter: (() => void) | undefined;
  let sleepTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeSleep: (() => void) | undefined;

  const clearSleep = () => {
    if (sleepTimer !== undefined) {
      clearTimeout(sleepTimer);
      sleepTimer = undefined;
    }
    const resolve = wakeSleep;
    wakeSleep = undefined;
    resolve?.();
  };

  const wake = () => {
    const resolve = wakeWaiter;
    wakeWaiter = undefined;
    resolve?.();
  };

  const waitForDirty = () => {
    if (dirty || closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      wakeWaiter = resolve;
    });
  };

  const waitMs = (ms: number) => {
    if (ms <= 0 || closed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      wakeSleep = resolve;
      sleepTimer = setTimeout(() => {
        sleepTimer = undefined;
        wakeSleep = undefined;
        resolve();
      }, ms);
    });
  };

  const markDirty = () => {
    if (closed) return;
    dirty = true;
    wake();
  };

  const close = (closeController: boolean) => {
    if (closed) return;
    closed = true;
    options.signal.removeEventListener("abort", onAbort);
    clearSleep();
    wake();
    void options.watch.stop();
    if (closeController) {
      try {
        streamController?.close();
      } catch {
        // SILENT: controller may already be closed or cancelled.
      }
    }
  };

  const onAbort = () => {
    close(true);
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (options.signal.aborted) {
        close(true);
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
      options.watch.start(markDirty);
    },
    async pull(controller) {
      streamController = controller;
      while (!isClosed()) {
        await waitForDirty();
        if (isClosed()) return;

        // Always send the first frame immediately on connect. For subsequent
        // frames, enforce the minimum interval and briefly defer while a model
        // turn is active in this isolate (capped at maxDeferMs so viewers on a
        // busy isolate never starve).
        if (lastSentAt !== undefined) {
          const remaining = minIntervalMs - (now() - lastSentAt);
          if (remaining > 0) {
            await waitMs(remaining);
            if (isClosed()) return;
          }
          const deferDeadline = now() + maxDeferMs;
          while (
            !isClosed() &&
            activeModelTurns() > 0 &&
            now() < deferDeadline
          ) {
            await waitMs(Math.min(pollIntervalMs, deferDeadline - now()));
          }
          if (isClosed()) return;
        }

        // Clear before building so commits landing during frame() mark the
        // stream dirty again for the next pull.
        dirty = false;
        let next: Uint8Array;
        try {
          next = await options.frame();
        } catch (error) {
          if (isClosed()) return;
          options.onError?.(error);
          close(true);
          return;
        }
        if (isClosed()) return;
        lastSentAt = now();
        controller.enqueue(next);
        return;
      }
    },
    cancel() {
      close(false);
    },
  });
}
