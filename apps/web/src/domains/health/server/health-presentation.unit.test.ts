import vectors from "@cubby/schemas/golden-vectors/health-sync-story.json";
import { healthStatus } from "@cubby/schemas/health";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHealthProvenancePresentation,
  buildHealthStatusPresentation,
  formatHealthEtaText,
  readableHealthSource,
} from "./health-presentation";

describe("health-presentation", () => {
  const now = Date.parse("2026-09-20T18:00:00.000Z");

  it("summarizes stale runs, attention messages, and per-measurement states", () => {
    const pres = buildHealthStatusPresentation(
      {
        member: parseShortcodeFor("ledgerParty", "LPY-2A3B"),
        owner: true,
        members: [],
        connected: true,
        generation: "8f0d4c2a-6b1e-4c7a-9a52-0d3f1e5b7c91",
        types: [
          "HKQuantityTypeIdentifierBodyMass",
          "HKQuantityTypeIdentifierStepCount",
        ],
        checks: [
          {
            type: "HKQuantityTypeIdentifierBodyMass",
            checkedAt: "2026-09-20T17:00:00.000Z",
            earliestAuthorized: null,
            state: "upToDate",
          },
          {
            type: "HKQuantityTypeIdentifierStepCount",
            checkedAt: null,
            earliestAuthorized: null,
            state: "failed",
          },
        ],
        run: {
          phase: "history",
          startedAt: "2026-09-20T16:00:00.000Z",
          typesPlanned: 2,
          typesDone: 1,
          historyComplete: 1,
          historyTotal: 2,
          samples: 500,
          deletions: 0,
          samplesPerSecond: 25,
          etaLowSeconds: 120,
          etaHighSeconds: 300,
          etaIsLowerBound: false,
          active: ["HKQuantityTypeIdentifierStepCount"],
          next: null,
          pausedReason: null,
          nextRetryAt: null,
          lastSuccessAt: "2026-09-20T17:00:00.000Z",
        },
        reportedAt: "2026-09-20T17:00:00.000Z",
        coverage: [
          {
            type: "HKQuantityTypeIdentifierBodyMass",
            count: 42,
            earliest: "2025-01-01T00:00:00.000Z",
            latest: "2026-09-20T12:00:00.000Z",
            checkedAt: "2026-09-20T17:00:00.000Z",
            complete: true,
          },
        ],
      },
      now,
    );

    expect(pres.summary.isStale).toBe(true);
    expect(pres.summary.statusBadge.text).toBe("Waiting for iPhone");
    expect(pres.summary.progressFraction).toBe(0.5);
    expect(pres.summary.progressHeadline).toBe(
      "History imported · 1 of 2 types",
    );
    expect(pres.summary.attentionSummary).toContain("Steps couldn’t sync");
    expect(pres.narrative.title).toBe("Waiting for iPhone");
    expect(pres.measurements[0]).toMatchObject({
      title: "Weight",
      stateLabel: "Checked",
      tone: "positive",
      supportsSeriesChart: true,
    });
    expect(pres.measurements[1]).toMatchObject({
      title: "Steps",
      stateLabel: "Sync unavailable",
      tone: "warning",
    });
  });

  it("formats ETA strings and parses HealthKit provenance JSON", () => {
    expect(
      formatHealthEtaText({
        phase: "recent",
        startedAt: null,
        typesPlanned: 4,
        typesDone: 1,
        historyComplete: 0,
        historyTotal: 4,
        samples: 100,
        deletions: 0,
        samplesPerSecond: 10,
        etaLowSeconds: 120,
        etaHighSeconds: 300,
        etaIsLowerBound: false,
        active: [],
        next: null,
        pausedReason: null,
        nextRetryAt: null,
        lastSuccessAt: null,
      }),
    ).toBe("2–5 min left, then older history");

    expect(readableHealthSource("com.apple.health.12345")).toBe("Apple Health");
    expect(readableHealthSource("com.withings.wiscale2")).toBe("Withings");

    const prov = buildHealthProvenancePresentation(
      JSON.stringify({
        sourceRevision: {
          name: "Health",
          bundleIdentifier: "com.apple.health.abc",
          version: "18.0",
          productType: "Watch7,5",
          operatingSystemVersion: "11.0",
        },
        device: {
          manufacturer: "Apple Inc.",
          name: "Apple Watch",
          model: "Watch",
          softwareVersion: "11.0",
        },
        discreteStatistics: { min: 55, average: 62.5, max: 110 },
        metadata: { HKWasUserEntered: true },
      }),
    );
    expect(prov.productType).toBe("Apple Watch (Watch7,5)");
    expect(prov.deviceSummary).toBe("Apple Inc. · Apple Watch · Watch · v11.0");
    expect(prov.extraFacts).toEqual([
      {
        id: "stats",
        label: "Sample range",
        value: "Min 55 · Avg 62.5 · Max 110",
      },
      { id: "entry", label: "Entry", value: "Entered manually" },
    ]);
  });

  it("keeps imported history separate from a refresh re-checking types", () => {
    const vectorNow = Date.parse("2026-06-01T12:00:00.000Z");
    const types = Array.from(
      { length: 212 },
      (_, i) => `HKQuantityTypeIdentifierT${i}`,
    );
    const pres = buildHealthStatusPresentation(
      {
        member: testShortcode("ledgerParty", "LPY-2222"),
        members: [],
        owner: true,
        connected: true,
        generation: null,
        types,
        checks: [],
        reportedAt: new Date(vectorNow - 5_000).toISOString(),
        run: {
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
        },
        coverage: types.map((type, i) => ({
          type,
          count: 10,
          earliest: null,
          latest: null,
          checkedAt: new Date(vectorNow).toISOString(),
          complete: i < 187,
        })),
      },
      vectorNow,
    );
    expect(pres.narrative).toMatchObject({
      title: "Checking for new readings",
      historyDone: 187,
      historyTotal: 212,
      runLine: "This check: 23 of 212 types",
    });
  });

  it.each(vectors.cases)("matches the shared story for $name", (vector) => {
    const pres = buildHealthStatusPresentation(
      healthStatus.parse(vector.status),
      Date.parse(vectors.now),
    );
    expect(pres.narrative.title).toBe(vector.title);
    expect(pres.narrative.etaLine).toBe(vector.eta ?? null);
    expect(pres.narrative.historyDone).toBe(1);
  });

  it.each(vectors.eta)(
    "formats ETA $text",
    ({ low, high, lowerBound, phase, text }) => {
      const run = healthStatus.shape.run.unwrap().parse({
        phase,
        startedAt: null,
        typesPlanned: 212,
        typesDone: 23,
        historyComplete: 187,
        historyTotal: 212,
        samples: 0,
        deletions: 0,
        samplesPerSecond: null,
        etaLowSeconds: low,
        etaHighSeconds: high,
        etaIsLowerBound: lowerBound,
        active: [],
        next: null,
        pausedReason: null,
        nextRetryAt: null,
        lastSuccessAt: null,
      });
      expect(formatHealthEtaText(run)).toBe(text);
    },
  );
});
