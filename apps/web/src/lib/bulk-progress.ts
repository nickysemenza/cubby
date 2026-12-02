/**
 * Shared event shape for server-side streaming bulk operations.
 *
 * A bulk workflow does all the work server-side in one request and yields these
 * events over a typed Start stream. The client drains them with `useBulkStream`
 * (`for await`) to drive a progress bar.
 *
 * `Item` is an optional per-unit payload (e.g. which card succeeded/failed), so a
 * single stream can drive both an overall bar and per-row status. `Result` is the
 * final summary returned once the operation completes.
 */
export type BulkProgressEvent<Item = unknown, Result = unknown> =
  | { type: "progress"; done: number; total: number; item?: Item }
  | { type: "done"; result: Result };

/**
 * Drain a streamed bulk mutation to its final summary, passing each progress
 * tick to `onProgress`. `useBulkStream` drives its progress bar through this.
 * Reads past `done` to the end of the stream: the workflow transport sends its
 * completion envelope after the last event, so a failure there rejects, and a
 * stream that ends without `done` rejects too.
 */
export async function collectBulkStream<Item, Result>(
  iterable: AsyncIterable<BulkProgressEvent<Item, Result>>,
  onProgress?: (
    event: Extract<BulkProgressEvent<Item, Result>, { type: "progress" }>,
  ) => void,
): Promise<Result> {
  let summary: { result: Result } | undefined;
  for await (const event of iterable) {
    if (event.type === "done") summary = event;
    else onProgress?.(event);
  }
  if (!summary) throw new Error("Bulk stream ended without a result");
  return summary.result;
}
