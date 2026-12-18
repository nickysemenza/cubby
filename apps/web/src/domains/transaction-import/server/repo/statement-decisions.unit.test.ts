import { describe, expect, it } from "vite-plus/test";

import { merchantTextConfirmsVendor } from "~/domains/purchase-money/server/repo/reconcile-purchase-order";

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

  it("distinguishes explicit standalone purchaseId: null and unresolved reviewedVendorName from omitted purchaseId", () => {
    expect(
      purchaseOutcomeGaps(
        { kind: "noop", reason: "unresolved_vendor" },
        { explicitPurchaseId: null },
      ),
    ).toEqual([
      "Cannot create a standalone Purchase: the vendor could not be resolved. Provide a live vendorId or matching reviewedVendorName.",
    ]);

    expect(
      purchaseOutcomeGaps(
        { kind: "noop", reason: "non_spending_kind" },
        { explicitPurchaseId: null },
      ),
    ).toEqual(["Cannot create a standalone Purchase (non_spending_kind)."]);

    expect(
      purchaseOutcomeGaps(
        {
          kind: "created_from_transaction",
          purchaseId: "p1",
          purchaseShortcode: "PUR-AAAA",
          expenseId: "e1",
          transactionId: "t1",
          allocationId: "a1",
        },
        { explicitPurchaseId: null },
      ),
    ).toEqual([]);

    expect(
      purchaseOutcomeGaps(
        { kind: "noop", reason: "unresolved_vendor" },
        { explicitReviewedVendorName: true },
      ),
    ).toEqual([
      "The reviewed vendor name did not match a live Vendor; provide a live vendorId or matching reviewedVendorName.",
    ]);
  });
});

describe("merchantTextConfirmsVendor", () => {
  const vendors = [
    {
      id: "v-retailer",
      name: "Synthetic Retailer",
      aliases: ["SYN RETAILER", "SHARED LABEL"],
    },
    {
      id: "v-processor",
      name: "Synthetic Pay Portal",
      aliases: ["SYN PAY", "SHARED LABEL"],
    },
  ];

  it("returns true only when merchant text uniquely matches the target Vendor", () => {
    expect(
      merchantTextConfirmsVendor("Synthetic Retailer", "v-retailer", vendors),
    ).toBe(true);
    expect(
      merchantTextConfirmsVendor("  syn   retailer ", "v-retailer", vendors),
    ).toBe(true);
  });

  it("returns false for processor labels, unknown labels, ambiguous labels, and blanks", () => {
    expect(
      merchantTextConfirmsVendor("Synthetic Pay Portal", "v-retailer", vendors),
    ).toBe(false);
    expect(
      merchantTextConfirmsVendor(
        "Unregistered Portal 99",
        "v-retailer",
        vendors,
      ),
    ).toBe(false);
    expect(
      merchantTextConfirmsVendor("SHARED LABEL", "v-retailer", vendors),
    ).toBe(false);
    expect(merchantTextConfirmsVendor(null, "v-retailer", vendors)).toBe(false);
    expect(merchantTextConfirmsVendor("   ", "v-retailer", vendors)).toBe(
      false,
    );
  });
});
