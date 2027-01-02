import { testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  describeLikelyPurchaserBasis,
  resolveLikelyPurchaser,
} from "./likely-purchaser";

const MEMBER_A = {
  partyId: testShortcode("ledgerParty", "LPY-AAA2"),
  partyName: "Alex",
};
const MEMBER_B = {
  partyId: testShortcode("ledgerParty", "LPY-BBB3"),
  partyName: "Sam",
};

describe("resolveLikelyPurchaser", () => {
  it("prefers confirmed linked Purchase purchaser over cardholder and heuristics", () => {
    const resolved = resolveLikelyPurchaser({
      purchasePurchaser: MEMBER_B,
      soleCardholder: MEMBER_A,
      heuristicEligible: true,
      vendorName: "Acme Market",
      vendorAccountMembers: [MEMBER_A],
      vendorHistory: [{ ...MEMBER_A, count: 10 }],
      merchantHistory: [],
    });
    expect(resolved.likelyPurchaserId).toBe(MEMBER_B.partyId);
    expect(resolved.likelyPurchaserCertainty).toBe("confirmed");
    expect(resolved.likelyPurchaserBasis.source).toBe("purchase_purchaser");
    expect(
      describeLikelyPurchaserBasis(resolved.likelyPurchaserBasis),
    ).toContain("Confirmed from the linked purchase");
  });

  it("uses sole cardholder as confirmed when no purchase purchaser is known", () => {
    const resolved = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: MEMBER_A,
      heuristicEligible: false,
      vendorName: null,
      vendorAccountMembers: [],
      vendorHistory: [],
      merchantHistory: [],
    });
    expect(resolved.likelyPurchaserId).toBe(MEMBER_A.partyId);
    expect(resolved.likelyPurchaserCertainty).toBe("confirmed");
    expect(resolved.likelyPurchaserBasis.source).toBe("sole_cardholder");
  });

  it("suppresses heuristics for non-eligible transactions (void, transfer, card payment)", () => {
    const resolved = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: false,
      vendorName: "Acme Market",
      vendorAccountMembers: [MEMBER_A],
      vendorHistory: [{ ...MEMBER_A, count: 12 }],
      merchantHistory: [{ ...MEMBER_A, count: 12 }],
    });
    expect(resolved.likelyPurchaserId).toBeNull();
    expect(resolved.likelyPurchaserCertainty).toBeNull();
    expect(resolved.likelyPurchaserBasis.source).toBe("none");
  });

  it("resolves Likely from sole VendorAccount when history agrees or is absent", () => {
    const noHistory = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: "Pet Cover",
      vendorAccountMembers: [MEMBER_B],
      vendorHistory: [],
      merchantHistory: [],
    });
    expect(noHistory.likelyPurchaserId).toBe(MEMBER_B.partyId);
    expect(noHistory.likelyPurchaserCertainty).toBe("likely");
    expect(noHistory.likelyPurchaserBasis.source).toBe("vendor_account");

    const strongHistory = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: "Corner Mart",
      vendorAccountMembers: [MEMBER_A],
      vendorHistory: [
        { ...MEMBER_A, count: 9 },
        { ...MEMBER_B, count: 1 },
      ],
      merchantHistory: [],
    });
    expect(strongHistory.likelyPurchaserId).toBe(MEMBER_A.partyId);
    expect(strongHistory.likelyPurchaserCertainty).toBe("likely");
    expect(strongHistory.likelyPurchaserBasis.source).toBe("vendor_account");
    expect(strongHistory.likelyPurchaserBasis.matchedCount).toBe(9);
    expect(strongHistory.likelyPurchaserBasis.totalCount).toBe(10);
  });

  it("guards sole VendorAccount when purchase history disagrees or is mixed", () => {
    // Member A has the only VendorAccount, but Member B buys there more often (16 vs 6 = 72.7% < 75%).
    const contradicted = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: "Craft Bazaar",
      vendorAccountMembers: [MEMBER_A],
      vendorHistory: [
        { ...MEMBER_A, count: 6 },
        { ...MEMBER_B, count: 16 },
      ],
      merchantHistory: [],
    });
    expect(contradicted.likelyPurchaserId).toBeNull();
    expect(contradicted.likelyPurchaserCertainty).toBeNull();
    expect(contradicted.likelyPurchaserBasis.source).toBe("mixed_history");
    expect(contradicted.likelyPurchaserBasis.splits).toEqual([
      { ...MEMBER_B, count: 16 },
      { ...MEMBER_A, count: 6 },
    ]);

    // Member A has sole VA, but Member B has >=75% (N>=3) -> vendor_history wins over stale VA!
    const overriddenByStrongHistory = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: "Studio Shop",
      vendorAccountMembers: [MEMBER_A],
      vendorHistory: [
        { ...MEMBER_A, count: 1 },
        { ...MEMBER_B, count: 4 },
      ],
      merchantHistory: [],
    });
    expect(overriddenByStrongHistory.likelyPurchaserId).toBe(MEMBER_B.partyId);
    expect(overriddenByStrongHistory.likelyPurchaserCertainty).toBe("likely");
    expect(overriddenByStrongHistory.likelyPurchaserBasis.source).toBe(
      "vendor_history",
    );
  });

  it("uses unanimous or >=75% (N>=3) vendor history when both or neither have VendorAccounts", () => {
    const unanimous = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: "Kiln Works",
      vendorAccountMembers: [MEMBER_A, MEMBER_B],
      vendorHistory: [{ ...MEMBER_A, count: 5 }],
      merchantHistory: [],
    });
    expect(unanimous.likelyPurchaserId).toBe(MEMBER_A.partyId);
    expect(unanimous.likelyPurchaserCertainty).toBe("likely");
    expect(unanimous.likelyPurchaserBasis.source).toBe("vendor_history");

    const weakSplit = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: "Linen Co",
      vendorAccountMembers: [MEMBER_A, MEMBER_B],
      vendorHistory: [
        { ...MEMBER_A, count: 2 },
        { ...MEMBER_B, count: 1 },
      ],
      merchantHistory: [],
    });
    expect(weakSplit.likelyPurchaserId).toBeNull();
    expect(weakSplit.likelyPurchaserBasis.source).toBe("mixed_history");
  });

  it("falls back to merchant history only when no vendor resolved", () => {
    const merchantOnly = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: null,
      vendorAccountMembers: [],
      vendorHistory: [],
      merchantHistory: [{ ...MEMBER_B, count: 2 }],
    });
    expect(merchantOnly.likelyPurchaserId).toBe(MEMBER_B.partyId);
    expect(merchantOnly.likelyPurchaserCertainty).toBe("likely");
    expect(merchantOnly.likelyPurchaserBasis.source).toBe("merchant_history");

    // Single settled merchant charge is too weak without a Vendor.
    const singleMerchant = resolveLikelyPurchaser({
      purchasePurchaser: null,
      soleCardholder: null,
      heuristicEligible: true,
      vendorName: null,
      vendorAccountMembers: [],
      vendorHistory: [],
      merchantHistory: [{ ...MEMBER_B, count: 1 }],
    });
    expect(singleMerchant.likelyPurchaserId).toBeNull();
    expect(singleMerchant.likelyPurchaserBasis.source).toBe("none");
  });
});
