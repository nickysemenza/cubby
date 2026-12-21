import { describe, expect, it } from "vite-plus/test";

import {
  isPaymentAppVendorName,
  isStoredValueP2pAccount,
  matchHouseholdMemberP2p,
  matchP2pReimbursementToPurchase,
  matchesP2pPassThrough,
  parseP2pDescriptor,
  paymentAppVendorName,
  planP2pBooking,
  type P2pClassification,
  type P2pMirror,
  type P2pReimbursementPurchaseCandidate,
} from "./p2p-stored-value";

const person = (
  overrides: Partial<P2pClassification> = {},
): P2pClassification => ({
  counterparty: "person",
  personName: "Robin Example",
  memo: "dinner split",
  confidence: 0.95,
  ...overrides,
});

const mirror = (overrides: Partial<P2pMirror> = {}): P2pMirror => ({
  accountId: "card-1",
  accountKind: "credit_card",
  date: "2026-05-11",
  amountMinor: 4_200n,
  rawDescription: "VENMO *ROBIN EXAMPLE",
  merchant: null,
  ...overrides,
});

describe("payment-app accounts", () => {
  it("names the payment app and recognizes a stored-value account at one", () => {
    expect(paymentAppVendorName(["APPLE CASH SENT MONEY"])).toBe("Apple Cash");
    expect(paymentAppVendorName([null, "PP*SYNTHETIC SHOP"])).toBe("PayPal");
    expect(paymentAppVendorName(["Pine Bank Checking"])).toBeNull();
    expect(
      isStoredValueP2pAccount({ kind: "stored_value", names: ["Venmo"] }),
    ).toBe(true);
    expect(
      isStoredValueP2pAccount({ kind: "checking", names: ["Venmo"] }),
    ).toBe(false);
  });

  it("matches exact payment-app vendor names without matching merchants paid through one", () => {
    expect(isPaymentAppVendorName("Venmo")).toBe(true);
    expect(isPaymentAppVendorName("  apple   cash ")).toBe(true);
    expect(isPaymentAppVendorName("PAYPAL")).toBe(true);
    expect(isPaymentAppVendorName("Splitwise")).toBe(true);
    expect(isPaymentAppVendorName("PP*Synthetic Shop")).toBe(false);
    expect(isPaymentAppVendorName("PayPal *Synthetic Shop")).toBe(false);
    expect(isPaymentAppVendorName("Venmo Coffee")).toBe(false);
    expect(isPaymentAppVendorName("")).toBe(false);
    expect(isPaymentAppVendorName(null)).toBe(false);
    expect(isPaymentAppVendorName(undefined)).toBe(false);
  });
});

describe("matchesP2pPassThrough", () => {
  const row = {
    accountId: "venmo-1",
    statementDate: "2026-05-10",
    amountMinor: 4_200n,
    vendorName: "Venmo" as const,
  };

  it("matches a same-sign card charge naming the app within 3 days", () => {
    expect(matchesP2pPassThrough(row, [mirror()])).toBe(true);
  });

  it("rejects a cash-out, another app, a stored-value mirror or a late charge", () => {
    expect(matchesP2pPassThrough(row, [mirror({ amountMinor: -4_200n })])).toBe(
      false,
    );
    expect(
      matchesP2pPassThrough(row, [mirror({ rawDescription: "PAYPAL *SHOP" })]),
    ).toBe(false);
    expect(
      matchesP2pPassThrough(row, [mirror({ accountKind: "stored_value" })]),
    ).toBe(false);
    expect(matchesP2pPassThrough(row, [mirror({ date: "2026-05-14" })])).toBe(
      false,
    );
  });

  it("never lets one mirror hide two app rows", () => {
    expect(matchesP2pPassThrough(row, [mirror()], 1)).toBe(false);
    expect(
      matchesP2pPassThrough(
        row,
        [mirror(), mirror({ accountId: "card-2" })],
        1,
      ),
    ).toBe(true);
  });
});

