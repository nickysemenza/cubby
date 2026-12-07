type SettlementRow = {
  id: string;
  transactionId: string;
  purchaseId: string;
  amountMinor: bigint;
  deletedAt: Date | null;
};

/**
 * A refund leg another bank scope booked answers for itself: order payment
 * evidence proves the charges that paid an order, never the refunds that
 * reverse it. Only a leg this order scope does not own qualifies.
 */
export function refundLegElsewhere(
  row: Pick<SettlementRow, "transactionId" | "amountMinor">,
  transactions: readonly { id: string; kind: string }[],
  ownedHere: boolean,
) {
  return (
    !ownedHere &&
    row.amountMinor < 0n &&
    transactions.some(
      (transaction) =>
        transaction.id === row.transactionId && transaction.kind === "refund",
    )
  );
}

/**
 * Live settlement on the Purchase that neither current order payment
 * evidence, a member's allocation, the adopted statement charge, nor its own
 * refund scope explains.
 */
export function unexplainedSettlements(input: {
  purchaseId: string;
  allocations: readonly SettlementRow[];
  transactions: readonly { id: string; kind: string }[];
  /** Transactions current payment evidence or a member allocation explains. */
  explained: ReadonlySet<string>;
  /** The statement charge this scope adopted, if any. */
  adoptedId?: string;
  ownedHere: (allocationId: string) => boolean;
}) {
  return input.allocations.filter(
    (row) =>
      !row.deletedAt &&
      row.purchaseId === input.purchaseId &&
      row.id !== input.adoptedId &&
      !input.explained.has(row.transactionId) &&
      !refundLegElsewhere(row, input.transactions, input.ownedHere(row.id)),
  );
}

/**
 * A member correcting recorded spending, by an Expense they entered or a
 * field decision on a recorded Expense, answers a contradicting source
 * themselves: the source keeps its review question but never refuses the
 * edit.
 */
export function memberCorrectsRecordedSpending(
  manualEntries: readonly {
    table: string;
    baseline?: boolean;
    fact?: string;
  }[],
  decidedRecordedExpense: boolean,
) {
  return (
    decidedRecordedExpense ||
    manualEntries.some(
      (entry) => entry.table === "Expense" && !entry.baseline && !!entry.fact,
    )
  );
}
