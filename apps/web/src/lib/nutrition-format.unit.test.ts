import { describe, expect, it } from "vite-plus/test";

import { compactCostText, estimateStatusText } from "~/lib/nutrition-format";

// The estimate text itself is pinned by golden-vectors/display-format.json
// (display-format.unit.test.ts); this covers the accessible status detail.
describe("estimateStatusText", () => {
  it("does not turn absent data into a zero", () => {
    expect(
      estimateStatusText({ status: "unavailable", reason: "no_data" }),
    ).toBe("Unavailable: no nutrition data");
  });
});

describe("compactCostText", () => {
  const coverage = { covered: 1, total: 1 };

  it("formats single values, ranges, immaterial spreads, partials, and unavailable estimates", () => {
    expect(compactCostText({ status: "unavailable", reason: "no_data" })).toBe(
      "—",
    );
    expect(
      compactCostText({
        status: "complete",
        lower: 3.2,
        upper: null,
        coverage,
      }),
    ).toBe("$3.20");
    expect(
      compactCostText({ status: "complete", lower: 3.2, upper: 4.1, coverage }),
    ).toBe("$3.20–$4.10");
    expect(
      compactCostText({
        status: "complete",
        lower: 3.2,
        upper: 3.201,
        coverage,
      }),
    ).toBe("≈$3.20");
    expect(
      compactCostText({
        status: "partial",
        lower: 3.2,
        upper: 4.1,
        coverage: { covered: 1, total: 2 },
      }),
    ).toBe("$3.20–$4.10+");
    expect(
      compactCostText({ status: "complete", lower: 3.2, upper: 3.2, coverage }),
    ).toBe("$3.20");
  });
});
