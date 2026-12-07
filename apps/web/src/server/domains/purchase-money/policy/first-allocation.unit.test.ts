import { describe, expect, it } from "vitest";

import {
  firstAllocationBooking,
  firstAllocationReadBack,
  type FirstAllocationCharge,
} from "./first-allocation";

const CHARGE = "00000000-0000-4000-8000-0000000000c1";
const PURCHASE = "00000000-0000-4000-8000-0000000000a1";
const EXPENSE = "00000000-0000-4000-8000-0000000000e1";
const ALLOCATION = "00000000-0000-4000-8000-0000000000f1";

const charge: FirstAllocationCharge = {
  id: CHARGE,
  amountMinor: 4_500n,
  accountId: "00000000-0000-4000-8000-0000000000b1",
  kind: "purchase",
  status: "posted",
  transactionDate: "2026-08-03",
  postedDate: "2026-08-04",
  ledgerTransferId: null,
  deleted: false,
};

/** A synthetic first booking of the charge, as purchaseEvent proposes it. */
function proposed(
  options: { cost?: bigint; amount?: bigint; transactionId?: string } = {},
) {
  return [
    {
      table: "Purchase",
      id: PURCHASE,
      values: { vendorId: "synthetic-vendor", date: "2026-08-03" },
    },
    {
      table: "Expense",
      id: EXPENSE,
      values: { purchaseId: PURCHASE, cost: options.cost ?? 4_500n },
    },
    {
      table: "FinancialTransactionAllocation",
      id: ALLOCATION,
      values: {
        transactionId: options.transactionId ?? CHARGE,
        purchaseId: PURCHASE,
        amountMinor: options.amount ?? 4_500n,
        confirmsMerchant: true,
      },
    },
  ];
}

const readBack = (rows: ReturnType<typeof proposed>) => {
  const booking = firstAllocationBooking(rows);
  return booking && firstAllocationReadBack(charge, booking);
};

describe("conserved first allocation of a posted charge", () => {
  it("reads back the charge it settles exactly", () => {
    expect(readBack(proposed())).toEqual({
      charge: [
        CHARGE,
        "4500",
        charge.accountId,
        "purchase",
        "posted",
        "2026-08-03",
        "2026-08-04",
      ],
      purchase: PURCHASE,
      expenses: [EXPENSE],
      allocations: [ALLOCATION],
      settled: "4500",
    });
  });

  it("reads back the stored rows equal to the proposed ones", () => {
    expect(
      firstAllocationReadBack(charge, {
        purchases: [{ id: PURCHASE, statedTotal: null, deleted: false }],
        expenses: [{ id: EXPENSE, purchaseId: PURCHASE, cost: 4_500n }],
        allocations: [
          {
            id: ALLOCATION,
            transactionId: CHARGE,
            purchaseId: PURCHASE,
            amountMinor: 4_500n,
          },
        ],
      }),
    ).toEqual(readBack(proposed()));
  });

  it("refuses an allocation or a spend that differs from the charge", () => {
    expect(readBack(proposed({ amount: 4_000n }))).toBeNull();
    expect(readBack(proposed({ cost: 4_000n }))).toBeNull();
    expect(
      readBack([
        ...proposed({ amount: 2_250n }),
        {
          table: "FinancialTransactionAllocation",
          id: "00000000-0000-4000-8000-0000000000f2",
          values: {
            transactionId: CHARGE,
            purchaseId: "00000000-0000-4000-8000-0000000000a2",
            amountMinor: 2_250n,
            confirmsMerchant: true,
          },
        },
      ]),
    ).toBeNull();
  });

  it("refuses another charge, account change or a charge that is not posted", () => {
    expect(
      readBack(
        proposed({ transactionId: "00000000-0000-4000-8000-0000000000c2" }),
      ),
    ).toBeNull();
    const booking = firstAllocationBooking(proposed())!;
    for (const changed of [
      { ...charge, status: "pending" },
      { ...charge, deleted: true },
      { ...charge, ledgerTransferId: "00000000-0000-4000-8000-0000000000d1" },
    ])
      expect(firstAllocationReadBack(changed, booking)).toBeNull();
    expect(
      firstAllocationReadBack(
        { ...charge, accountId: "00000000-0000-4000-8000-0000000000b2" },
        booking,
      ),
    ).not.toEqual(readBack(proposed()));
  });

  it("refuses a stated total, a deleted or second Purchase", () => {
    const booking = firstAllocationBooking(proposed())!;
    const [purchase] = booking.purchases;
    expect(
      firstAllocationReadBack(charge, {
        ...booking,
        purchases: [{ ...purchase!, statedTotal: 5_000n }],
      }),
    ).toBeNull();
    expect(
      firstAllocationReadBack(charge, {
        ...booking,
        purchases: [{ ...purchase!, deleted: true }],
      }),
    ).toBeNull();
    expect(
      firstAllocationReadBack(charge, {
        ...booking,
        purchases: [
          purchase!,
          { ...purchase!, id: "00000000-0000-4000-8000-0000000000a2" },
        ],
      }),
    ).toBeNull();
  });

  it("refuses rows outside the charge's Purchase, Expenses and allocations", () => {
    expect(
      firstAllocationBooking([
        ...proposed(),
        {
          table: "Vendor",
          id: "synthetic-vendor",
          values: { name: "Synthetic" },
        },
      ]),
    ).toBeNull();
    expect(
      firstAllocationBooking([
        ...proposed(),
        {
          table: "ExpenseAttribution",
          id: "00000000-0000-4000-8000-0000000000e9",
          values: { expenseId: "00000000-0000-4000-8000-0000000000e2" },
        },
      ]),
    ).toBeNull();
    expect(
      firstAllocationBooking([
        ...proposed(),
        {
          table: "ExpenseAttribution",
          id: "00000000-0000-4000-8000-0000000000e9",
          values: { expenseId: EXPENSE, role: "beneficiary", weight: 1 },
        },
      ]),
    ).not.toBeNull();
  });
});
