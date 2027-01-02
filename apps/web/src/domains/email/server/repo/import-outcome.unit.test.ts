import { describe, expect, it } from "vite-plus/test";

import { parseEmailImportOutcomeDetail } from "./import-outcome";

const SAMPLE_OUTCOME = {
  outcome: "imported" as const,
  category: null,
  executor: null,
  reason: null,
  waitingOn: null,
  runId: null,
};

describe("import-outcome", () => {
  it("parses projected outcome snapshots without querying the database", () => {
    expect(
      parseEmailImportOutcomeDetail({
        latestOutcomeDetail: SAMPLE_OUTCOME,
        projectionComputedAt: new Date("2026-09-01T12:05:00.000Z"),
      }),
    ).toEqual(SAMPLE_OUTCOME);
    expect(
      parseEmailImportOutcomeDetail({
        latestOutcomeDetail: SAMPLE_OUTCOME,
        projectionComputedAt: "2026-09-01T12:05:00.000Z",
      }),
    ).toEqual(SAMPLE_OUTCOME);
    expect(
      parseEmailImportOutcomeDetail({
        latestOutcomeDetail: SAMPLE_OUTCOME,
        projectionComputedAt: null,
      }),
    ).toBeNull();
    expect(
      parseEmailImportOutcomeDetail({
        latestOutcomeDetail: { outcome: "invalid_value" },
        projectionComputedAt: new Date(),
      }),
    ).toBeNull();
  });
});
