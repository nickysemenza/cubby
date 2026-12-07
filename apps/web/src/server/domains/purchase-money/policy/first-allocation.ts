import { z } from "zod";

/** The posted bank charge a first booking settles, as stored. */
export type FirstAllocationCharge = {
  id: string;
  amountMinor: bigint;
  accountId: string;
  kind: string;
  status: string;
  transactionDate: string | null;
  postedDate: string | null;
  ledgerTransferId: string | null;
  deleted: boolean;
};

/** A first booking's money rows: proposed before the writes, stored after them. */
export type FirstAllocationBooking = {
  purchases: { id: string; statedTotal: bigint | null; deleted: boolean }[];
  expenses: { id: string; purchaseId: string | null; cost: bigint | null }[];
  allocations: {
    id: string;
    transactionId: string;
    purchaseId: string | null;
    amountMinor: bigint;
  }[];
};

const id = z.string().transform((value) => value.toLowerCase());
const minor = z.union([
  z.bigint(),
  z.int().transform(BigInt),
  z
    .string()
    .regex(/^-?\d+$/u)
    .transform(BigInt),
]);
const purchaseValues = z.object({ statedTotal: minor.nullish() });
const expenseValues = z.object({
  purchaseId: id.nullish(),
  cost: minor.nullish(),
});
const attributionValues = z.object({ expenseId: id });
const allocationValues = z.object({
  transactionId: id,
  purchaseId: id.nullish(),
  amountMinor: minor,
});

/**
 * The proposed rows of a first booking, when they only write a charge's
 * Purchase, its Expenses and their beneficiary shares, and its bank
 * allocations. Null for a row of any other table (a new Vendor, say), a row
 * whose money it cannot read, or a share of an Expense the booking does not
 * create.
 */
export function firstAllocationBooking(
  rows: readonly { table: string; id: string; values: unknown }[],
): FirstAllocationBooking | null {
  const booking: FirstAllocationBooking = {
    purchases: [],
    expenses: [],
    allocations: [],
  };
  const shares: string[] = [];
  for (const row of rows) {
    const rowId = row.id.toLowerCase();
    switch (row.table) {
      case "Purchase": {
        const values = purchaseValues.safeParse(row.values);
        if (!values.success) return null;
        booking.purchases.push({
          id: rowId,
          statedTotal: values.data.statedTotal ?? null,
          deleted: false,
        });
        break;
      }
      case "Expense": {
        const values = expenseValues.safeParse(row.values);
        if (!values.success) return null;
        booking.expenses.push({
          id: rowId,
          purchaseId: values.data.purchaseId ?? null,
          cost: values.data.cost ?? null,
        });
        break;
      }
      case "ExpenseAttribution": {
        const values = attributionValues.safeParse(row.values);
        if (!values.success) return null;
        shares.push(values.data.expenseId);
        break;
      }
      case "FinancialTransactionAllocation": {
        const values = allocationValues.safeParse(row.values);
        if (!values.success) return null;
        booking.allocations.push({
          id: rowId,
          transactionId: values.data.transactionId,
          purchaseId: values.data.purchaseId ?? null,
          amountMinor: values.data.amountMinor,
        });
        break;
      }
      default:
        return null;
    }
  }
  const expenses = new Set(booking.expenses.map((row) => row.id));
  return shares.every((expenseId) => expenses.has(expenseId)) ? booking : null;
}

const sum = (values: readonly bigint[]) =>
  values.reduce((total, value) => total + value, 0n);

/**
 * The facts a conserved first booking of a posted charge preserves, or null
 * when it does not settle that charge exactly: one live Purchase whose stated
 * total, if any, is the charge amount; Expenses on that Purchase whose costs
 * sum to the charge amount; and bank allocations of this charge, all to that
 * Purchase, that sum to the charge amount. The charge stays a live, posted,
 * non-transfer movement on its account. Proposed and stored bookings read
 * back equal only when they are the same rows over the same unchanged charge.
 */
export function firstAllocationReadBack(
  charge: FirstAllocationCharge,
  booking: FirstAllocationBooking,
) {
  if (
    charge.deleted ||
    charge.status !== "posted" ||
    charge.ledgerTransferId !== null
  )
    return null;
  const [purchase, ...others] = booking.purchases;
  if (!purchase || others.length || purchase.deleted) return null;
  if (
    purchase.statedTotal !== null &&
    purchase.statedTotal !== charge.amountMinor
  )
    return null;
  if (
    !booking.expenses.length ||
    booking.expenses.some(
      (row) => row.purchaseId !== purchase.id || row.cost === null,
    )
  )
    return null;
  if (
    !booking.allocations.length ||
    booking.allocations.some(
      (row) =>
        row.transactionId !== charge.id || row.purchaseId !== purchase.id,
    )
  )
    return null;
  const spent = sum(booking.expenses.map((row) => row.cost ?? 0n));
  const settled = sum(booking.allocations.map((row) => row.amountMinor));
  if (spent !== charge.amountMinor || settled !== charge.amountMinor)
    return null;
  return {
    charge: [
      charge.id,
      charge.amountMinor.toString(),
      charge.accountId,
      charge.kind,
      charge.status,
      charge.transactionDate,
      charge.postedDate,
    ],
    purchase: purchase.id,
    expenses: booking.expenses.map((row) => row.id).sort(),
    allocations: booking.allocations.map((row) => row.id).sort(),
    settled: settled.toString(),
  };
}
