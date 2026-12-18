import { describe, expect, it } from "vite-plus/test";

import {
  extractVerifiedProviderIdentityKeys,
  planOrderSettlementSet,
  type OrderSettlementSetInput,
  type SettlementBankLumpCandidate,
  type SettlementCandidateCharge,
  type SettlementPaymentLeg,
} from "~/domains/purchase-money/server/policy/order-settlement-set";

const VENDOR_ID = "00000000-0000-4000-8000-00000000v001";
const PARTY_A = "00000000-0000-4000-8000-00000000p001";
const PARTY_B = "00000000-0000-4000-8000-00000000p002";
const ACCOUNT_CARD = "00000000-0000-4000-8000-00000000a001";
const ACCOUNT_STORED = "00000000-0000-4000-8000-00000000a002";

const day = (isoDay: string) => new Date(`${isoDay}T12:00:00.000Z`);

const leg = (
  paymentIndex: number,
  amountMinor: bigint,
  overrides: Partial<SettlementPaymentLeg> = {},
): SettlementPaymentLeg => ({
  paymentIndex,
  amountMinor,
  chargedAt: day("2026-06-01"),
  cardLastFour: "4242",
  tender: "card",
  explicit: true,
  ...overrides,
});

const lump = (
  purchaseId: string,
  amountMinor: bigint,
  overrides: Partial<SettlementBankLumpCandidate> = {},
): SettlementBankLumpCandidate => ({
  purchaseId,
  shortcode: `PUR-${purchaseId.slice(-4).toUpperCase()}`,
  vendorId: VENDOR_ID,
  orderId: null,
  purchaserId: PARTY_A,
  lifecycleDisposition: "active",
  isReplaceableBankLump: true,
  lumpExpenseId: `exp-${purchaseId}`,
  lumpCostMinor: amountMinor,
  liveExpenseCount: 1,
  liveAllocationCount: 1,
  hasRefundOrOffset: false,
  isDistinctFromOrder: false,
  hasCompetingClaim: false,
  hasUnexpectedDependencies: false,
  ...overrides,
});

const charge = (
  id: string,
  amountMinor: bigint,
  overrides: Partial<SettlementCandidateCharge> = {},
): SettlementCandidateCharge => ({
  id,
  accountId: ACCOUNT_CARD,
  amountMinor,
  occurredAt: day("2026-06-02"),
  cardLastFours: ["4242"],
  storedValue: false,
  status: "posted",
  kind: "purchase",
  purchaserId: PARTY_A,
  providerIdentityKeys: [`provider-tx:monarch:prov-${id}`],
  isDistinctFromOrder: false,
  hasRemovedSettlement: false,
  hasExternalBooking: false,
  allocation: { kind: "unallocated" },
  ...overrides,
});

const bankLumpCharge = (
  id: string,
  purchaseId: string,
  amountMinor: bigint,
  lumpOverrides: Partial<SettlementBankLumpCandidate> = {},
  chargeOverrides: Partial<SettlementCandidateCharge> = {},
): SettlementCandidateCharge =>
  charge(id, amountMinor, {
    allocation: {
      kind: "bank_lump",
      allocationAmountMinor: amountMinor,
      transactionAllocationCount: 1,
      lump: lump(purchaseId, amountMinor, lumpOverrides),
    },
    ...chargeOverrides,
  });

const baseInput = (
  overrides: Partial<OrderSettlementSetInput> = {},
): OrderSettlementSetInput => ({
  order: {
    accepted: true,
    vendorId: VENDOR_ID,
    purchaserId: PARTY_A,
    orderTotalMinor: 53_500n,
    remainingCapacityMinor: 53_500n,
    payments: [leg(0, 25_000n), leg(1, 25_000n), leg(2, 3_500n)],
    distinctBilledUnitCount: 3,
    existingAllocations: [],
  },
  candidates: [],
  ...overrides,
});

describe("extractVerifiedProviderIdentityKeys", () => {
  it("extracts strong provider keys and positioned import keys while ignoring legacy/reviewed rows", () => {
    expect(
      extractVerifiedProviderIdentityKeys([
        {
          source: "monarch",
          identityKind: "provider",
          identityScope: "acct-1",
          providerIdentity: "ext-101",
          providerTransactionId: "tx-101",
          physicalImportId: null,
          physicalPosition: null,
        },
        {
          source: "csv",
          identityKind: "positioned",
          identityScope: "import-1",
          providerIdentity: null,
          providerTransactionId: null,
          physicalImportId: "imp-1",
          physicalPosition: 4,
        },
        {
          source: "manual",
          identityKind: "legacy",
          identityScope: null,
          providerIdentity: null,
          providerTransactionId: null,
          physicalImportId: null,
          physicalPosition: null,
        },
      ]),
    ).toEqual([
      "provider-tx:monarch:tx-101",
      "provider:monarch:acct-1:ext-101",
      "positioned:imp-1:4",
    ]);
  });
});

