import type {
  ExpenseId,
  LedgerPartyId,
  OutingId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { computeOutingTicketCosts, splitCentsByWeights } from "./outing-cost";

const OUT_1 = "00000000-0000-4000-8000-000000000101" as OutingId;
const OUT_2 = "00000000-0000-4000-8000-000000000102" as OutingId;
const PUR_1 = "00000000-0000-4000-8000-000000000201" as PurchaseId;
const EXP_1 = "00000000-0000-4000-8000-000000000301" as ExpenseId;
const EXP_2 = "00000000-0000-4000-8000-000000000302" as ExpenseId;
const EXP_FEE = "00000000-0000-4000-8000-000000000303" as ExpenseId;
const EXP_REFUND = "00000000-0000-4000-8000-000000000304" as ExpenseId;
const PARTY_A = "00000000-0000-4000-8000-000000000401" as LedgerPartyId;
const PARTY_B = "00000000-0000-4000-8000-000000000402" as LedgerPartyId;

describe("splitCentsByWeights", () => {
  it("preserves exact sum using largest-remainder allocation", () => {
    expect(splitCentsByWeights(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n]);
    expect(splitCentsByWeights(-100n, [1n, 1n, 1n])).toEqual([
      -34n,
      -33n,
      -33n,
    ]);
    expect(splitCentsByWeights(0n, [1n, 2n])).toEqual([0n, 0n]);
  });
});

describe("computeOutingTicketCosts", () => {
  it("prefers confirmed explicit-beneficiary expenses over historical price and flags dual pricing", () => {
    const map = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 12000n,
        },
      ],
      purchasePeerExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 12000n,
        },
        {
          id: EXP_FEE,
          outingId: null,
          purchaseId: PUR_1,
          lineKind: "fee",
          costMinor: 1500n,
        },
      ],
      explicitBeneficiaries: [
        { expenseId: EXP_1, ledgerPartyId: PARTY_A, weight: 1 },
        { expenseId: EXP_1, ledgerPartyId: PARTY_B, weight: 1 },
      ],
      contributions: [],
      historicalByOutingParty: new Map([[`${OUT_1}:${PARTY_A}`, 5500]]),
    });

    const a = map.get(`${OUT_1}:${PARTY_A}`);
    const b = map.get(`${OUT_1}:${PARTY_B}`);
    // 12000 + 1500 = 13500 split 50/50 -> 6750 each
    expect(a).toEqual({
      confirmedTicketPriceCents: 6750,
      strictPublicConfirmedTicketPriceCents: 6750,
      effectiveTicketPriceCents: 6750,
      publicEffectiveTicketPriceCents: 6750,
      ticketPriceSource: "expense",
      hasDualTicketPrice: true,
      hasLinkedExpenses: true,
    });
    expect(b?.effectiveTicketPriceCents).toBe(6750);
    expect(b?.hasDualTicketPrice).toBe(false);
  });

  it("allocates shared purchase fees proportionally across multi-outing purchases", () => {
    const map = computeOutingTicketCosts({
      outingIds: [OUT_1, OUT_2],
      outingExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 3000n,
        },
        {
          id: EXP_2,
          outingId: OUT_2,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 1000n,
        },
      ],
      purchasePeerExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 3000n,
        },
        {
          id: EXP_2,
          outingId: OUT_2,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 1000n,
        },
        {
          id: EXP_FEE,
          outingId: null,
          purchaseId: PUR_1,
          lineKind: "tax",
          costMinor: 400n,
        },
      ],
      explicitBeneficiaries: [
        { expenseId: EXP_1, ledgerPartyId: PARTY_A, weight: 1 },
        { expenseId: EXP_2, ledgerPartyId: PARTY_A, weight: 1 },
      ],
      contributions: [],
      historicalByOutingParty: new Map(),
    });

    // 400 tax splits 300 to EXP_1 and 100 to EXP_2
    expect(map.get(`${OUT_1}:${PARTY_A}`)?.effectiveTicketPriceCents).toBe(
      3300,
    );
    expect(map.get(`${OUT_2}:${PARTY_A}`)?.effectiveTicketPriceCents).toBe(
      1100,
    );
  });

  it("nets vendor refunds against ticket cost", () => {
    const map = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 8000n,
        },
        {
          id: EXP_REFUND,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: -2000n,
        },
      ],
      purchasePeerExpenses: [],
      explicitBeneficiaries: [
        { expenseId: EXP_1, ledgerPartyId: PARTY_A, weight: 1 },
        { expenseId: EXP_REFUND, ledgerPartyId: PARTY_A, weight: 1 },
      ],
      contributions: [],
      historicalByOutingParty: new Map(),
    });

    expect(map.get(`${OUT_1}:${PARTY_A}`)?.effectiveTicketPriceCents).toBe(
      6000,
    );
  });

  it("blocks public export of ledger-derived price when explicit beneficiaries are missing", () => {
    const map = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 9000n,
        },
      ],
      purchasePeerExpenses: [],
      explicitBeneficiaries: [],
      contributions: [
        { expenseId: EXP_1, ledgerPartyId: PARTY_A, amountCents: 9000n },
      ],
      historicalByOutingParty: new Map([[`${OUT_1}:${PARTY_A}`, 7500]]),
    });

    const a = map.get(`${OUT_1}:${PARTY_A}`);
    // Internal UI can show materialized contribution fallback,
    // but strict public export falls back to historical (never paying-account fallback).
    expect(a?.confirmedTicketPriceCents).toBe(9000);
    expect(a?.strictPublicConfirmedTicketPriceCents).toBeNull();
    expect(a?.effectiveTicketPriceCents).toBe(9000);
    expect(a?.publicEffectiveTicketPriceCents).toBe(7500);
  });

  it("uses historicalTicketPriceCents when no expenses are linked", () => {
    const map = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [],
      purchasePeerExpenses: [],
      explicitBeneficiaries: [],
      contributions: [],
      historicalByOutingParty: new Map([[`${OUT_1}:${PARTY_A}`, 4250]]),
    });

    expect(map.get(`${OUT_1}:${PARTY_A}`)).toEqual({
      confirmedTicketPriceCents: null,
      strictPublicConfirmedTicketPriceCents: null,
      effectiveTicketPriceCents: 4250,
      publicEffectiveTicketPriceCents: 4250,
      ticketPriceSource: "historical",
      hasDualTicketPrice: false,
      hasLinkedExpenses: false,
    });
  });
});
