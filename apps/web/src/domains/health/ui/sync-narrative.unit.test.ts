import vectors from "@cubby/schemas/golden-vectors/health-sync-story.json";
import { healthStatus } from "@cubby/schemas/health";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import { etaText, syncNarrative } from "./sync-narrative";

const now = Date.parse("2026-06-01T12:00:00.000Z");
const types = Array.from(
  { length: 212 },
  (_, i) => `HKQuantityTypeIdentifierT${i}`,
);
function status(run: Record<string, unknown> | null, reportedAgoMs = 5_000) {
  return {
    member: testShortcode("ledgerParty", "LPY-2222"),
    members: [],
    owner: true,
    connected: true,
    generation: null,
    types,
    checks: [],
    reportedAt: new Date(now - reportedAgoMs).toISOString(),
    run: run && {
      phase: "catchUp",
      startedAt: null,
      typesPlanned: 212,
      typesDone: 23,
      historyComplete: 187,
      historyTotal: 212,
      samples: 0,
      deletions: 0,
      samplesPerSecond: null,
      etaLowSeconds: null,
      etaHighSeconds: null,
      etaIsLowerBound: false,
      active: [],
      next: null,
      pausedReason: null,
      nextRetryAt: null,
      lastSuccessAt: null,
      ...run,
    },
    coverage: types.map((type, i) => ({
      type,
      count: 10,
      earliest: null,
      latest: null,
      checkedAt: new Date(now).toISOString(),
      complete: i < 187,
    })),
  } as Parameters<typeof syncNarrative>[0];
}

describe("syncNarrative", () => {
  it("keeps imported history separate from a refresh re-checking types", () => {
    const story = syncNarrative(status({}), (t) => t, now);
    expect(story).toMatchObject({
      title: "Checking for new readings",
      historyDone: 187,
      historyTotal: 212,
      runLine: "This check: 23 of 212 types",
    });
  });

  it.each(vectors.cases)("matches the shared story for $name", (vector) => {
    const story = syncNarrative(
      healthStatus.parse(vector.status),
      (type) => type,
      Date.parse(vectors.now),
    );
    expect(story.title).toBe(vector.title);
    expect(story.etaLine).toBe(vector.eta ?? undefined);
    expect(story.historyDone).toBe(1);
  });

  it.each(vectors.eta)(
    "formats $text",
    ({ low, high, lowerBound, phase, text }) => {
      const run = healthStatus.shape.run.unwrap().parse({
        ...status({}).run,
        phase,
        etaLowSeconds: low,
        etaHighSeconds: high,
        etaIsLowerBound: lowerBound,
      });
      expect(etaText(run)).toBe(text);
    },
  );
});
