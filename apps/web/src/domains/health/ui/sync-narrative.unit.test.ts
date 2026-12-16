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
    grants: [],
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

  it("says the iPhone stopped when its run report goes quiet", () => {
    const story = syncNarrative(status({}, 5 * 60_000), (t) => t, now);
    expect(story.title).toBe("Waiting for iPhone");
    expect(story.historyDone).toBe(187);
  });

  it("formats ETA ranges and floors", () => {
    const run = status({ phase: "history" }).run!;
    expect(etaText(run)).toBe("Estimating time left…");
    expect(etaText({ ...run, etaLowSeconds: 120, etaHighSeconds: 480 })).toBe(
      "2–8 min left",
    );
    expect(
      etaText({
        ...run,
        etaLowSeconds: 300,
        etaHighSeconds: 900,
        etaIsLowerBound: true,
      }),
    ).toBe("At least 5 min left");
    expect(
      etaText({
        ...run,
        etaLowSeconds: 17,
        etaHighSeconds: 68,
        etaIsLowerBound: true,
      }),
    ).toBe("Still importing, time left unknown");
    expect(etaText({ ...run, etaLowSeconds: 10, etaHighSeconds: 30 })).toBe(
      "Less than a minute left",
    );
    expect(
      etaText({
        ...run,
        phase: "recent",
        etaLowSeconds: 10,
        etaHighSeconds: 30,
      }),
    ).toBe("Less than a minute left, then older history");
  });
});
