import { MUTATION_ORIGIN_HEADER } from "~/lib/doorbell";

import type { OperationCacheTag } from "./operation-meta";

type CoveredTags = readonly OperationCacheTag[];

type LocalWrite = {
  coverage: Promise<CoveredTags>;
  finish: (tags: CoveredTags) => void;
};

const writes = new Map<string, LocalWrite>();
const receipts = new WeakMap<object, LocalWrite>();

/** Only this JS context can match the nonce echoed by its own commit. */
export function beginLocalWrite(headers: Headers) {
  const origin = globalThis.crypto?.randomUUID?.();
  if (!origin) return;
  const { promise: coverage, resolve: finish } =
    Promise.withResolvers<CoveredTags>();
  const write = { coverage, finish };
  writes.set(origin, write);
  headers.set(MUTATION_ORIGIN_HEADER, origin);
  // A lost response or late ring falls back to a complete refresh.
  setTimeout(() => {
    writes.delete(origin);
    finish([]);
  }, 60_000);
  return (receipt?: unknown) => {
    if (typeof receipt === "object" && receipt !== null)
      receipts.set(receipt, write);
    // Direct calls, failed writes and adapters that discard the receipt rely
    // on the complete ring. Query's success callback claims its receipt first.
    setTimeout(() => {
      if (!receipt || typeof receipt !== "object" || receipts.delete(receipt))
        finish([]);
    }, 0);
  };
}

/** Adapters may wrap the original receipt in a command result. */
export function claimLocalWrite(
  result: unknown,
): LocalWrite["finish"] | undefined {
  if (!result || typeof result !== "object") return;
  const write = receipts.get(result);
  if (write) {
    receipts.delete(result);
    return write.finish;
  }
  if ("receipt" in result) return claimLocalWrite(result.receipt);
  if ("result" in result) return claimLocalWrite(result.result);
}

export const localWriteCoverage = (origin: string | undefined) =>
  origin ? writes.get(origin)?.coverage : undefined;
