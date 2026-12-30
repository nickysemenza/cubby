import type { BatchResult } from "@cubby/schemas/batch";

export const abortError = () =>
  new DOMException("Request cancelled", "AbortError");

function assertPositiveLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError(
      `Concurrency limit must be a positive integer: ${limit}`,
    );
}

/** Admit tasks FIFO up to the current limit. A task aborted while queued
 * never starts. Call `recheck` to admit more work when a dynamic limit rises. */
export function createConcurrencyLimiter(limit: number | (() => number)) {
  if (typeof limit === "number") assertPositiveLimit(limit);
  let active = 0;
  const queued: Array<() => void> = [];
  const drain = () => {
    const slots = (typeof limit === "number" ? limit : limit()) - active;
    for (let index = 0; index < slots; index += 1) {
      const next = queued.shift();
      if (!next) break;
      next();
    }
  };
  return {
    recheck: drain,
    run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const abort = () => {
          const index = queued.indexOf(start);
          if (index !== -1) queued.splice(index, 1);
          reject(abortError());
        };
        const start = () => {
          signal.removeEventListener("abort", abort);
          if (signal.aborted) {
            abort();
            return;
          }
          active += 1;
          const execute = async () => {
            try {
              // `.then` keeps `work` off the caller's stack, as a sync throw
              // still becomes this run's rejection.
              resolve(await Promise.resolve().then(work));
            } catch (error) {
              // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- forwards `work`'s own rejection reason unchanged
              reject(error);
            } finally {
              active -= 1;
              drain();
            }
          };
          void execute();
        };
        if (signal.aborted) {
          abort();
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
        queued.push(start);
        drain();
      });
    },
  };
}

/**
 * Fail-fast: run `work` over `items`, at most `limit` at once, and return the
 * outputs in input order. After a failure no new item starts; the started ones
 * settle before the first failure is thrown, so no work outlives the caller
 * (or its database scope).
 */
export async function mapConcurrently<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  assertPositiveLimit(limit);
  const outputs: R[] = [];
  const failures: unknown[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length && !failures.length) {
        const index = next++;
        try {
          outputs[index] = await work(items[index]!, index);
        } catch (error) {
          failures.push(error);
        }
      }
    }),
  );
  if (failures.length) throw failures[0];
  return outputs;
}

/**
 * Settle-all: run every item whatever its siblings do, at most `limit` at
 * once. Results are positional (`@cubby/schemas/batch`): an item's error
 * becomes its own `{ ok: false }` result with the raw message. `onSettled`
 * observes each result in finish order.
 */
export function settleConcurrently<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
  onSettled?: (index: number, result: BatchResult<R>) => void,
): Promise<BatchResult<R>[]> {
  return mapConcurrently(items, limit, async (item, index) => {
    let result: BatchResult<R>;
    try {
      result = { ok: true, value: await work(item, index) };
    } catch (error) {
      result = {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    onSettled?.(index, result);
    return result;
  });
}
