import { describe, expect, it } from "vite-plus/test";

import {
  clockBucket,
  clockTimeAt,
  operationSamples,
  telemetrySamples,
} from "./run-telemetry-series";

const clock = { start: 0, end: 120_000 };
const iso = (atMs: number) => new Date(atMs).toISOString();

describe("Run telemetry clock", () => {
  it("keeps the same tick for a timestamp in the waterfall and chart", () => {
    expect(clockTimeAt(clock, clockBucket(clock, 33_200))).toBe(33_000);
    expect(clockBucket(clock, -1)).toBe(0);
    expect(clockBucket(clock, 150_000)).toBe(120);
  });

  it("accumulates retained usage and does not read an event before its timestamp", () => {
    const timeline = [
      {
        atMs: 500,
        calls: 2,
        inputTokens: 80,
        outputTokens: 12,
        cacheReadTokens: 30,
        cacheWriteTokens: 10,
        chargedCost: 0.1,
        chargedUnpricedCount: 1,
      },
      {
        atMs: 2_200,
        calls: 1,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        chargedCost: 0.2,
        chargedUnpricedCount: 0,
      },
    ];
    const samples = telemetrySamples(clock, timeline, [], []);
    expect(samples[0]).toMatchObject({ context: 0, calls: 0, cost: 0 });
    expect(samples[1]).toMatchObject({
      context: 120,
      calls: 2,
      cacheShare: 0.25,
      cost: 0.1,
      unpriced: 1,
    });
    expect(samples[2]).toMatchObject({ context: 120, calls: 2 });
    expect(samples[3]).toMatchObject({
      context: null,
      calls: 3,
      cacheShare: null,
      unpriced: 1,
    });
    expect(samples[3]?.cost).toBeCloseTo(0.3);
    expect(telemetrySamples(clock, undefined, [], [])[1]).toMatchObject({
      context: null,
      cost: null,
    });
  });

  it("counts measured input when cache fields are absent", () => {
    const timeline = [
      {
        atMs: 500,
        calls: 1,
        inputTokens: 80,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        chargedCost: 0,
        chargedUnpricedCount: 0,
      },
      {
        atMs: 1_500,
        calls: 1,
        inputTokens: 10,
        outputTokens: null,
        cacheReadTokens: 10,
        cacheWriteTokens: null,
        chargedCost: 0,
        chargedUnpricedCount: 0,
      },
    ];
    const samples = telemetrySamples(clock, timeline, [], []);
    expect(samples[1]).toMatchObject({ context: 80, cacheShare: 0 });
    expect(samples[2]).toMatchObject({ context: 100, cacheShare: 0.1 });
  });

  it("uses measured operation latency and leaves unfinished timings absent", () => {
    const operations = operationSamples([
      {
        operationId: "a",
        kind: "fetch",
        state: "failed",
        startedAt: iso(100),
        completedAt: iso(1_800),
        error: "HTTP 429",
      },
      {
        operationId: "b",
        kind: "read",
        state: "completed",
        startedAt: iso(1_500),
        completedAt: iso(1_900),
        error: null,
      },
      {
        operationId: "c",
        kind: "write",
        state: "started",
        startedAt: iso(1_900),
        completedAt: null,
        error: null,
      },
    ]);
    const samples = telemetrySamples(clock, undefined, operations, [
      { id: "d", atMs: 2_200, kind: "error", label: "Tool error" },
    ]);
    expect(operations).toHaveLength(2);
    expect(samples[1]).toMatchObject({ latency: null, lastLatency: null });
    expect(samples[2]).toMatchObject({
      latency: 1_700,
      lastLatency: 400,
      rateLimited: true,
      error: false,
    });
    expect(samples[3]).toMatchObject({
      latency: null,
      lastLatency: 400,
      rateLimited: false,
      error: true,
    });
  });
});