describe("planP2pBooking", () => {
  const base = { vendorName: "Venmo" as const, passThrough: false };

  it("ignores a pass-through before classification", () => {
    expect(
      planP2pBooking({
        ...base,
        amountMinor: 4_200n,
        passThrough: true,
        classification: null,
      }),
    ).toMatchObject({
      kind: "pass_through_ignore",
      disposition: "ignored",
      dispositionReason: "duplicate_of_other_source",
    });
  });

  it("books own-account and member movements as transfers", () => {
    expect(
      planP2pBooking({
        ...base,
        amountMinor: 30_000n,
        classification: person({
          counterparty: "own_account",
          personName: null,
        }),
      }),
    ).toEqual({
      kind: "own_account_transfer",
      transactionKind: "account_transfer",
    });
    expect(
      planP2pBooking({
        ...base,
        amountMinor: -12_000n,
        classification: person({ counterparty: "member" }),
      }),
    ).toEqual({
      kind: "member_transfer",
      transactionKind: "account_transfer",
      ledgerTransfer: true,
    });
  });

  it("books a person's share below $1,000 on the app's Vendor, never a person Vendor", () => {
    expect(
      planP2pBooking({
        ...base,
        amountMinor: 99_999n,
        classification: person(),
      }),
    ).toEqual({
      kind: "person_settle_up_expense",
      transactionKind: "purchase",
      vendorName: "Venmo",
      orderEvidence: "not_expected",
      expenseName: "Robin Example — dinner split",
    });
  });

  it("books a person's repayment below $5,000 as a reimbursement Credit", () => {
    expect(
      planP2pBooking({
        ...base,
        amountMinor: -499_999n,
        classification: person({ memo: null }),
      }),
    ).toEqual({
      kind: "person_reimbursement_credit",
      transactionKind: "income",
      economicRole: "reimbursement",
      settleUpVendorName: "Venmo",
      orderEvidence: "not_expected",
      matchWindow: { daysBefore: 14, daysAfter: 2 },
      name: "Robin Example",
    });
  });

  it("books a business on the app as an ordinary purchase or refund", () => {
    expect(
      planP2pBooking({
        ...base,
        amountMinor: 2_500n,
        classification: person({ counterparty: "business", personName: null }),
      }),
    ).toEqual({ kind: "business_purchase", transactionKind: "purchase" });
    expect(
      planP2pBooking({
        ...base,
        amountMinor: -2_500n,
        classification: person({ counterparty: "business", personName: null }),
      }),
    ).toEqual({ kind: "business_purchase", transactionKind: "refund" });
  });

  it("holds at the caps, on low confidence, and for an unnamed person", () => {
    expect(
      planP2pBooking({
        ...base,
        amountMinor: 100_000n,
        classification: person(),
      }),
    ).toMatchObject({
      kind: "hold_for_review",
      reason: "over_cap",
      recommendation: { kind: "person_settle_up_expense" },
    });
    expect(
      planP2pBooking({
        ...base,
        amountMinor: -500_000n,
        classification: person(),
      }),
    ).toMatchObject({ kind: "hold_for_review", reason: "over_cap" });
    expect(
      planP2pBooking({
        ...base,
        amountMinor: 4_200n,
        classification: person({ confidence: 0.6 }),
      }),
    ).toMatchObject({
      kind: "hold_for_review",
      reason: "low_confidence",
      recommendation: { kind: "person_settle_up_expense" },
    });
    expect(
      planP2pBooking({
        ...base,
        amountMinor: 4_200n,
        classification: person({ personName: " " }),
      }),
    ).toMatchObject({ kind: "hold_for_review", reason: "unnamed_person" });
    expect(
      planP2pBooking({
        ...base,
        amountMinor: 4_200n,
        classification: person({ counterparty: "uncertain" }),
      }),
    ).toEqual({
      kind: "hold_for_review",
      reason: "low_confidence",
      recommendation: null,
    });
  });
});

