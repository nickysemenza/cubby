import { describe, expect, it } from "vite-plus/test";

import { deriveProductQuantitySummary } from "./quantity-summary";

// One non-count unit must not turn kilograms into acquired product units, and
// incomplete history must not manufacture a precise reconciliation variance.
const ledger = {
  acquiredUnits: 3,
  exitedUnits: 0,
  expectedQuantity: 3,
  unknownAcquisitionLines: 0,
  unknownExitLines: 0,
  measuredAcquisitionLines: 0,
  measuredExitLines: 0,
  label: "3",
  locationCount: 0,
};
describe("product quantity comparability", () => {
  it("rejects even a single non-count unit", () => {
    expect(
      deriveProductQuantitySummary(
        [{ amount: { value: 2, unit: "kg" } }],
        ledger,
      ),
    ).toMatchObject({
      onHandUnits: null,
      onHandUnitsLabel: "2 kg",
      quantityVariance: null,
    });
  });
  it.each([
    "unknownAcquisitionLines",
    "measuredAcquisitionLines",
    "measuredExitLines",
  ])("suppresses variance against a history with %s", (lines) => {
    expect(
      deriveProductQuantitySummary([{ amount: { value: 2, unit: "each" } }], {
        ...ledger,
        [lines]: 1,
      }),
    ).toMatchObject({ onHandUnits: 2, quantityVariance: null });
  });
});
