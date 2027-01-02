import { describe, expect, it } from "vite-plus/test";

import { runWorkLabel } from "./run-fields";

describe("runWorkLabel", () => {
  it("falls back instead of throwing when research_objectives input is malformed", () => {
    expect(
      runWorkLabel({
        purpose: "account_sync",
        input: { kind: "research_objectives", objectives: "not-an-array" },
        vendorId: "synthetic-vendor",
      }),
    ).toBe("Order history sync");

    expect(
      runWorkLabel({
        purpose: "account_sync",
        input: { kind: "research_objectives" },
        vendorId: null,
      }),
    ).toBe("Unknown sender review");
  });

  it("labels valid research_objectives runs by their objective kinds", () => {
    expect(
      runWorkLabel({
        purpose: "account_sync",
        input: {
          kind: "research_objectives",
          instructionRevision: 1,
          objectives: [
            {
              kind: "account_history",
              vendorAccountId: "00000000-0000-4000-8000-000000000001",
              range: { from: "2026-01-01", to: "2026-01-31" },
            },
          ],
        },
        vendorId: "synthetic-vendor",
      }),
    ).toBe("Order history backfill");
  });
});