describe("planOrderSettlementSet", () => {
  it("proves 2 equal-amount tickets + 1 add-on across bank lumps, unallocated, and mixed pools", () => {
    const allLumps = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge("tx-1", "pur-1", 25_000n),
          bankLumpCharge("tx-2", "pur-2", 25_000n),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(allLumps).toMatchObject({
      kind: "proved",
      newlySettledMinor: 53_500n,
      unbackedStoredValueMinor: 0n,
      unallocatedTransactionIds: [],
    });
    expect(
      allLumps.kind === "proved"
        ? allLumps.bankLumpsToFold.map((l) => l.purchaseId).sort()
        : [],
    ).toEqual(["pur-1", "pur-2", "pur-3"]);

    const allUnallocated = planOrderSettlementSet(
      baseInput({
        candidates: [
          charge("tx-1", 25_000n),
          charge("tx-2", 25_000n),
          charge("tx-3", 3_500n),
        ],
      }),
    );
    expect(allUnallocated).toMatchObject({
      kind: "proved",
      newlySettledMinor: 53_500n,
      bankLumpsToFold: [],
    });
    expect(
      allUnallocated.kind === "proved"
        ? [...allUnallocated.unallocatedTransactionIds].sort()
        : [],
    ).toEqual(["tx-1", "tx-2", "tx-3"]);

    const interleaved = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge("tx-1", "pur-1", 25_000n),
          charge("tx-2", 25_000n),
          charge("tx-3", 3_500n),
        ],
      }),
    );
    expect(interleaved).toMatchObject({
      kind: "proved",
      newlySettledMinor: 53_500n,
      unbackedStoredValueMinor: 0n,
    });
    expect(
      interleaved.kind === "proved"
        ? interleaved.bankLumpsToFold.map((l) => l.purchaseId)
        : [],
    ).toEqual(["pur-1"]);
    expect(
      interleaved.kind === "proved"
        ? [...interleaved.unallocatedTransactionIds].sort()
        : [],
    ).toEqual(["tx-2", "tx-3"]);
  });

  it("blocks entire fold on extra plausible charge, duplicate provider ID, or competing order", () => {
    const extraCharge = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge("tx-1", "pur-1", 25_000n),
          bankLumpCharge("tx-2", "pur-2", 25_000n),
          bankLumpCharge("tx-extra", "pur-extra", 25_000n),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(extraCharge).toMatchObject({
      kind: "ambiguous",
      reason: "extra_plausible_charge",
    });

    const duplicateProvider = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge(
            "tx-1",
            "pur-1",
            25_000n,
            {},
            {
              providerIdentityKeys: ["provider-tx:monarch:same-id"],
            },
          ),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            {},
            {
              providerIdentityKeys: ["provider-tx:monarch:same-id"],
            },
          ),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(duplicateProvider).toMatchObject({
      kind: "conflict",
      reason: "duplicate_provider_identity",
    });

    const competingOrder = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge("tx-1", "pur-1", 25_000n),
          bankLumpCharge("tx-2", "pur-2", 25_000n),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
        competingOrdersByTransactionId: new Map([
          ["tx-2", ["order:vendor:other-order"]],
        ]),
      }),
    );
    expect(competingOrder).toMatchObject({
      kind: "ambiguous",
      reason: "competing_order",
      candidateTransactionIds: ["tx-2"],
    });
  });

  it("requires verified provider identities and co-occurrence for positioned-only equal charges", () => {
    const missingProvider = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge(
            "tx-1",
            "pur-1",
            25_000n,
            {},
            {
              providerIdentityKeys: [],
            },
          ),
          bankLumpCharge("tx-2", "pur-2", 25_000n),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(missingProvider).toMatchObject({
      kind: "incomplete",
      reason: "missing_provider_identity",
    });

    const separateImports = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge(
            "tx-1",
            "pur-1",
            25_000n,
            {},
            {
              providerIdentityKeys: ["positioned:import-a:1"],
            },
          ),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            {},
            {
              providerIdentityKeys: ["positioned:import-b:1"],
            },
          ),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(separateImports).toMatchObject({
      kind: "incomplete",
      reason: "missing_provider_identity",
    });

    const sameImport = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge(
            "tx-1",
            "pur-1",
            25_000n,
            {},
            {
              providerIdentityKeys: ["positioned:import-a:1"],
            },
          ),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            {},
            {
              providerIdentityKeys: ["positioned:import-a:2"],
            },
          ),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(sameImport.kind).toBe("proved");
  });

  it("requires distinct billed-unit evidence for identical-amount same-day same-card legs", () => {
    const lackingUnits = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [leg(0, 25_000n), leg(1, 25_000n)],
        distinctBilledUnitCount: 1,
        existingAllocations: [],
      },
      candidates: [
        bankLumpCharge("tx-1", "pur-1", 25_000n),
        bankLumpCharge("tx-2", "pur-2", 25_000n),
      ],
    });
    expect(lackingUnits).toMatchObject({
      kind: "incomplete",
      reason: "missing_distinct_unit_evidence",
    });

    const withDistinctRefs = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [
          leg(0, 25_000n, { reference: "TKT-SYN-1" }),
          leg(1, 25_000n, { reference: "TKT-SYN-2" }),
        ],
        distinctBilledUnitCount: 1,
        existingAllocations: [],
      },
      candidates: [
        bankLumpCharge("tx-1", "pur-1", 25_000n),
        bankLumpCharge("tx-2", "pur-2", 25_000n),
      ],
    });
    expect(withDistinctRefs.kind).toBe("proved");
  });

  it("refuses sum-only matches without payment-leg proof", () => {
    const sumOnlyEmpty = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [],
        existingAllocations: [],
      },
      candidates: [
        bankLumpCharge("tx-1", "pur-1", 25_000n),
        bankLumpCharge("tx-2", "pur-2", 25_000n),
      ],
    });
    expect(sumOnlyEmpty).toMatchObject({
      kind: "incomplete",
      reason: "sum_only_without_leg_proof",
    });

    const nonExplicit = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [leg(0, 50_000n, { explicit: false })],
        existingAllocations: [],
      },
      candidates: [bankLumpCharge("tx-1", "pur-1", 50_000n)],
    });
    expect(nonExplicit).toMatchObject({
      kind: "incomplete",
      reason: "sum_only_without_leg_proof",
    });
  });

  it("handles mixed stored value + multi-card tenders and previously settled allocations", () => {
    // Unbacked stored value ($20) + 2 card charges ($50 + $30) = $100
    const unbackedStored = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 10_000n,
        remainingCapacityMinor: 10_000n,
        payments: [
          leg(0, 2_000n, { tender: "stored_value", cardLastFour: null }),
          leg(1, 5_000n),
          leg(2, 3_000n),
        ],
        existingAllocations: [],
      },
      candidates: [
        bankLumpCharge("tx-card-1", "pur-1", 5_000n),
        bankLumpCharge("tx-card-2", "pur-2", 3_000n),
      ],
    });
    expect(unbackedStored).toMatchObject({
      kind: "proved",
      newlySettledMinor: 8_000n,
      unbackedStoredValueMinor: 2_000n,
    });

    // Previously settled stored-value allocation ($20) + remaining 2 card charges ($50 + $30)
    const preSettledStored = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 10_000n,
        remainingCapacityMinor: 8_000n,
        payments: [
          leg(0, 2_000n, { tender: "stored_value", cardLastFour: null }),
          leg(1, 5_000n),
          leg(2, 3_000n),
        ],
        existingAllocations: [
          {
            transactionId: "tx-sv-existing",
            amountMinor: 2_000n,
            storedValue: true,
          },
        ],
      },
      candidates: [
        charge("tx-sv-existing", 2_000n, {
          accountId: ACCOUNT_STORED,
          storedValue: true,
          cardLastFours: [],
        }),
        bankLumpCharge("tx-card-1", "pur-1", 5_000n),
        charge("tx-card-2", 3_000n),
      ],
    });
    expect(preSettledStored).toMatchObject({
      kind: "proved",
      newlySettledMinor: 8_000n,
      unbackedStoredValueMinor: 0n,
    });

    // Unexplained existing allocation blocks fold
    const unexplainedExisting = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 10_000n,
        remainingCapacityMinor: 6_500n,
        payments: [leg(0, 5_000n), leg(1, 5_000n)],
        existingAllocations: [
          {
            transactionId: "tx-manual",
            amountMinor: 3_500n,
            storedValue: false,
          },
        ],
      },
      candidates: [charge("tx-1", 5_000n)],
    });
    expect(unexplainedExisting).toMatchObject({
      kind: "conflict",
      reason: "capacity_mismatch",
    });
  });

  it("blocks entire fold when any matched bank lump fails eligibility guards", () => {
    const cases: Array<[string, Partial<SettlementBankLumpCandidate>]> = [
      ["protected edit", { isReplaceableBankLump: false }],
      ["refund or offset", { hasRefundOrOffset: true }],
      ["cancelled", { lifecycleDisposition: "cancelled" }],
      ["competing claim", { hasCompetingClaim: true }],
      ["unexpected dependencies", { hasUnexpectedDependencies: true }],
      ["multiple expenses", { liveExpenseCount: 2 }],
      ["multiple allocations", { liveAllocationCount: 2 }],
      ["orderId present", { orderId: "SYN-OTHER" }],
    ];
    for (const [_label, override] of cases) {
      const outcome = planOrderSettlementSet(
        baseInput({
          candidates: [
            bankLumpCharge("tx-1", "pur-1", 25_000n),
            bankLumpCharge("tx-2", "pur-2", 25_000n, override),
            bankLumpCharge("tx-3", "pur-3", 3_500n),
          ],
        }),
      );
      expect(outcome).toMatchObject({
        kind: "conflict",
        reason: "ineligible_bank_lump",
        purchaseIds: ["pur-2"],
      });
    }
  });

  it("respects explicit distinct decisions, removed settlements, ownership, and pending status", () => {
    const removed = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge("tx-1", "pur-1", 25_000n),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            {},
            { hasRemovedSettlement: true },
          ),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(removed).toMatchObject({
      kind: "incomplete",
      reason: "missing_matching_charges",
    });

    // A third charge marked distinct does NOT cause ambiguity.
    const distinctExtra = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge("tx-1", "pur-1", 25_000n),
          bankLumpCharge("tx-2", "pur-2", 25_000n),
          bankLumpCharge("tx-extra", "pur-extra", 25_000n, {
            isDistinctFromOrder: true,
          }),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(distinctExtra.kind).toBe("proved");

    // Ownership mismatch blocks with conflict
    const wrongOwner = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge("tx-1", "pur-1", 25_000n),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            { purchaserId: PARTY_B },
            {
              purchaserId: PARTY_B,
            },
          ),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(wrongOwner).toMatchObject({
      kind: "conflict",
      reason: "ownership_incompatible",
    });

    // Pending charge blocks auto-fold
    const pending = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge("tx-1", "pur-1", 25_000n),
          charge("tx-2", 25_000n, { status: "pending" }),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(pending).toMatchObject({
      kind: "incomplete",
      reason: "unposted_or_non_purchase_charge",
    });
  });

  it("enforces narrow ±3 day window anchored to proved chargedAt for delayed ship-date charges", () => {
    const delayedOrder = (chargeDay: string) =>
      planOrderSettlementSet({
        order: {
          accepted: true,
          vendorId: VENDOR_ID,
          purchaserId: PARTY_A,
          orderTotalMinor: 6_000n,
          remainingCapacityMinor: 6_000n,
          payments: [
            leg(0, 4_000n, { chargedAt: day("2026-09-13") }), // Day 12
            leg(1, 2_000n, { chargedAt: day("2026-09-13") }), // Day 12
          ],
          existingAllocations: [],
        },
        candidates: [
          bankLumpCharge(
            "tx-1",
            "pur-1",
            4_000n,
            {},
            {
              occurredAt: day(chargeDay),
            },
          ),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            2_000n,
            {},
            {
              occurredAt: day(chargeDay),
            },
          ),
        ],
      });

    // Order Day 0 = 2026-09-01, proved chargedAt Day 12 = 2026-09-13:
    expect(delayedOrder("2026-09-14").kind).toBe("proved"); // Day 13 (+1 from chargedAt)
    expect(delayedOrder("2026-09-15").kind).toBe("proved"); // Day 14 (+2 from chargedAt)
    expect(delayedOrder("2026-09-16").kind).toBe("proved"); // Day 15 (+3 from chargedAt)
    expect(delayedOrder("2026-09-17")).toMatchObject({
      kind: "incomplete",
      reason: "missing_matching_charges",
    }); // Day 16 (+4 from chargedAt)
  });
});
