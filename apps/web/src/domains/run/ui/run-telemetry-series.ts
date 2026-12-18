import type { AiRunUsage } from "@cubby/schemas/ai";

import type { RunDetail } from "../run.contract";
import type { RunClock, WaterfallMarker } from "./run-phase-waterfall";

export const CLOCK_STEPS = 120;
export type OperationSample = {
  atMs: number;
  latencyMs: number;
  failed: boolean;
  rateLimited: boolean;
};

export function operationSamples(
  operations: RunDetail["operations"],
): OperationSample[] {
  return operations
    .flatMap((op) => {
      if (!op.completedAt) return [];
      const start = Date.parse(op.startedAt);
      const atMs = Date.parse(op.completedAt);
      if (!Number.isFinite(start) || !Number.isFinite(atMs) || atMs < start)
        return [];
      return [
        {
          atMs,
          latencyMs: atMs - start,
          failed: op.state === "failed",
          rateLimited: op.state === "failed" && /\b429\b/u.test(op.error ?? ""),
        },
      ];
    })
    .sort((a, b) => a.atMs - b.atMs);
}

export function clockBucket(clock: RunClock, atMs: number) {
  return Math.round(
    Math.min(1, Math.max(0, (atMs - clock.start) / (clock.end - clock.start))) *
      CLOCK_STEPS,
  );
}

export function clockTimeAt(clock: RunClock, index: number) {
  return clock.start + (index / CLOCK_STEPS) * (clock.end - clock.start);
}

type Increment = NonNullable<AiRunUsage["timeline"]>[number];

export function tokenTotals(increment: Increment) {
  const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } =
    increment;
  const context =
    inputTokens === null ||
    cacheReadTokens === null ||
    cacheWriteTokens === null
      ? null
      : inputTokens + cacheReadTokens + cacheWriteTokens;
  return { context, cacheReadTokens, outputTokens };
}

/** Align increments and operation completions at or before each clock tick. */
export function telemetrySamples(
  clock: RunClock,
  timeline: AiRunUsage["timeline"],
  operations: readonly OperationSample[],
  markers: readonly WaterfallMarker[],
) {
  const usage = timeline?.toSorted((a, b) => a.atMs - b.atMs) ?? [];
  const errors = markers
    .filter((marker) => marker.kind === "error")
    .toSorted((a, b) => a.atMs - b.atMs);
  let usageIndex = 0;
  let operationIndex = 0;
  let errorIndex = 0;
  let context = 0;
  let contextComplete = true;
  let knownCost = 0;
  let unpriced = 0;
  let cacheReads = 0;
  let calls = 0;
  let lastLatency: number | null = null;
  return Array.from({ length: CLOCK_STEPS + 1 }, (_, index) => {
    const atMs = clockTimeAt(clock, index);
    while (usageIndex < usage.length && usage[usageIndex]!.atMs <= atMs) {
      const item = usage[usageIndex++]!;
      const totals = tokenTotals(item);
      contextComplete &&= totals.context !== null;
      context += totals.context ?? 0;
      cacheReads += totals.cacheReadTokens ?? 0;
      knownCost += item.chargedCost;
      unpriced += item.chargedUnpricedCount;
      calls += item.calls;
    }
    let latency: number | null = null;
    let error = false;
    let rateLimited = false;
    while (
      operationIndex < operations.length &&
      operations[operationIndex]!.atMs <= atMs
    ) {
      const item = operations[operationIndex++]!;
      lastLatency = item.latencyMs;
      latency = Math.max(latency ?? 0, item.latencyMs);
      error ||= item.failed && !item.rateLimited;
      rateLimited ||= item.rateLimited;
    }
    while (errorIndex < errors.length && errors[errorIndex]!.atMs <= atMs) {
      error = true;
      errorIndex++;
    }
    return {
      atMs,
      context: timeline && contextComplete ? context : null,
      cacheShare: contextComplete && context > 0 ? cacheReads / context : null,
      cost: timeline ? knownCost : null,
      unpriced,
      calls,
      latency,
      lastLatency,
      error,
      rateLimited,
    };
  });
}

export type TelemetrySample = ReturnType<typeof telemetrySamples>[number];
