import { describe, expect, it } from "vite-plus/test";

import {
  extractNormalizedUnitIdentifiers,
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

const KEY_SEP = "\u001f";
const providerKey = (
  id: string,
  source = "monarch",
  scope = "monarch:acct-1",
) => `provider${KEY_SEP}${source}${KEY_SEP}${scope}${KEY_SEP}${id}`;
const positionedKey = (importId: string, pos: number, source = "csv") =>
  `positioned${KEY_SEP}${source}${KEY_SEP}${importId}${KEY_SEP}${pos}`;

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
  providerIdentityKeys: [providerKey(`prov-${id}`)],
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
    billedUnitsByAmountMinor: new Map([
      [25_000n, 2],
      [3_500n, 1],
    ]),
    existingAllocations: [],
  },
  candidates: [],
  ...overrides,
});

describe("extractVerifiedProviderIdentityKeys", () => {
  it("extracts verified provider and positioned keys while ignoring raw providerTransactionId on positioned/legacy rows", () => {
    expect(
      extractVerifiedProviderIdentityKeys([
        {
          source: "monarch",
          identityKind: "provider",
          identityScope: "provider:monarch",
          providerIdentity: "ext-101",
          providerTransactionId: "tx-101",
          physicalImportId: null,
          physicalPosition: null,
        },
        {
          source: "csv",
          identityKind: "positioned",
          identityScope: "collection:imp-1",
          providerIdentity: null,
          // Raw providerTransactionId on a positioned row MUST NOT emit a provider key!
          providerTransactionId: "csv-raw-id-4",
          physicalImportId: "imp-1",
          physicalPosition: 4,
        },
        {
          source: "manual",
          identityKind: "legacy",
          identityScope: null,
          providerIdentity: null,
          providerTransactionId: "legacy-raw-id",
          physicalImportId: null,
          physicalPosition: null,
        },
        {
          source: "monarch",
          identityKind: "provider",
          identityScope: "provider:monarch",
          providerIdentity: "ext-pending",
          providerTransactionId: "tx-pending",
          physicalImportId: null,
          physicalPosition: null,
          providerStatus: "pending",
        },
      ]),
    ).toEqual([
      `provider${KEY_SEP}monarch${KEY_SEP}provider:monarch${KEY_SEP}ext-101`,
      `provider-tx${KEY_SEP}monarch${KEY_SEP}provider:monarch${KEY_SEP}tx-101`,
      `positioned${KEY_SEP}csv${KEY_SEP}imp-1${KEY_SEP}4`,
    ]);
  });

  it("ignores records whose trimmed source is blank", () => {
    expect(
      extractVerifiedProviderIdentityKeys([
        {
          source: "   ",
          identityKind: "provider",
          identityScope: "provider:monarch",
          providerIdentity: "ext-blank",
          providerTransactionId: "tx-blank",
          physicalImportId: null,
          physicalPosition: null,
        },
        {
          source: "",
          identityKind: "positioned",
          identityScope: "collection:imp-1",
          providerIdentity: null,
          providerTransactionId: null,
          physicalImportId: "imp-1",
          physicalPosition: 2,
        },
      ]),
    ).toEqual([]);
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
              providerIdentityKeys: [providerKey("same-id")],
            },
          ),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            {},
            {
              providerIdentityKeys: [providerKey("same-id")],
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
              providerIdentityKeys: [positionedKey("import-a", 1)],
            },
          ),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            {},
            {
              providerIdentityKeys: [positionedKey("import-b", 1)],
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

    // Regression (P1 #3): 2 same-account equal-amount positioned records from
    // separate imports carrying different raw `providerTransactionId` values
    // MUST be rejected (NOT `proved`)!
    const positionedWithRawProviderTxIds = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge(
            "tx-1",
            "pur-1",
            25_000n,
            {},
            {
              sourceOccurrences: [
                {
                  id: "occ-pos-1",
                  source: "csv",
                  identityKind: "positioned",
                  identityScope: "collection:import-a",
                  providerIdentity: null,
                  providerTransactionId: "raw-csv-tx-001",
                  physicalImportId: "import-a",
                  physicalPosition: 1,
                  providerStatus: "posted",
                },
              ],
              providerIdentityKeys: extractVerifiedProviderIdentityKeys([
                {
                  id: "occ-pos-1",
                  source: "csv",
                  identityKind: "positioned",
                  identityScope: "collection:import-a",
                  providerIdentity: null,
                  providerTransactionId: "raw-csv-tx-001",
                  physicalImportId: "import-a",
                  physicalPosition: 1,
                  providerStatus: "posted",
                },
              ]),
            },
          ),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            {},
            {
              sourceOccurrences: [
                {
                  id: "occ-pos-2",
                  source: "csv",
                  identityKind: "positioned",
                  identityScope: "collection:import-b",
                  providerIdentity: null,
                  providerTransactionId: "raw-csv-tx-002",
                  physicalImportId: "import-b",
                  physicalPosition: 1,
                  providerStatus: "posted",
                },
              ],
              providerIdentityKeys: extractVerifiedProviderIdentityKeys([
                {
                  id: "occ-pos-2",
                  source: "csv",
                  identityKind: "positioned",
                  identityScope: "collection:import-b",
                  providerIdentity: null,
                  providerTransactionId: "raw-csv-tx-002",
                  physicalImportId: "import-b",
                  physicalPosition: 1,
                  providerStatus: "posted",
                },
              ]),
            },
          ),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(positionedWithRawProviderTxIds).toMatchObject({
      kind: "incomplete",
      reason: "missing_provider_identity",
    });

    // Incompatible provider namespaces on the same account cannot prove independence.
    const incompatibleNamespaces = planOrderSettlementSet(
      baseInput({
        candidates: [
          bankLumpCharge(
            "tx-1",
            "pur-1",
            25_000n,
            {},
            {
              providerIdentityKeys: [
                providerKey("id-1", "monarch", "provider:monarch"),
              ],
            },
          ),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            {},
            {
              providerIdentityKeys: [
                providerKey("id-2", "copilot", "provider:copilot"),
              ],
            },
          ),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(incompatibleNamespaces).toMatchObject({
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
              providerIdentityKeys: [positionedKey("import-a", 1)],
            },
          ),
          bankLumpCharge(
            "tx-2",
            "pur-2",
            25_000n,
            {},
            {
              providerIdentityKeys: [positionedKey("import-a", 2)],
            },
          ),
          bankLumpCharge("tx-3", "pur-3", 3_500n),
        ],
      }),
    );
    expect(sameImport.kind).toBe("proved");
  });

  it("requires amount-scoped billed-unit evidence or structured unit IDs for identical-amount legs (P2 #2)", () => {
    // Absent billedUnitsByAmountMinor never defaults to true.
    const absentUnits = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [leg(0, 25_000n), leg(1, 25_000n)],
        existingAllocations: [],
      },
      candidates: [
        bankLumpCharge("tx-1", "pur-1", 25_000n),
        bankLumpCharge("tx-2", "pur-2", 25_000n),
      ],
    });
    expect(absentUnits).toMatchObject({
      kind: "incomplete",
      reason: "missing_distinct_unit_evidence",
    });

    // Unrelated principal amounts ($400 + $100) do NOT corroborate two $250 legs.
    const unrelatedUnits = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [leg(0, 25_000n), leg(1, 25_000n)],
        billedUnitsByAmountMinor: new Map([
          [40_000n, 1],
          [10_000n, 3],
        ]),
        existingAllocations: [],
      },
      candidates: [
        bankLumpCharge("tx-1", "pur-1", 25_000n),
        bankLumpCharge("tx-2", "pur-2", 25_000n),
      ],
    });
    expect(unrelatedUnits).toMatchObject({
      kind: "incomplete",
      reason: "missing_distinct_unit_evidence",
    });

    // Generic payment descriptions ("Visa 4242" / "Credit card") do NOT prove distinct units.
    const genericDescriptions = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [
          leg(0, 25_000n, { reference: "Visa ending 4242" }),
          leg(1, 25_000n, { reference: "Card payment" }),
        ],
        existingAllocations: [],
      },
      candidates: [
        bankLumpCharge("tx-1", "pur-1", 25_000n),
        bankLumpCharge("tx-2", "pur-2", 25_000n),
      ],
    });
    expect(genericDescriptions).toMatchObject({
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
        billedUnitsByAmountMinor: new Map([[50_000n, 1]]),
        existingAllocations: [],
      },
      candidates: [
        bankLumpCharge("tx-1", "pur-1", 25_000n),
        bankLumpCharge("tx-2", "pur-2", 25_000n),
      ],
    });
    expect(withDistinctRefs.kind).toBe("proved");
  });

  it("includes existing allocations in full evidence assignment and distinctness checks (P1 #4)", () => {
    // Pre-allocate first equal ticket from CSV import A, then supply second equal
    // ticket from CSV import B -> MUST reject as missing_provider_identity!
    const preAllocatedSeparateImports = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 25_000n,
        payments: [leg(0, 25_000n), leg(1, 25_000n)],
        billedUnitsByAmountMinor: new Map([[25_000n, 2]]),
        existingAllocations: [
          {
            transactionId: "tx-existing-1",
            accountId: ACCOUNT_CARD,
            amountMinor: 25_000n,
            occurredAt: day("2026-06-02"),
            cardLastFours: ["4242"],
            storedValue: false,
            status: "posted",
            kind: "purchase",
            providerIdentityKeys: [positionedKey("import-a", 1)],
          },
        ],
      },
      candidates: [
        charge("tx-new-2", 25_000n, {
          providerIdentityKeys: [positionedKey("import-b", 1)],
        }),
      ],
    });
    expect(preAllocatedSeparateImports).toMatchObject({
      kind: "incomplete",
      reason: "missing_provider_identity",
    });

    // Pre-allocated charge from wrong card last-4 fails evidence matching -> conflict!
    const wrongCardExisting = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 25_000n,
        payments: [leg(0, 25_000n), leg(1, 25_000n)],
        billedUnitsByAmountMinor: new Map([[25_000n, 2]]),
        existingAllocations: [
          {
            transactionId: "tx-existing-wrong-card",
            accountId: ACCOUNT_CARD,
            amountMinor: 25_000n,
            occurredAt: day("2026-06-02"),
            cardLastFours: ["9999"],
            storedValue: false,
            status: "posted",
            kind: "purchase",
            providerIdentityKeys: [providerKey("prov-wrong-card")],
          },
        ],
      },
      candidates: [charge("tx-new-2", 25_000n)],
    });
    expect(wrongCardExisting).toMatchObject({
      kind: "conflict",
      reason: "capacity_mismatch",
    });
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

  it("does not use a fallback date to prove two distinct billing events", () => {
    const order = {
      ...baseInput().order,
      orderTotalMinor: 4_000n,
      remainingCapacityMinor: 4_000n,
      billedUnitsByAmountMinor: undefined,
      payments: [
        leg(0, 2_000n, {
          chargedAt: day("2026-06-01"),
          hasExplicitChargedAt: false,
        }),
        leg(1, 2_000n, {
          chargedAt: day("2026-06-10"),
          hasExplicitChargedAt: true,
        }),
      ],
    };
    const candidates = [
      charge("tx-first", 2_000n),
      charge("tx-second", 2_000n, {
        occurredAt: day("2026-06-10"),
        accountId: "another-card",
      }),
    ];
    expect(planOrderSettlementSet({ order, candidates })).toMatchObject({
      kind: "incomplete",
      reason: "missing_distinct_unit_evidence",
    });
    expect(
      planOrderSettlementSet({
        order: {
          ...order,
          payments: order.payments.map((payment) => ({
            ...payment,
            hasExplicitChargedAt: true,
          })),
        },
        candidates,
      }).kind,
    ).toBe("proved");
  });

  it("holds when two distinct stored-value legs compete for the same eligible posting", () => {
    const order = {
      ...baseInput().order,
      orderTotalMinor: 4_000n,
      remainingCapacityMinor: 4_000n,
      payments: [
        leg(0, 2_000n, { tender: "stored_value", cardLastFour: "1234" }),
        leg(1, 2_000n, { tender: "stored_value", cardLastFour: "5678" }),
      ],
    };
    const matching = charge("tx-matching", 2_000n, {
      storedValue: true,
      cardLastFours: ["1234", "5678"],
    });
    const unrelated = charge("tx-unrelated", 2_000n, {
      storedValue: true,
      cardLastFours: ["9999"],
    });
    expect(
      planOrderSettlementSet({ order, candidates: [unrelated, matching] }),
    ).toEqual({
      kind: "ambiguous",
      reason: "multiple_matching_assignments",
      candidateTransactionIds: ["tx-matching"],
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
            accountId: ACCOUNT_STORED,
            amountMinor: 2_000n,
            occurredAt: day("2026-06-02"),
            cardLastFours: [],
            storedValue: true,
            status: "posted",
            kind: "purchase",
            providerIdentityKeys: [],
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
            accountId: ACCOUNT_CARD,
            amountMinor: 3_500n,
            occurredAt: day("2026-06-02"),
            cardLastFours: ["4242"],
            storedValue: false,
            status: "posted",
            kind: "purchase",
            providerIdentityKeys: [providerKey("prov-manual")],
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

  it("rejects hyphenated generic English payment labels like Card-on-file and One-time payment as billed-unit references (P2 #2)", () => {
    const genericHyphenated = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [
          leg(0, 25_000n, { reference: "Card-on-file" }),
          leg(1, 25_000n, { reference: "One-time payment" }),
        ],
        billedUnitsByAmountMinor: new Map([[50_000n, 1]]),
        existingAllocations: [],
      },
      candidates: [charge("tx-h1", 25_000n), charge("tx-h2", 25_000n)],
    });
    expect(genericHyphenated).toMatchObject({
      kind: "incomplete",
      reason: "missing_distinct_unit_evidence",
    });

    const otherHyphenatedWords = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [
          leg(0, 25_000n, { reference: "Pre-authorized" }),
          leg(1, 25_000n, { reference: "Split-pay" }),
        ],
        billedUnitsByAmountMinor: new Map([[50_000n, 1]]),
        existingAllocations: [],
      },
      candidates: [charge("tx-h3", 25_000n), charge("tx-h4", 25_000n)],
    });
    expect(otherHyphenatedWords).toMatchObject({
      kind: "incomplete",
      reason: "missing_distinct_unit_evidence",
    });

    // Structured codes containing digits still prove distinct billed units.
    const digitCodes = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 50_000n,
        remainingCapacityMinor: 50_000n,
        payments: [
          leg(0, 25_000n, { reference: "INV-1042" }),
          leg(1, 25_000n, { reference: "INV-1043" }),
        ],
        billedUnitsByAmountMinor: new Map([[50_000n, 1]]),
        existingAllocations: [],
      },
      candidates: [charge("tx-h5", 25_000n), charge("tx-h6", 25_000n)],
    });
    expect(digitCodes.kind).toBe("proved");
  });

  it("extracts normalized structured unit identifiers and rejects generic qualifiers or shared codes with different card words", () => {
    expect(extractNormalizedUnitIdentifiers("Ticket payment")).toEqual([]);
    expect(extractNormalizedUnitIdentifiers("Ticket charge")).toEqual([]);
    expect(extractNormalizedUnitIdentifiers("Booking fee")).toEqual([]);
    expect(extractNormalizedUnitIdentifiers("Booking payment")).toEqual([]);
    expect(extractNormalizedUnitIdentifiers("INV-1042 Visa")).toEqual(["1042"]);
    expect(extractNormalizedUnitIdentifiers("INV-1042 Mastercard")).toEqual([
      "1042",
    ]);
    expect(extractNormalizedUnitIdentifiers("INV-1042 Card#4242")).toEqual([
      "1042",
    ]);
    expect(extractNormalizedUnitIdentifiers("INV-1042 Card#5678")).toEqual([
      "1042",
    ]);
    expect(extractNormalizedUnitIdentifiers("INV #1042")).toEqual(["1042"]);
    expect(extractNormalizedUnitIdentifiers("Invoice 1042")).toEqual(["1042"]);
    expect(extractNormalizedUnitIdentifiers("eTicket 0162484941940")).toEqual([
      "0162484941940",
    ]);
    expect(extractNormalizedUnitIdentifiers("Ticket 0162484941940")).toEqual([
      "0162484941940",
    ]);
    expect(extractNormalizedUnitIdentifiers("Ticket-0162484941940")).toEqual([
      "0162484941940",
    ]);
    expect(extractNormalizedUnitIdentifiers("eTicket #0162484941940")).toEqual([
      "0162484941940",
    ]);
    expect(extractNormalizedUnitIdentifiers("0162484941940")).toEqual([
      "0162484941940",
    ]);
    expect(extractNormalizedUnitIdentifiers("Seat 12A / TKT-101")).toEqual([
      "101",
      "12a",
    ]);

    const runPair = (refA: string, refB: string) =>
      planOrderSettlementSet({
        order: {
          accepted: true,
          vendorId: VENDOR_ID,
          purchaserId: PARTY_A,
          orderTotalMinor: 50_000n,
          remainingCapacityMinor: 50_000n,
          payments: [
            leg(0, 25_000n, { reference: refA }),
            leg(1, 25_000n, { reference: refB }),
          ],
          billedUnitsByAmountMinor: new Map([[50_000n, 1]]),
          existingAllocations: [],
        },
        candidates: [charge("tx-id-1", 25_000n), charge("tx-id-2", 25_000n)],
      });

    // Non-distinct / generic descriptions and formatting variants MUST NOT prove distinct billed units.
    for (const [refA, refB] of [
      ["Ticket payment", "Ticket charge"],
      ["Booking fee", "Booking payment"],
      ["INV-1042 Visa", "INV-1042 Mastercard"],
      ["INV-1042 Card-4242", "INV-1042 Card-5678"],
      ["INV-1042 Card#4242", "INV-1042 Card#5678"],
      ["INV-1042 Card (#4242)", "INV-1042 Card (#5678)"],
      ["INV-1042 Card — #4242", "INV-1042 Card — #5678"],
      ["INV-1042 (Card #4242)", "INV-1042 (Card #5678)"],
      ["INV-1042 Card #4242", "INV-1042 Card-5678"],
      ["INV-1042 Visa #4242", "INV-1042 Mastercard 5678"],
      ["INV-1042 Amex-1004", "INV-1042 Discover 1234"],
      ["INV-1042 Acct#1234", "INV-1042 Account 5678"],
      ["INV-1042 ending in 4242", "INV-1042 last4 5678"],
      ["INV-1042 xxxx4242", "INV-1042 ••••5678"],
      ["INV-1042", "INV #1042"],
      ["INV-1042", "INV-10 42"],
      ["INV-1042", "Invoice 1042"],
      ["INV-1042", "INV-1042 2026-06-01"],
      ["INV-1042", "INV-1042 2026"],
      ["INV-1042 2025", "INV-1042 2026"],
      ["INV-1042 1", "INV-1042 2"],
      ["INV-123456", "INV-123456 2026"],
      ["INV-123456 1", "INV-123456 2"],
      ["INV-1042 10:00", "INV-1042 11:00"],
      ["Ticket 016248494", "Ticket 016 248 494"],
      ["Ticket 0162484941940", "Ticket-0162484941940"],
      ["Ticket 0162484941940", "Ticket 016 2484941940"],
      ["Ticket 0162484941940", "Ticket 016248 4941940"],
      ["Ticket 0162484941940", "Ticket 016 248494 1940"],
      ["Ticket 0162484941940", "Ticket 016 2484941 940"],
      ["Ticket 016 2484 941940", "Ticket 016 2484 941940 2026"],
      ["Ticket 016 2484 941940 2025", "Ticket 016 2484 941940 2026"],
      ["Ticket 016 2484 941940 1", "Ticket 016 2484 941940 2"],
      ["Ticket 0162484941940", "Ticket-016 2484941940"],
      ["Ticket 0162484941940", "Ticket 0162484941940 12:00"],
      ["Ticket 0162484941940", "Ticket 0162484941940 2026"],
      ["eTicket 0162484941940", "Ticket #016 2484941940"],
      ["eTicket 0162484941940", "Ticket #0162484941940"],
      ["eTicket #0162484941940", "0162484941940"],
    ] as const) {
      expect(runPair(refA, refB)).toMatchObject({
        kind: "incomplete",
        reason: "missing_distinct_unit_evidence",
      });
    }

    // Genuine distinct structured unit identifiers remain proved.
    for (const [refA, refB] of [
      ["Seat 12A", "Seat 12B"],
      ["Ticket 0162484941940", "Ticket 0162484941941"],
      ["Ticket 016-2484941940", "Ticket 016-2484941941"],
      ["eTicket 0162484941940", "eTicket 0162484941941"],
      ["Seat 12A / TKT-101", "Seat 12B / TKT-102"],
      ["INV-1042", "INV-1043"],
      ["PASS-12", "PASS-13"],
      ["#48291", "#48292"],
    ] as const) {
      expect(runPair(refA, refB).kind).toBe("proved");
    }
  });

  it("defaults omitted confirmsMerchant to false (fail-closed) while preserving explicit true", () => {
    const outcome = planOrderSettlementSet({
      order: {
        accepted: true,
        vendorId: VENDOR_ID,
        purchaserId: PARTY_A,
        orderTotalMinor: 28_500n,
        remainingCapacityMinor: 28_500n,
        payments: [leg(0, 25_000n), leg(1, 3_500n)],
        existingAllocations: [],
      },
      candidates: [
        charge("tx-omitted", 25_000n),
        charge("tx-confirmed", 3_500n, { confirmsMerchant: true }),
      ],
    });
    expect(outcome).toMatchObject({
      kind: "proved",
      legs: expect.arrayContaining([
        expect.objectContaining({
          transactionId: "tx-omitted",
          confirmsMerchant: false,
        }),
        expect.objectContaining({
          transactionId: "tx-confirmed",
          confirmsMerchant: true,
        }),
      ]),
    });
  });
});
