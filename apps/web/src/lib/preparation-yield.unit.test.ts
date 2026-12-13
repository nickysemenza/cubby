import { describe, expect, it } from "vite-plus/test";

import {
  computePhysicalRemainingGrams,
  formatYieldContainersLabel,
  proposeAdditionalSharedGrams,
  totalNetGramsForYieldDetails,
} from "./preparation-yield";

describe("preparation-yield", () => {
  it("sums net grams across multiple weighed containers", () => {
    expect(
      totalNetGramsForYieldDetails({
        containers: [
          { label: "Large container + lid", grossGrams: 4000, tareGrams: 480 },
          { label: "Small container + lid", grossGrams: 2000, tareGrams: 330 },
        ],
      }),
    ).toBe(5190);
  });

  it("rejects non-positive container net weights", () => {
    expect(
      totalNetGramsForYieldDetails({
        containers: [{ label: "Container", grossGrams: 300, tareGrams: 350 }],
      }),
    ).toBeNull();
  });

  it("computes physical remaining grams from consumed portions and sharedGrams only", () => {
    expect(
      computePhysicalRemainingGrams({
        producedGrams: 3600,
        consumedGrams: 250,
        sharedGrams: 1000,
      }),
    ).toBe(2350);
  });

  it("proposes additional shared grams after reweighing leftovers", () => {
    expect(
      proposeAdditionalSharedGrams({
        producedGrams: 3600,
        consumedGrams: 250,
        currentSharedGrams: 0,
        reweighedRemainingGrams: 650,
      }),
    ).toBe(2700);
    expect(
      proposeAdditionalSharedGrams({
        producedGrams: 3600,
        consumedGrams: 250,
        currentSharedGrams: 0,
        reweighedRemainingGrams: 3400,
      }),
    ).toBeNull();
  });

  it("formats compact container labels", () => {
    expect(
      formatYieldContainersLabel({
        containers: [
          { label: "4 qt pan + lid", grossGrams: 4000, tareGrams: 480 },
          { label: "2 qt pan + lid", grossGrams: 2000, tareGrams: 330 },
        ],
      }),
    ).toBe("4 qt pan + lid + 2 qt pan + lid");
    expect(formatYieldContainersLabel(null)).toBeNull();
  });
});
