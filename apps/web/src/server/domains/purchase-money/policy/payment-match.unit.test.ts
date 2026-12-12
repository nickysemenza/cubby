/** Synthetic split tickets: each traveller's identical leg posts as its own
 * equal charge, and every such charge settles the order. */
import { describe, expect, it } from "vite-plus/test";

import {
  completePaymentMatches,
  matchesPaymentEvidenceCharge,
  paymentEvidenceMerchant,
  paymentEvidenceTarget,
  uniquePaymentAssignment,
  type ChargeMatchRead,
  type PaymentEvidenceMatchRead,
  type PaymentMatchRead,
} from "~/server/domains/purchase-money/policy/payment-match";

const chargedAt = new Date("2026-05-02T12:00:00.000Z");
const leg = (amountMinor: bigint, cardLastFour = "4242"): PaymentMatchRead => ({
  amountMinor,
  chargedAt,
  cardLastFour,
  tender: "card",
});
const charge = (id: string, amountMinor: bigint): ChargeMatchRead => ({
  id,
  amountMinor,
  occurredAt: chargedAt,
  cardLastFours: ["4242"],
  storedValue: false,
});

describe("completePaymentMatches", () => {
  it("allocates every equal split-ticket charge, not only the first", () => {
    const matches = completePaymentMatches(
      [leg(74801n), leg(74801n)],
      [charge("charge-a", 74801n), charge("charge-b", 74801n)],
    );
    expect(matches?.map((match) => match.transactionId).sort()).toEqual([
      "charge-a",
      "charge-b",
    ]);
  });

  it("still refuses when a third equal charge could pay either leg", () => {
    expect(
      completePaymentMatches(
        [leg(74801n), leg(74801n)],
        [
          charge("charge-a", 74801n),
          charge("charge-b", 74801n),
          charge("charge-c", 74801n),
        ],
      ),
    ).toBeNull();
  });

  it("still refuses a single leg with two equal charges", () => {
    expect(
      completePaymentMatches(
        [leg(18780n)],
        [charge("charge-a", 18780n), charge("charge-b", 18780n)],
      ),
    ).toBeNull();
  });
});

describe("uniquePaymentAssignment", () => {
  it("treats permutations inside an interchangeable class as one assignment", () => {
    const eligible = [
      ["a", "b"],
      ["a", "b"],
    ];
    expect(uniquePaymentAssignment(eligible)).toBe("ambiguous");
    const assigned = uniquePaymentAssignment(eligible, ["leg", "leg"]);
    expect(assigned).toBeInstanceOf(Map);
    expect([...(assigned as Map<number, string>).values()].sort()).toEqual([
      "a",
      "b",
    ]);
  });

  it("keeps distinguishable rows ambiguous", () => {
    expect(
      uniquePaymentAssignment(
        [
          ["a", "b"],
          ["a", "b"],
        ],
        ["leg-1", "leg-2"],
      ),
    ).toBe("ambiguous");
  });
});

