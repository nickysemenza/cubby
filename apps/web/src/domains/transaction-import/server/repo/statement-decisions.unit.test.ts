import { describe, expect, it } from "vite-plus/test";

import { purchaseOutcomeGaps } from "./statement-decisions";

describe("purchaseOutcomeGaps", () => {
  it("surfaces ambiguous, conflict, and conservation_mismatch outcomes as gaps", () => {
    expect(
      purchaseOutcomeGaps({
        kind: "ambiguous",
        candidatePurchaseIds: ["p1", "p2"],
      }),
    ).toEqual([
      "Multiple existing purchases match this bank charge; review the duplicate question.",
    ]);
    expect(
      purchaseOutcomeGaps({
        kind: "conservation_mismatch",
        reason: "Existing Expenses cover only part of this transaction.",
        expectedMinor: 4_000n,
        actualMinor: 6_000n,
      }),
    ).toEqual(["Existing Expenses cover only part of this transaction."]);
    expect(
      purchaseOutcomeGaps({
        kind: "conflict",
        reason: "Settlement conflict on selected Purchase.",
        observationId: "obs-1",
      }),
    ).toEqual(["Settlement conflict on selected Purchase."]);
  });

  it("surfaces unexpected noop reasons when an explicit purchaseId was requested", () => {
    expect(
      purchaseOutcomeGaps(
        { kind: "noop", reason: "non_spending_kind" },
        { explicitPurchaseId: "00000000-0000-4000-8000-000000000001" },
      ),
    ).toEqual(["Cannot bind to the selected Purchase (non_spending_kind)."]);

    expect(
      purchaseOutcomeGaps(
        { kind: "noop", reason: "already_allocated", purchaseIds: ["p1"] },
        { explicitPurchaseId: "00000000-0000-4000-8000-000000000001" },
      ),
    ).toEqual([]);

    expect(
      purchaseOutcomeGaps(
        { kind: "noop", reason: "already_booked" },
        { explicitPurchaseId: "00000000-0000-4000-8000-000000000001" },
      ),
    ).toEqual([]);

    expect(
      purchaseOutcomeGaps({ kind: "noop", reason: "non_spending_kind" }),
    ).toEqual([]);
  });
});
