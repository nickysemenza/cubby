import { isRefundPairedLine } from "./refund-paired";

export type CapacityRead = {
  lines: readonly {
    costMinor: bigint | null;
    lineKind: string;
    future: boolean;
    economicRole: string;
    bookingTransactionCode: string | null;
  }[];
  settlements: readonly {
    transactionId: string;
    transactionCode: string;
    amountMinor: bigint;
    transactionAmountMinor: bigint;
    allocatedMinor: bigint;
    deleted: boolean;
    accountDeleted: boolean;
    status: string;
    ledgerTransferId: string | null;
    kind: string;
  }[];
};
/** The capacity graph's allocations as refund-pair evidence. */
export function capacityRefundPairs(graph: Pick<CapacityRead, "settlements">) {
  return graph.settlements.map((entry) => ({
    transactionCode: entry.transactionCode,
    amountMinor: entry.amountMinor,
    live: !entry.deleted && !entry.accountDeleted && entry.status !== "void",
  }));
}
const sign = (value: bigint) => (value < 0n ? -1 : value > 0n ? 1 : 0);

function isInvalidLinkedSettlement(
  entry: CapacityRead["settlements"][number],
): boolean {
  return (
    entry.deleted ||
    entry.accountDeleted ||
    ["void", "expected"].includes(entry.status) ||
    entry.ledgerTransferId !== null ||
    entry.amountMinor === 0n ||
    !["purchase", "fee", "refund", "income"].includes(entry.kind) ||
    entry.allocatedMinor !== entry.transactionAmountMinor ||
    sign(entry.amountMinor) !== sign(entry.transactionAmountMinor)
  );
}

/** Reads: all live incurred vendor Expense costs/roles and every linked allocation's transaction/account validity, total allocations and reimbursement provenance. */
export function availableSpendingMinor(
  graph: CapacityRead | undefined,
  amountMinor: bigint,
  currentId?: string,
) {
  if (!graph) return null;
  const lines = graph.lines.filter(
    (line) => !line.future && line.economicRole === "vendor",
  );
  if (
    !lines.length ||
    lines.some(
      (line) => line.costMinor === null || line.lineKind === "unclassified",
    )
  )
    return null;
  const pairs = capacityRefundPairs(graph);
  const matching = lines.filter((line) => {
    if (line.costMinor === null) return false;
    const refundPaired = isRefundPairedLine(line, pairs);
    return amountMinor < 0n
      ? refundPaired || (line.costMinor < 0n && line.lineKind === "principal")
      : !refundPaired &&
          (line.costMinor >= 0n || line.lineKind !== "principal");
  });
  const reimbursements = new Set(
    graph.lines
      .filter((line) => line.economicRole === "reimbursement")
      .map((line) => line.bookingTransactionCode),
  );
  const linked = graph.settlements.filter(
    (entry) => entry.transactionId !== currentId,
  );
  // Validate every linked settlement before filtering out income,
  // reimbursement, or opposite-sign slices so void/expected/deleted/broken
  // splits never masquerade as remaining capacity.
  if (linked.some(isInvalidLinkedSettlement)) return null;
  const other = linked.filter(
    (entry) =>
      entry.kind !== "income" &&
      !reimbursements.has(entry.transactionCode) &&
      sign(entry.amountMinor) === sign(amountMinor),
  );
  return (
    matching.reduce((sum, line) => sum + (line.costMinor ?? 0n), 0n) -
    other.reduce((sum, entry) => sum + entry.amountMinor, 0n)
  );
}

export type AuthoritativeCapacityGraph = {
  lines: readonly (CapacityRead["lines"][number] & {
    offsetsExpenseId: string | null;
  })[];
  settlements: CapacityRead["settlements"];
};

export type AuthoritativeOrderCapacity = {
  orderTotalMinor: number;
  settledMinor: number;
  remainingCapacityMinor: number;
};

/**
 * Authoritative remaining positive settlement capacity for an itemized order
 * Purchase. Reuses `availableSpendingMinor` (live incurred vendor Expense
 * costs, refusing unpriced/unclassified lines and invalid/expected/void/split
 * settlements) and refuses cancellation offsets and unsupported refund/income
 * graphs. Never trusts `statedTotalMinor` over incurred Expense costs.
 */
export function computeAuthoritativeOrderCapacity(
  graph: AuthoritativeCapacityGraph,
): AuthoritativeOrderCapacity | null {
  if (graph.lines.some((line) => line.offsetsExpenseId !== null)) {
    return null;
  }
  const vendorLines = graph.lines.filter(
    (line) => !line.future && line.economicRole === "vendor",
  );
  if (
    vendorLines.length === 0 ||
    vendorLines.some(
      (line) =>
        line.costMinor === null ||
        line.lineKind === "unclassified" ||
        (line.costMinor < 0n && line.lineKind === "principal"),
    )
  ) {
    return null;
  }
  const pairs = capacityRefundPairs(graph);
  if (vendorLines.some((line) => isRefundPairedLine(line, pairs))) {
    return null;
  }
  if (
    graph.settlements.some(
      (entry) =>
        isInvalidLinkedSettlement(entry) ||
        entry.amountMinor <= 0n ||
        entry.kind === "refund" ||
        entry.kind === "income",
    )
  ) {
    return null;
  }

  const remaining = availableSpendingMinor(graph, 1n);
  if (remaining === null || remaining <= 0n) return null;

  const incurredTotal = vendorLines.reduce(
    (sum, line) => sum + (line.costMinor ?? 0n),
    0n,
  );
  if (incurredTotal <= 0n) return null;

  const settled = incurredTotal - remaining;
  if (settled < 0n) return null;

  return {
    orderTotalMinor: Number(incurredTotal),
    settledMinor: Number(settled),
    remainingCapacityMinor: Number(remaining),
  };
}
