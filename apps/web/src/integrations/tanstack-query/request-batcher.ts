import type { BatchOut, BatchResult } from "@cubby/schemas/batch";

import {
  abortError,
  createConcurrencyLimiter,
} from "~/lib/concurrency-limiter";
import type { UnparsedError } from "~/lib/error-utils";

/**
 * Send one batch. Either return every result at once, or stream them through
 * `deliver(index, result)` as they arrive (and return nothing); items neither
 * returned nor delivered reject once the promise settles.
 */
type SendBatch<TInput, TOutput> = (
  items: TInput[],
  signal: AbortSignal,
  deliver: (index: number, result: BatchResult<TOutput>) => void,
) => Promise<BatchOut<TOutput> | void>;

type Pending<TInput, TOutput> = {
  input: TInput;
  signal: AbortSignal;
  resolve: (value: TOutput) => void;
  reject: (reason: UnparsedError) => void;
};

/**
 * Coalesce many single-item calls into batched requests. Callers keep their
 * own per-item query (and cache entry); only transport is shared. Items
 * requested in the same task ride one request of at most `max` items, at most
 * `concurrency` requests run at once, and a request is aborted only once every
 * item in it has been cancelled.
 *
 * The send function returns positional `BatchOut` results (see
 * `@cubby/schemas/batch`); a failed result rejects only its own item.
 */
export function createRequestBatcher<TInput, TOutput>(
  send: SendBatch<TInput, TOutput>,
  {
    max = 25,
    concurrency = 4,
    sendOne,
    admit,
  }: {
    max?: number;
    concurrency?: number;
    /**
     * Send an item that flushed alone. It skips the limiter: batching buys a
     * lone item nothing, and queueing it behind slow full batches stalls it.
     */
    sendOne?: (input: TInput, signal: AbortSignal) => Promise<TOutput>;
    /** Final shared admission; cancelled siblings are trimmed after it opens. */
    admit?: (work: () => Promise<void>, signal: AbortSignal) => Promise<void>;
  } = {},
) {
  const limiter = createConcurrencyLimiter(concurrency);
  let queued: Pending<TInput, TOutput>[] = [];
  let scheduled = false;

  const dispatch = (batch: Pending<TInput, TOutput>[]) => {
    const [lone] = batch;
    if (sendOne && lone && batch.length === 1) {
      try {
        void sendOne(lone.input, lone.signal)
          .then(lone.resolve)
          .catch(lone.reject);
      } catch (error) {
        lone.reject(error);
      }
      return;
    }
    const controller = new AbortController();
    const onItemAbort = () => {
      if (batch.every((entry) => entry.signal.aborted)) controller.abort();
    };
    for (const entry of batch)
      entry.signal.addEventListener("abort", onItemAbort, { once: true });
    const settle = (
      entry: Pending<TInput, TOutput>,
      result: BatchResult<TOutput>,
    ) => {
      if (result.ok) entry.resolve(result.value);
      else entry.reject(new Error(result.message));
    };
    const sendLive = async () => {
      const live = batch.filter((entry) => !entry.signal.aborted);
      if (!live.length) throw abortError();
      const deliver = (index: number, result: BatchResult<TOutput>) => {
        const entry = live[index];
        if (entry) settle(entry, result);
      };
      const out = await send(
        live.map((entry) => entry.input),
        controller.signal,
        deliver,
      );
      out?.results.forEach((result, index) => deliver(index, result));
    };
    limiter
      .run(
        () => (admit ? admit(sendLive, controller.signal) : sendLive()),
        controller.signal,
      )
      .finally(() => {
        for (const entry of batch)
          entry.signal.removeEventListener("abort", onItemAbort);
      })
      .then(() => {
        // Settlement is idempotent: this only reaches items never answered.
        for (const entry of batch)
          entry.reject(new Error("Batch omitted this item"));
      })
      .catch((error: UnparsedError) =>
        batch.forEach((entry) => entry.reject(error)),
      );
  };

  const flush = () => {
    scheduled = false;
    const live = queued.filter((entry) => !entry.signal.aborted);
    queued = [];
    for (let start = 0; start < live.length; start += max)
      dispatch(live.slice(start, start + max));
  };

  return {
    load(input: TInput, signal: AbortSignal): Promise<TOutput> {
      return new Promise<TOutput>((resolve, reject) => {
        if (signal.aborted) {
          reject(abortError());
          return;
        }
        const onAbort = () => settleReject(abortError());
        const settleReject = (reason: UnparsedError) => {
          signal.removeEventListener("abort", onAbort);
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- preserve transport rejection details for the operation error boundary.
          reject(reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        queued.push({
          input,
          signal,
          resolve: (value) => {
            signal.removeEventListener("abort", onAbort);
            resolve(value);
          },
          reject: settleReject,
        });
        if (!scheduled) {
          scheduled = true;
          // Flush on the microtask queue so synchronous loader prefetches and
          // React's passive effect flush coalesce into one batch without paying
          // a macrotask timer clamp (~4-16 ms in browsers).
          queueMicrotask(flush);
        }
      });
    },
  };
}
