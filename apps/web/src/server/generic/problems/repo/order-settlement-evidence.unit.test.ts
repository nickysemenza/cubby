import { describe, expect, it } from "vite-plus/test";

import {
  collectProtectedExpenseIds,
  summarizeTransactionAllocations,
  toCapacityLineInputs,
  toCapacitySettlementInput,
} from "./order-settlement-evidence";

describe("order-settlement-evidence", () => {
  it("summarizes allocation counts and totals per transaction", () => {
    const stats = summarizeTransactionAllocations([
      { transactionId: "tx-1", amountMinor: 1200n },
      { transactionId: "tx-2", amountMinor: 500n },
      { transactionId: "tx-1", amountMinor: 800n },
    ]);

    expect(stats.get("tx-1")).toEqual({ count: 2, totalMinor: 2000n });
    expect(stats.get("tx-2")).toEqual({ count: 1, totalMinor: 500n });
    expect(stats.size).toBe(2);
  });

  it("maps linked and missing transactions into capacity settlement inputs", () => {
    const txById = new Map([
      [
        "tx-1",
        {
          shortcode: "FTX-AA22",
          accountId: "acc-1",
          amount: 2500n,
          deletedAt: null,
          status: "posted",
          ledgerTransferId: null,
          kind: "purchase",
          transactionDate: "2026-08-10",
          postedDate: "2026-08-11",
        },
      ],
      [
        "tx-2",
        {
          shortcode: "FTX-BB22",
          accountId: "acc-deleted",
          amount: 1000n,
          deletedAt: new Date("2026-08-12T00:00:00Z"),
          status: "posted",
          ledgerTransferId: null,
          kind: "purchase",
          transactionDate: null,
          postedDate: "2026-08-11",
        },
      ],
    ]);
    const accountDeletedById = new Map([
      ["acc-1", false],
      ["acc-deleted", true],
    ]);
    const allocStats = summarizeTransactionAllocations([
      { transactionId: "tx-1", amountMinor: 2500n },
    ]);

    expect(
      toCapacitySettlementInput(
        { transactionId: "tx-1", amountMinor: 2500n },
        txById,
        accountDeletedById,
        allocStats,
      ),
    ).toEqual({
      transactionId: "tx-1",
      transactionCode: "FTX-AA22",
      amountMinor: 2500n,
      transactionAmountMinor: 2500n,
      allocatedMinor: 2500n,
      deleted: false,
      accountDeleted: false,
      status: "posted",
      ledgerTransferId: null,
      kind: "purchase",
      date: "2026-08-10",
    });

    expect(
      toCapacitySettlementInput(
        { transactionId: "tx-2", amountMinor: 1000n },
        txById,
        accountDeletedById,
        allocStats,
      ),
    ).toMatchObject({
      deleted: true,
      accountDeleted: true,
      date: "2026-08-11",
    });

    expect(
      toCapacitySettlementInput(
        { transactionId: "tx-missing", amountMinor: 400n },
        txById,
        accountDeletedById,
        allocStats,
      ),
    ).toEqual({
      transactionId: "tx-missing",
      transactionCode: "",
      amountMinor: 400n,
      transactionAmountMinor: 0n,
      allocatedMinor: 0n,
      deleted: true,
      accountDeleted: true,
      status: "void",
      ledgerTransferId: null,
      kind: "other",
      date: null,
    });
  });

  it("maps expenses with claim dates into capacity line inputs", () => {
    const claimDates = new Map<string, readonly string[]>([
      ["exp-2", ["2026-08-15"]],
    ]);
    const lines = toCapacityLineInputs(
      [
        {
          id: "exp-1",
          cost: 3200n,
          lineKind: "principal",
          future: false,
          economicRole: "vendor",
          bookingTransactionCode: null,
          date: "2026-08-10",
          sourceCurrency: "USD",
          sourceCostMinor: 3200,
          offsetsExpenseId: null,
        },
        {
          id: "exp-2",
          cost: -500n,
          lineKind: "discount",
          future: false,
          economicRole: "vendor",
          bookingTransactionCode: "FTX-AA22",
          date: "2026-08-12",
          sourceCurrency: null,
          sourceCostMinor: null,
          offsetsExpenseId: "exp-1",
        },
      ],
      claimDates,
    );

    expect(lines).toEqual([
      {
        costMinor: 3200n,
        lineKind: "principal",
        future: false,
        economicRole: "vendor",
        bookingTransactionCode: null,
        date: "2026-08-10",
        sourceCurrency: "USD",
        sourceCostMinor: 3200,
        claimDates: [],
        offsetsExpenseId: null,
      },
      {
        costMinor: -500n,
        lineKind: "discount",
        future: false,
        economicRole: "vendor",
        bookingTransactionCode: "FTX-AA22",
        date: "2026-08-12",
        sourceCurrency: null,
        sourceCostMinor: null,
        claimDates: ["2026-08-15"],
        offsetsExpenseId: "exp-1",
      },
    ]);
  });

  it("collects protected expense IDs from audit rows, expense decisions, and non-null claims", () => {
    const protectedIds = collectProtectedExpenseIds(
      [{ entityId: "exp-audit" }],
      [
        { subject: "expense:exp-decision" },
        { subject: "purchase:pur-ignored" },
      ],
      [{ id: "exp-claim" }, { id: null }],
    );

    expect([...protectedIds].toSorted()).toEqual([
      "exp-audit",
      "exp-claim",
      "exp-decision",
    ]);
  });
});