describe("parseP2pDescriptor & matchHouseholdMemberP2p", () => {
  it("parses both Monarch quoted and Copilot from/to P2P descriptors", () => {
    expect(
      parseP2pDescriptor("Robin Example", 'Robin Example "Dinner"'),
    ).toEqual({ counterparty: "Robin Example", memo: "Dinner" });
    expect(parseP2pDescriptor("Venmo", "Dinner from Robin Example")).toEqual({
      counterparty: "Robin Example",
      memo: "Dinner",
    });
    expect(
      parseP2pDescriptor(null, "Groceries from Robin Example paid you"),
    ).toEqual({
      counterparty: "Robin Example",
      memo: "Groceries",
    });
    expect(parseP2pDescriptor("Venmo", "Dinner to Robin Example")).toEqual({
      counterparty: "Robin Example",
      memo: "Dinner",
    });
    expect(
      parseP2pDescriptor("Pine Bank", "Transfer from Checking"),
    ).toBeNull();
  });

  it("matches another household member by full name without matching a different surname", () => {
    expect(
      matchHouseholdMemberP2p({
        merchant: "Venmo",
        rawDescription: "Rent split from Taylor Example",
        memberFullNames: ["Taylor Example"],
        memberShortNames: ["Taylor"],
      }),
    ).toEqual({ memberName: "Taylor Example", memo: "Rent split" });
    expect(
      matchHouseholdMemberP2p({
        merchant: "Taylor Other",
        rawDescription: 'Taylor Other "Concert"',
        memberFullNames: ["Taylor Example"],
        memberShortNames: ["Taylor"],
      }),
    ).toBeNull();
    expect(
      matchHouseholdMemberP2p({
        merchant: "Venmo",
        rawDescription: "Coffee from Taylor",
        memberFullNames: ["Taylor Example"],
        memberShortNames: ["Taylor"],
      }),
    ).toEqual({ memberName: "Taylor", memo: "Coffee" });
  });
});

describe("matchP2pReimbursementToPurchase", () => {
  const bistro: P2pReimbursementPurchaseCandidate = {
    id: "pur-1",
    shortcode: "PUR-AA001",
    date: "2026-04-25",
    vendorName: "Cedar Bistro",
    displayLabel: "Cedar Bistro",
    vendorTotalMinor: 40_000n,
  };

  it("matches a unique paid Purchase named in the memo within 30 days", () => {
    expect(
      matchP2pReimbursementToPurchase(
        {
          amountMinor: -10_000n,
          date: "2026-04-28",
          merchant: "Venmo",
          rawDescription: 'Robin Example "Cedar bistro part 2"',
          notes: null,
        },
        [bistro],
      ),
    ).toEqual({
      purchaseId: "pur-1",
      purchaseShortcode: "PUR-AA001",
      expenseName: "Robin Example — Cedar bistro part 2",
    });
  });

  it("returns null on generic memos, excessive amounts, or multiple matching Purchases", () => {
    expect(
      matchP2pReimbursementToPurchase(
        {
          amountMinor: -10_000n,
          date: "2026-04-28",
          merchant: "Venmo",
          rawDescription: 'Robin Example "dinner"',
          notes: null,
        },
        [bistro],
      ),
    ).toBeNull();
    expect(
      matchP2pReimbursementToPurchase(
        {
          amountMinor: -50_000n,
          date: "2026-04-28",
          merchant: "Venmo",
          rawDescription: 'Robin Example "Cedar bistro"',
          notes: null,
        },
        [bistro],
      ),
    ).toBeNull();
    expect(
      matchP2pReimbursementToPurchase(
        {
          amountMinor: -10_000n,
          date: "2026-04-28",
          merchant: "Venmo",
          rawDescription: 'Robin Example "Cedar bistro"',
          notes: null,
        },
        [
          bistro,
          {
            ...bistro,
            id: "pur-2",
            shortcode: "PUR-AA002",
            date: "2026-04-26",
          },
        ],
      ),
    ).toBeNull();
  });
});
