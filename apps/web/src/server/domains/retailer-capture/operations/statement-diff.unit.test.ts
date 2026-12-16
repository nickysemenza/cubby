import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { describe, expect, it } from "vite-plus/test";

import {
  diffStatementTransactions,
  normalizeStatementAmountMinor,
  type CubbyStatementCandidate,
} from "./statement-diff";

const ftx = (code: string) => parseShortcodeFor("financialTransaction", code);

const cubbyRow = (
  overrides: Omit<Partial<CubbyStatementCandidate>, "shortcode"> & {
    id: string;
    shortcode: string;
    amountMinor: bigint;
  },
): CubbyStatementCandidate => ({
  transactionDate: "2026-12-10",
  postedDate: "2026-12-11",
  merchant: "Synthetic Grocer",
  rawDescription: "SYNTHETIC GROCER #42",
  status: "posted",
  kind: "purchase",
  ...overrides,
  shortcode: ftx(overrides.shortcode),
});

describe("statement-diff", () => {
  it("normalizes card and depository sign conventions cleanly", () => {
    expect(
      normalizeStatementAmountMinor(
        {
          date: "2026-12-10",
          description: "Coffee",
          amount: 5.25,
          pending: false,
        },
        "card",
      ),
    ).toBe(525n);
    expect(
      normalizeStatementAmountMinor(
        {
          date: "2026-12-10",
          description: "Refund",
          amount: -5.25,
          pending: false,
        },
        "card",
      ),
    ).toBe(-525n);
    expect(
      normalizeStatementAmountMinor(
        {
          date: "2026-12-10",
          description: "Debit",
          amount: -42.1,
          pending: false,
        },
        "depository",
      ),
    ).toBe(4210n);
    expect(
      normalizeStatementAmountMinor(
        {
          date: "2026-12-10",
          description: "Payroll",
          amount: 1200,
          pending: false,
        },
        "depository",
      ),
    ).toBe(-120000n);
  });

  it("matches posted charges within +-5d posting tolerance and separates missing, pending, and refunds", () => {
    const out = diffStatementTransactions({
      accountKind: "credit_card",
      signMode: "auto",
      rows: [
        {
          date: "2026-12-12",
          description: "SYNTHETIC GROCER",
          amount: 42.5,
          pending: false,
        },
        {
          date: "2026-12-13",
          description: "UNRECORDED HARDWARE",
          amount: 19.99,
          pending: false,
        },
        {
          date: "2026-12-14",
          description: "PENDING CAFE",
          amount: 7.5,
          pending: true,
        },
        {
          date: "2026-12-14",
          description: "SYNTHETIC RETURN",
          amount: -15.0,
          pending: false,
        },
      ],
      cubbyRows: [
        cubbyRow({
          id: "tx-1",
          shortcode: "FTX-AA22",
          amountMinor: 4250n,
          transactionDate: "2026-12-09",
          postedDate: "2026-12-10",
          merchant: "Synthetic Grocer",
        }),
        // Extra Cubby row not on the visible page must never be flagged as missing from bank.
        cubbyRow({
          id: "tx-extra",
          shortcode: "FTX-ZZ99",
          amountMinor: 9900n,
          transactionDate: "2026-12-11",
          postedDate: "2026-12-11",
          merchant: "Other Store",
        }),
      ],
    });

    expect(out.visibleCount).toBe(4);
    expect(out.matched).toHaveLength(1);
    expect(out.matched[0]?.matchedTransactionShortcode).toBe("FTX-AA22");
    expect(out.missingFromCubby).toHaveLength(1);
    expect(out.missingFromCubby[0]?.description).toBe("UNRECORDED HARDWARE");
    expect(out.pendingHolds).toHaveLength(1);
    expect(out.pendingHolds[0]?.description).toBe("PENDING CAFE");
    expect(out.refunds).toHaveLength(1);
    expect(out.refunds[0]?.description).toBe("SYNTHETIC RETURN");
    expect(out.ambiguous).toHaveLength(0);
  });

  it("pairs same-day duplicate charges 1-to-1 and flags genuine single-row ambiguity", () => {
    const dupes = diffStatementTransactions({
      accountKind: "credit_card",
      signMode: "auto",
      rows: [
        {
          date: "2026-12-10",
          description: "SYNTHETIC CAFE",
          amount: 5.0,
          pending: false,
        },
        {
          date: "2026-12-10",
          description: "SYNTHETIC CAFE",
          amount: 5.0,
          pending: false,
        },
      ],
      cubbyRows: [
        cubbyRow({
          id: "tx-a",
          shortcode: "FTX-DUP2",
          amountMinor: 500n,
          merchant: "Synthetic Cafe",
        }),
        cubbyRow({
          id: "tx-b",
          shortcode: "FTX-DUP3",
          amountMinor: 500n,
          merchant: "Synthetic Cafe",
        }),
      ],
    });
    expect(dupes.matched).toHaveLength(2);
    expect(
      new Set(dupes.matched.map((m) => m.matchedTransactionShortcode)),
    ).toEqual(new Set(["FTX-DUP2", "FTX-DUP3"]));

    const ambig = diffStatementTransactions({
      accountKind: "credit_card",
      signMode: "auto",
      rows: [
        {
          date: "2026-12-10",
          description: "SYNTHETIC CAFE",
          amount: 5.0,
          pending: false,
        },
      ],
      cubbyRows: [
        cubbyRow({
          id: "tx-a",
          shortcode: "FTX-DUP2",
          amountMinor: 500n,
          merchant: "Synthetic Cafe",
        }),
        cubbyRow({
          id: "tx-b",
          shortcode: "FTX-DUP3",
          amountMinor: 500n,
          merchant: "Synthetic Cafe",
        }),
      ],
    });
    expect(ambig.ambiguous).toHaveLength(1);
    expect(ambig.ambiguous[0]?.candidateShortcodes).toEqual([
      "FTX-DUP2",
      "FTX-DUP3",
    ]);
  });

  it("flags contradictory merchant or pending Cubby status as ambiguous rather than matched", () => {
    const out = diffStatementTransactions({
      accountKind: "credit_card",
      signMode: "auto",
      rows: [
        {
          date: "2026-12-10",
          description: "HARDWARE EMPORIUM",
          amount: 25.0,
          pending: false,
        },
        {
          date: "2026-12-10",
          description: "SYNTHETIC GROCER",
          amount: 14.0,
          pending: false,
        },
      ],
      cubbyRows: [
        cubbyRow({
          id: "tx-other-merchant",
          shortcode: "FTX-MM22",
          amountMinor: 2500n,
          merchant: "Coffee Roasters",
          rawDescription: "COFFEE ROASTERS",
        }),
        cubbyRow({
          id: "tx-still-pending",
          shortcode: "FTX-PP33",
          amountMinor: 1400n,
          merchant: "Synthetic Grocer",
          status: "pending",
        }),
      ],
    });
    expect(out.matched).toHaveLength(0);
    expect(out.ambiguous).toHaveLength(2);
    expect(out.ambiguous[0]?.candidateShortcodes).toEqual(["FTX-MM22"]);
    expect(out.ambiguous[1]?.candidateShortcodes).toEqual(["FTX-PP33"]);
  });

  it("routes pending rows conflicting with posted or unrelated-merchant Cubby rows to ambiguous without claiming them", () => {
    const out = diffStatementTransactions({
      accountKind: "credit_card",
      signMode: "auto",
      rows: [
        {
          date: "2026-12-10",
          description: "PENDING HARDWARE",
          amount: 18.0,
          pending: true,
        },
        {
          date: "2026-12-10",
          description: "PENDING BAKERY",
          amount: 9.0,
          pending: true,
        },
        {
          date: "2026-12-10",
          description: "SYNTHETIC GROCER",
          amount: 12.0,
          pending: true,
        },
      ],
      cubbyRows: [
        cubbyRow({
          id: "tx-posted-same-amount",
          shortcode: "FTX-PS22",
          amountMinor: 1800n,
          merchant: "Pending Hardware",
          status: "posted",
        }),
        cubbyRow({
          id: "tx-pending-other-merchant",
          shortcode: "FTX-PM33",
          amountMinor: 900n,
          merchant: "Bookshop",
          rawDescription: "BOOKSHOP",
          status: "pending",
        }),
        cubbyRow({
          id: "tx-pending-match",
          shortcode: "FTX-PM44",
          amountMinor: 1200n,
          merchant: "Synthetic Grocer",
          status: "pending",
        }),
      ],
    });
    expect(out.ambiguous).toHaveLength(2);
    expect(out.ambiguous[0]?.candidateShortcodes).toEqual(["FTX-PS22"]);
    expect(out.ambiguous[1]?.candidateShortcodes).toEqual(["FTX-PM33"]);
    expect(out.pendingHolds).toHaveLength(1);
    expect(out.pendingHolds[0]?.matchedTransactionShortcode).toBe("FTX-PM44");
  });

  it("does not let an unrelated posted row suppress pending tie ambiguity for another merchant", () => {
    const out = diffStatementTransactions({
      accountKind: "credit_card",
      signMode: "auto",
      rows: [
        {
          date: "2026-12-10",
          description: "PENDING BAKERY",
          amount: 5.0,
          pending: true,
        },
        {
          date: "2026-12-10",
          description: "HARDWARE STORE",
          amount: 5.0,
          pending: false,
        },
      ],
      cubbyRows: [
        cubbyRow({
          id: "tx-bak-1",
          shortcode: "FTX-BK22",
          amountMinor: 500n,
          merchant: "Pending Bakery",
          rawDescription: "PENDING BAKERY",
          status: "pending",
        }),
        cubbyRow({
          id: "tx-bak-2",
          shortcode: "FTX-BK33",
          amountMinor: 500n,
          merchant: "Pending Bakery",
          rawDescription: "PENDING BAKERY",
          status: "pending",
        }),
        cubbyRow({
          id: "tx-hw-1",
          shortcode: "FTX-HW44",
          amountMinor: 500n,
          merchant: "Hardware Store",
          rawDescription: "HARDWARE STORE",
          status: "posted",
        }),
      ],
    });
    expect(out.matched).toHaveLength(1);
    expect(out.matched[0]?.matchedTransactionShortcode).toBe("FTX-HW44");
    expect(out.pendingHolds).toHaveLength(0);
    expect(out.ambiguous).toHaveLength(1);
    expect(out.ambiguous[0]?.candidateShortcodes).toEqual([
      "FTX-BK22",
      "FTX-BK33",
    ]);
  });

  it("matches mirrored duplicate charges cleanly even when an unrelated merchant shares the same date and amount", () => {
    const out = diffStatementTransactions({
      accountKind: "credit_card",
      signMode: "auto",
      rows: [
        {
          date: "2026-12-10",
          description: "SYNTHETIC CAFE",
          amount: 5.0,
          pending: false,
        },
        {
          date: "2026-12-10",
          description: "SYNTHETIC CAFE",
          amount: 5.0,
          pending: false,
        },
        {
          date: "2026-12-10",
          description: "HARDWARE STORE",
          amount: 5.0,
          pending: false,
        },
      ],
      cubbyRows: [
        cubbyRow({
          id: "tx-cafe-1",
          shortcode: "FTX-CF22",
          amountMinor: 500n,
          merchant: "Synthetic Cafe",
          rawDescription: "SYNTHETIC CAFE",
          status: "posted",
        }),
        cubbyRow({
          id: "tx-cafe-2",
          shortcode: "FTX-CF33",
          amountMinor: 500n,
          merchant: "Synthetic Cafe",
          rawDescription: "SYNTHETIC CAFE",
          status: "posted",
        }),
        cubbyRow({
          id: "tx-hw-1",
          shortcode: "FTX-HW44",
          amountMinor: 500n,
          merchant: "Hardware Store",
          rawDescription: "HARDWARE STORE",
          status: "posted",
        }),
      ],
    });
    expect(out.matched).toHaveLength(3);
    expect(out.ambiguous).toHaveLength(0);
    expect(
      new Set(out.matched.map((m) => m.matchedTransactionShortcode)),
    ).toEqual(new Set(["FTX-CF22", "FTX-CF33", "FTX-HW44"]));
  });

  it("preserves a stronger opposite-status candidate conflict instead of silently matching a weaker compatible row", () => {
    const out = diffStatementTransactions({
      accountKind: "credit_card",
      signMode: "auto",
      rows: [
        {
          date: "2026-12-10",
          description: "SYNTHETIC GROCER",
          amount: 42.0,
          pending: false,
        },
      ],
      cubbyRows: [
        cubbyRow({
          id: "tx-exact-pending",
          shortcode: "FTX-PD22",
          amountMinor: 4200n,
          transactionDate: "2026-12-10",
          postedDate: null,
          merchant: "Synthetic Grocer",
          rawDescription: "SYNTHETIC GROCER",
          status: "pending",
        }),
        cubbyRow({
          id: "tx-weak-posted",
          shortcode: "FTX-WK33",
          amountMinor: 4200n,
          transactionDate: "2026-12-05",
          postedDate: "2026-12-05",
          merchant: null,
          rawDescription: null,
          status: "posted",
        }),
      ],
    });
    expect(out.matched).toHaveLength(0);
    expect(out.ambiguous).toHaveLength(1);
    expect(out.ambiguous[0]?.note).toContain("pending");
    expect(out.ambiguous[0]?.candidateShortcodes).toContain("FTX-PD22");
  });
});
