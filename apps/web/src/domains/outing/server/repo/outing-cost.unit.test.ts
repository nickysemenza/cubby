import type {
  ExpenseId,
  LedgerPartyId,
  OutingId,
  PurchaseId,
} from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import { computeOutingTicketCosts } from "./outing-cost";

const OUT_1 = "00000000-0000-4000-8000-000000000101" as OutingId;
const OUT_2 = "00000000-0000-4000-8000-000000000102" as OutingId;
const PUR_1 = "00000000-0000-4000-8000-000000000201" as PurchaseId;
const EXP_1 = "00000000-0000-4000-8000-000000000301" as ExpenseId;
const EXP_2 = "00000000-0000-4000-8000-000000000302" as ExpenseId;
const EXP_FEE = "00000000-0000-4000-8000-000000000303" as ExpenseId;
const EXP_REFUND = "00000000-0000-4000-8000-000000000304" as ExpenseId;
const PARTY_A = "00000000-0000-4000-8000-000000000401" as LedgerPartyId;
const PARTY_B = "00000000-0000-4000-8000-000000000402" as LedgerPartyId;
const PARTY_C = "00000000-0000-4000-8000-000000000403" as LedgerPartyId;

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
      allocatedAdjustments: [
        { principalExpenseId: EXP_1, attributedCents: 1500n },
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

  it("accumulates allocated adjustments on principals without double-counting directly-linked adjustments", () => {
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
          id: EXP_FEE,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "fee",
          costMinor: 200n,
        },
        {
          id: EXP_2,
          outingId: OUT_2,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 1000n,
        },
      ],
      allocatedAdjustments: [
        { principalExpenseId: EXP_1, attributedCents: 300n },
        { principalExpenseId: EXP_1, attributedCents: -150n },
        // Non-principal IDs never receive purchase adjustment shares.
        { principalExpenseId: EXP_FEE, attributedCents: 999n },
        { principalExpenseId: EXP_2, attributedCents: 100n },
        { principalExpenseId: EXP_2, attributedCents: -50n },
      ],
      explicitBeneficiaries: [
        { expenseId: EXP_1, ledgerPartyId: PARTY_A, weight: 1 },
        { expenseId: EXP_FEE, ledgerPartyId: PARTY_A, weight: 1 },
        { expenseId: EXP_2, ledgerPartyId: PARTY_A, weight: 1 },
      ],
      contributions: [],
      historicalByOutingParty: new Map(),
    });

    // OUT_1: (3000 + 300 - 150) + direct fee 200 = 3350
    expect(map.get(`${OUT_1}:${PARTY_A}`)?.effectiveTicketPriceCents).toBe(
      3350,
    );
    // OUT_2: 1000 + 100 - 50 = 1050
    expect(map.get(`${OUT_2}:${PARTY_A}`)?.effectiveTicketPriceCents).toBe(
      1050,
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
      allocatedAdjustments: [],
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

  it("preserves negative tie parity and full-refund cancellation deterministically regardless of input order", () => {
    // Unsorted beneficiaries: tie-breaking follows deterministic ledgerPartyId order
    // (PARTY_A < PARTY_B < PARTY_C) and breaks negative ties symmetrically so
    // -100 splits [-34, -33, -33] (matching ExpenseContribution / expenseJointAllocationSql).
    const refundOnly = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [
        {
          id: EXP_REFUND,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: -100n,
        },
      ],
      allocatedAdjustments: [],
      explicitBeneficiaries: [
        { expenseId: EXP_REFUND, ledgerPartyId: PARTY_C, weight: 1 },
        { expenseId: EXP_REFUND, ledgerPartyId: PARTY_A, weight: 1 },
        { expenseId: EXP_REFUND, ledgerPartyId: PARTY_B, weight: 1 },
      ],
      contributions: [],
      historicalByOutingParty: new Map(),
    });

    expect(
      refundOnly.get(`${OUT_1}:${PARTY_A}`)?.effectiveTicketPriceCents,
    ).toBe(-34);
    expect(
      refundOnly.get(`${OUT_1}:${PARTY_B}`)?.effectiveTicketPriceCents,
    ).toBe(-33);
    expect(
      refundOnly.get(`${OUT_1}:${PARTY_C}`)?.effectiveTicketPriceCents,
    ).toBe(-33);

    // Full refund of a +100 charge cancels to 0 for every member.
    const cancelled = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 100n,
        },
        {
          id: EXP_REFUND,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: -100n,
        },
      ],
      allocatedAdjustments: [],
      explicitBeneficiaries: [
        { expenseId: EXP_1, ledgerPartyId: PARTY_B, weight: 1 },
        { expenseId: EXP_1, ledgerPartyId: PARTY_C, weight: 1 },
        { expenseId: EXP_1, ledgerPartyId: PARTY_A, weight: 1 },
        { expenseId: EXP_REFUND, ledgerPartyId: PARTY_C, weight: 1 },
        { expenseId: EXP_REFUND, ledgerPartyId: PARTY_A, weight: 1 },
        { expenseId: EXP_REFUND, ledgerPartyId: PARTY_B, weight: 1 },
      ],
      contributions: [],
      historicalByOutingParty: new Map(),
    });

    expect(
      cancelled.get(`${OUT_1}:${PARTY_A}`)?.effectiveTicketPriceCents,
    ).toBe(0);
    expect(
      cancelled.get(`${OUT_1}:${PARTY_B}`)?.effectiveTicketPriceCents,
    ).toBe(0);
    expect(
      cancelled.get(`${OUT_1}:${PARTY_C}`)?.effectiveTicketPriceCents,
    ).toBe(0);
  });

  it("handles zero-weight explicit beneficiaries and contribution weights safely", () => {
    const zeroWeight = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 1000n,
        },
      ],
      allocatedAdjustments: [],
      explicitBeneficiaries: [
        { expenseId: EXP_1, ledgerPartyId: PARTY_A, weight: 0 },
      ],
      contributions: [],
      historicalByOutingParty: new Map(),
    });
    expect(
      zeroWeight.get(`${OUT_1}:${PARTY_A}`)?.confirmedTicketPriceCents,
    ).toBe(0);

    // $0 principal with an allocated shared fee splits via contribution weight.
    const compWithFee = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 0n,
        },
      ],
      allocatedAdjustments: [
        { principalExpenseId: EXP_1, attributedCents: 500n },
      ],
      explicitBeneficiaries: [],
      contributions: [
        {
          expenseId: EXP_1,
          ledgerPartyId: PARTY_B,
          amountCents: 0n,
          weight: 1n,
        },
        {
          expenseId: EXP_1,
          ledgerPartyId: PARTY_A,
          amountCents: 0n,
          weight: 1n,
        },
      ],
      historicalByOutingParty: new Map([[`${OUT_1}:${PARTY_A}`, 1200]]),
    });

    expect(
      compWithFee.get(`${OUT_1}:${PARTY_A}`)?.confirmedTicketPriceCents,
    ).toBe(250);
    expect(
      compWithFee.get(`${OUT_1}:${PARTY_A}`)
        ?.strictPublicConfirmedTicketPriceCents,
    ).toBeNull();
    expect(
      compWithFee.get(`${OUT_1}:${PARTY_A}`)?.publicEffectiveTicketPriceCents,
    ).toBe(1200);
    expect(
      compWithFee.get(`${OUT_1}:${PARTY_B}`)?.confirmedTicketPriceCents,
    ).toBe(250);
  });

  it("blocks public export of ledger-derived price when explicit beneficiaries are missing on any priced line", () => {
    const map = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [
        {
          id: EXP_1,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 5000n,
        },
        {
          id: EXP_2,
          outingId: OUT_1,
          purchaseId: PUR_1,
          lineKind: "principal",
          costMinor: 4000n,
        },
      ],
      allocatedAdjustments: [],
      explicitBeneficiaries: [
        { expenseId: EXP_1, ledgerPartyId: PARTY_A, weight: 1 },
      ],
      contributions: [
        { expenseId: EXP_2, ledgerPartyId: PARTY_A, amountCents: 4000n },
      ],
      historicalByOutingParty: new Map([[`${OUT_1}:${PARTY_A}`, 7500]]),
    });

    const a = map.get(`${OUT_1}:${PARTY_A}`);
    // Internal UI includes materialized contribution fallback,
    // while strict public export falls back to historical because EXP_2 lacks explicit beneficiaries.
    expect(a?.confirmedTicketPriceCents).toBe(9000);
    expect(a?.strictPublicConfirmedTicketPriceCents).toBeNull();
    expect(a?.effectiveTicketPriceCents).toBe(9000);
    expect(a?.publicEffectiveTicketPriceCents).toBe(7500);
  });

  it("uses historicalTicketPriceCents when no expenses are linked", () => {
    const map = computeOutingTicketCosts({
      outingIds: [OUT_1],
      outingExpenses: [],
      allocatedAdjustments: [],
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
