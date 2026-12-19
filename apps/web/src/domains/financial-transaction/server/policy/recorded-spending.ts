import {
  classifyPurchaseExpenseSides,
  type PurchaseExpenseSide,
} from "./expense-side";

export type CapacityRead = {
  purchaseDate?: string | null;
  statedTotalMinor?: bigint | null;
  sourceCurrency?: string | null;
  sourceStatedTotalMinor?: number | null;
  lines: readonly {
    costMinor: bigint | null;
    lineKind: string;
    future: boolean;
    economicRole: string;
    bookingTransactionCode: string | null;
    bookingTransactionKind?: string | null;
    date?: string | null;
    sourceCurrency?: string | null;
    sourceCostMinor?: number | null;
    claimDates?: readonly string[];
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

function classifyCapacityLines(graph: CapacityRead) {
  const liveBookingKind = new Map<string, string>();
  for (const entry of graph.settlements) {
    if (!entry.deleted && !entry.accountDeleted && entry.status !== "void") {
      liveBookingKind.set(entry.transactionCode, entry.kind);
    }
  }
  const actualLines = graph.lines.filter((line) => !line.future);
  const adapted = actualLines.map((line) => ({
    line,
    economicRole: line.economicRole,
    lineKind: line.lineKind,
    date: line.date ?? null,
    costMinor: line.costMinor,
    sourceCurrency: line.sourceCurrency ?? null,
    sourceCostMinor: line.sourceCostMinor ?? null,
    bookingTransactionCode: line.bookingTransactionCode,
    bookingTransactionKind:
      line.bookingTransactionKind ??
      (line.bookingTransactionCode
        ? (liveBookingKind.get(line.bookingTransactionCode) ?? null)
        : null),
    claimDates: line.claimDates,
  }));
  const rawSides = classifyPurchaseExpenseSides({
    purchase: {
      date: graph.purchaseDate ?? null,
      statedTotalMinor: graph.statedTotalMinor ?? null,
      sourceCurrency: graph.sourceCurrency ?? null,
      sourceStatedTotalMinor: graph.sourceStatedTotalMinor ?? null,
    },
    expenses: adapted,
    allocations: graph.settlements.map((entry) => ({
      transactionCode: entry.transactionCode,
      transactionKind: entry.kind,
      amountMinor: entry.amountMinor,
      live: !entry.deleted && !entry.accountDeleted && entry.status !== "void",
    })),
  });
  const byLine = new Map<CapacityRead["lines"][number], PurchaseExpenseSide>();
  for (const entry of adapted) {
    let side = rawSides.get(entry) ?? "out_of_scope";
    // When dates are absent on `CapacityRead`, an unbooked negative principal
    // line is still a returned-item credit rather than a receipt discount.
    if (
      side === "charge" &&
      entry.bookingTransactionCode === null &&
      entry.costMinor !== null &&
      entry.costMinor < 0n &&
      entry.lineKind === "principal"
    ) {
      side = "refund";
    }
    byLine.set(entry.line, side);
  }
  return byLine;
}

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
  const sides = classifyCapacityLines(graph);
  const targetSide: PurchaseExpenseSide =
    amountMinor < 0n ? "refund" : "charge";
  const matching = lines.filter(
    (line) => line.costMinor !== null && sides.get(line) === targetSide,
  );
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
      (line) => line.costMinor === null || line.lineKind === "unclassified",
    )
  ) {
    return null;
  }
  const sides = classifyCapacityLines(graph);
  if (vendorLines.some((line) => sides.get(line) !== "charge")) {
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
