import type { BulkProgressEvent } from "~/lib/bulk-progress";
import { abortError } from "~/lib/concurrency-limiter";
import type { UnparsedError } from "~/lib/error-utils";

type BulkStreamSummary<Item, Result> = {
  readonly succeeded: readonly { index: number; item: Item; result: Result }[];
  readonly failed: readonly {
    index: number;
    item: Item;
    error: UnparsedError;
  }[];
};

type BulkStreamOptions<Item, Result, Event, Output> = {
  readonly items: readonly Item[];
  readonly signal?: AbortSignal;
  /** Starts one bounded window at a time; progress retains input order. */
  readonly concurrency?: number;
  /** Item streams report each settled item by default; `"window"` emits only
   * the final tick of each completed window. */
  readonly progressCadence?: "item" | "window";
  /** Emit an initial `{ done: 0, total }` tick before running items (default true). */
  readonly initialProgress?: boolean;
  readonly onItemError: "stop" | "continue";
  readonly runItem: (item: Item, index: number) => Promise<Result>;
  readonly progress?: (result: Result) => Event | void;
  readonly errorProgress?: (error: UnparsedError, item: Item) => Event | void;
  readonly finalize: (
    summary: BulkStreamSummary<Item, Result>,
  ) => Promise<Output> | Output;
};

/**
 * Pull-based streaming over bounded item windows. Every started item in the
 * active window settles before failure, cancellation, or early close; later
 * windows are never prefetched. Once any item succeeds, `finalize` runs on
 * normal completion, failure, cancellation, or early consumer `return()`.
 */
export async function* streamBulk<Item, Result, Event = never, Output = void>(
  options: BulkStreamOptions<Item, Result, Event, Output>,
): AsyncGenerator<BulkProgressEvent<Event, Output>, void> {
  const concurrency = options.concurrency ?? 1;
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(
      `Bulk stream concurrency must be a positive integer: ${concurrency}`,
    );
  }
  const { items, signal } = options;
  const succeeded: { index: number; item: Item; result: Result }[] = [];
  const failed: { index: number; item: Item; error: UnparsedError }[] = [];
  let finalized = false;

  const checkAborted = () => {
    if (signal?.aborted) throw abortError();
  };
  const runFinalize = async () => {
    finalized = true;
    return await options.finalize({ succeeded, failed });
  };

  try {
    checkAborted();
    if (options.initialProgress !== false) {
      yield { type: "progress", done: 0, total: items.length };
    }
    for (let start = 0; start < items.length; start += concurrency) {
      checkAborted();
      const windowItems = items.slice(start, start + concurrency);
      const outcomes = await Promise.all(
        windowItems.map(async (item, offset) => {
          const index = start + offset;
          try {
            const result = await options.runItem(item, index);
            return { status: "fulfilled" as const, index, item, result };
          } catch (error) {
            return { status: "rejected" as const, index, item, error };
          }
        }),
      );
      for (const outcome of outcomes) {
        if (outcome.status === "fulfilled") {
          succeeded.push({
            index: outcome.index,
            item: outcome.item,
            result: outcome.result,
          });
        } else {
          failed.push({
            index: outcome.index,
            item: outcome.item,
            error: outcome.error,
          });
        }
      }
      if (options.onItemError === "stop") {
        const fatal = outcomes.find((outcome) => outcome.status === "rejected");
        if (fatal?.status === "rejected") throw fatal.error;
      }
      const ticks =
        options.progressCadence === "window" ? [outcomes.at(-1)!] : outcomes;
      for (const outcome of ticks) {
        checkAborted();
        const event =
          outcome.status === "fulfilled"
            ? options.progress?.(outcome.result)
            : options.errorProgress?.(outcome.error, outcome.item);
        yield event === undefined
          ? { type: "progress", done: outcome.index + 1, total: items.length }
          : {
              type: "progress",
              done: outcome.index + 1,
              total: items.length,
              item: event,
            };
      }
    }
    const result = await runFinalize();
    checkAborted();
    yield { type: "done", result };
  } finally {
    if (!finalized && succeeded.length > 0) {
      await runFinalize();
    }
  }
}

/**
 * Pull-based two-phase maintenance stream: select the exact work set, yield
 * `{ done: 0, total }`, then commit the batch. Closing after the selection tick
 * skips the commit; once the commit starts, it runs to completion.
 */
export async function* streamCoordinator<Selection, Result>(options: {
  readonly signal?: AbortSignal;
  readonly select: () => Promise<Selection>;
  readonly total: (selection: Selection) => number;
  readonly commit: (selection: Selection) => Promise<Result>;
  readonly completionProgress?: (
    selection: Selection,
    result: Result,
  ) => { readonly done: number; readonly total: number } | null;
}): AsyncGenerator<BulkProgressEvent<never, Result>, void> {
  if (options.signal?.aborted) throw abortError();
  const selection = await options.select();
  const total = options.total(selection);
  yield { type: "progress", done: 0, total };
  if (options.signal?.aborted) throw abortError();
  const result = await options.commit(selection);
  const completion = options.completionProgress
    ? options.completionProgress(selection, result)
    : total > 0
      ? { done: total, total }
      : null;
  if (completion) yield { type: "progress", ...completion };
  yield { type: "done", result };
}