describe("matchesPaymentEvidenceCharge (stored evidence against one bank charge)", () => {
  const bankCharge: ChargeMatchRead = {
    id: "charge-2020",
    amountMinor: 4250n,
    occurredAt: new Date("2020-03-10T12:00:00.000Z"),
    cardLastFours: ["4242"],
    storedValue: false,
  };
  const evidence = (
    overrides: Partial<PaymentEvidenceMatchRead> = {},
  ): PaymentEvidenceMatchRead => ({
    amountMinor: 4250n,
    chargedAt: null,
    cardLastFour: null,
    tender: "unknown",
    fallbackDate: null,
    merchant: "unknown",
    ...overrides,
  });

  it("refuses undated evidence whose order is a year away from the charge", () => {
    expect(
      matchesPaymentEvidenceCharge(
        evidence({ fallbackDate: new Date("2021-03-10T12:00:00.000Z") }),
        bankCharge,
      ),
    ).toBe(false);
  });

  it("dates undated evidence by its order inside the posting window", () => {
    expect(
      matchesPaymentEvidenceCharge(
        evidence({ fallbackDate: new Date("2020-03-08T12:00:00.000Z") }),
        bankCharge,
      ),
    ).toBe(true);
  });

  it("never matches evidence with no date at all on amount alone", () => {
    expect(matchesPaymentEvidenceCharge(evidence(), bankCharge)).toBe(false);
    expect(
      matchesPaymentEvidenceCharge(evidence({ merchant: "same" }), bankCharge),
    ).toBe(false);
    expect(
      matchesPaymentEvidenceCharge(
        evidence({ cardLastFour: "4242" }),
        bankCharge,
      ),
    ).toBe(false);
    expect(
      matchesPaymentEvidenceCharge(
        evidence({ cardLastFour: "4242", merchant: "same" }),
        bankCharge,
      ),
    ).toBe(true);
  });

  it("refuses evidence from another vendor even at the same amount and week", () => {
    expect(
      matchesPaymentEvidenceCharge(
        evidence({
          chargedAt: new Date("2020-03-09T12:00:00.000Z"),
          merchant: "different",
        }),
        bankCharge,
      ),
    ).toBe(false);
  });

  it("refuses an unnamed merchant unless the card corroborates it", () => {
    const dated = { chargedAt: new Date("2020-03-09T12:00:00.000Z") };
    expect(
      matchesPaymentEvidenceCharge(
        evidence({ ...dated, merchant: "unmatched" }),
        bankCharge,
      ),
    ).toBe(false);
    expect(
      matchesPaymentEvidenceCharge(
        evidence({ ...dated, merchant: "unmatched", cardLastFour: "4242" }),
        bankCharge,
      ),
    ).toBe(true);
  });
});

describe("paymentEvidenceMerchant", () => {
  it("compares resolved vendors first", () => {
    const base = { chargeHasMerchantText: true, merchantNamesMatch: false };
    expect(
      paymentEvidenceMerchant({
        ...base,
        chargeVendorId: "v-1",
        evidenceVendorId: "v-1",
      }),
    ).toBe("same");
    expect(
      paymentEvidenceMerchant({
        ...base,
        chargeVendorId: "v-1",
        evidenceVendorId: "v-2",
        merchantNamesMatch: true,
      }),
    ).toBe("different");
  });

  it("falls back to statement text when the charge names no Vendor", () => {
    const base = { chargeVendorId: null, evidenceVendorId: "v-1" };
    expect(
      paymentEvidenceMerchant({
        ...base,
        chargeHasMerchantText: true,
        merchantNamesMatch: true,
      }),
    ).toBe("same");
    expect(
      paymentEvidenceMerchant({
        ...base,
        chargeHasMerchantText: true,
        merchantNamesMatch: false,
      }),
    ).toBe("unmatched");
    expect(
      paymentEvidenceMerchant({
        ...base,
        chargeHasMerchantText: false,
        merchantNamesMatch: false,
      }),
    ).toBe("unknown");
  });
});

describe("paymentEvidenceTarget", () => {
  it("never offers an observation already linked to a Purchase for re-reconcile", () => {
    expect(
      paymentEvidenceTarget({
        paymentPurchaseId: null,
        observationId: "obs-retail-1",
        observationPurchaseId: "pur-retail-1",
        merchant: "same",
      }),
    ).toEqual({ purchaseId: "pur-retail-1", unlinkedObservationId: null });
    expect(
      paymentEvidenceTarget({
        paymentPurchaseId: "pur-retail-1",
        observationId: "obs-retail-1",
        observationPurchaseId: null,
        merchant: "same",
      }),
    ).toEqual({ purchaseId: "pur-retail-1", unlinkedObservationId: null });
  });

  it("offers an unlinked observation only when its vendor names the charge", () => {
    const unlinked = {
      paymentPurchaseId: null,
      observationId: "obs-1",
      observationPurchaseId: null,
    };
    expect(paymentEvidenceTarget({ ...unlinked, merchant: "same" })).toEqual({
      purchaseId: null,
      unlinkedObservationId: "obs-1",
    });
    for (const merchant of ["unknown", "unmatched", "different"] as const) {
      expect(paymentEvidenceTarget({ ...unlinked, merchant })).toEqual({
        purchaseId: null,
        unlinkedObservationId: null,
      });
    }
  });
});
