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
 *
 * A scope that explains one leg of a split settlement leaves the other legs
 * to the scopes that booked them (a second shipment's charge, a second wire,
 * another passenger's fare, friends' reimbursements) when the Purchase's
 * charges together settle exactly the accepted order total. Order payment
 * evidence never proves a friend's income reimbursement, so one qualifies
 * even when this scope owns it (legacy migration seeded such keys). A charge
 * this scope owns, or any other negative leg, still needs its own evidence.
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
  /** The accepted order's printed total, when it has one. */
  orderTotalMinor?: bigint | null;
}) {
  const live = input.allocations.filter(
    (row) => !row.deletedAt && row.purchaseId === input.purchaseId,
  );
  const explainedHere = (row: SettlementRow) =>
    row.id === input.adoptedId || input.explained.has(row.transactionId);
  const unexplained = live.filter(
    (row) =>
      !explainedHere(row) &&
      !refundLegElsewhere(row, input.transactions, input.ownedHere(row.id)),
  );
  const kind = (row: SettlementRow) =>
    input.transactions.find(
      (transaction) => transaction.id === row.transactionId,
    )?.kind;
  const siblingLegs =
    unexplained.length > 0 &&
    input.orderTotalMinor != null &&
    live.some(explainedHere) &&
    unexplained.every(
      (row) =>
        (row.amountMinor < 0n && kind(row) === "income") ||
        (!input.ownedHere(row.id) && row.amountMinor > 0n),
    ) &&
    live
      .filter((row) => row.amountMinor > 0n)
      .reduce((sum, row) => sum + row.amountMinor, 0n) ===
      input.orderTotalMinor;
  return siblingLegs ? [] : unexplained;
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
