import {
  classifyPurchaseExpenseSides,
  type PurchaseExpenseSide,
  type PurchaseExpenseSideAllocationInput,
  type PurchaseExpenseSidePurchaseInput,
} from "./expense-side";
import { isRefundPairedLine } from "./refund-paired";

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
    date?: string | null;
  }[];
};

type CapacityLine = CapacityRead["lines"][number];

/** Purchase facts that apply when the graph omits its own. */
export type CapacityPurchaseFallback =
  Required<PurchaseExpenseSidePurchaseInput>;

const NO_PURCHASE_FALLBACK: CapacityPurchaseFallback = {
  date: null,
  statedTotalMinor: null,
  sourceCurrency: null,
  sourceStatedTotalMinor: null,
};

const isLiveSettlement = (entry: CapacityRead["settlements"][number]) =>
  !entry.deleted && !entry.accountDeleted && entry.status !== "void";

/** The capacity graph's allocations as refund-pair evidence. */
export function capacityRefundPairs(graph: Pick<CapacityRead, "settlements">) {
  return graph.settlements.map((entry) => ({
    transactionCode: entry.transactionCode,
    amountMinor: entry.amountMinor,
    live: isLiveSettlement(entry),
  }));
}
const sign = (value: bigint) => (value < 0n ? -1 : value > 0n ? 1 : 0);

/** The graph's Purchase and allocations, and each line with its live booking kind. */
function capacitySideInput<L extends CapacityLine>(
  graph: CapacityRead,
  fallback: CapacityPurchaseFallback,
  lines: readonly L[],
) {
  const allocations: PurchaseExpenseSideAllocationInput[] =
    graph.settlements.map((entry) => ({
      transactionCode: entry.transactionCode,
      transactionKind: entry.kind,
      amountMinor: entry.amountMinor,
      live: isLiveSettlement(entry),
    }));
  const liveBookingKind = new Map(
    graph.settlements
      .filter(isLiveSettlement)
      .map((entry) => [entry.transactionCode, entry.kind]),
  );
  return {
    purchase: {
      date: graph.purchaseDate ?? fallback.date,
      statedTotalMinor: graph.statedTotalMinor ?? fallback.statedTotalMinor,
      sourceCurrency: graph.sourceCurrency ?? fallback.sourceCurrency,
      sourceStatedTotalMinor:
        graph.sourceStatedTotalMinor ?? fallback.sourceStatedTotalMinor,
    },
    allocations,
    expenses: lines.map((line) => ({
      ...line,
      date: line.date ?? null,
      bookingTransactionKind:
        line.bookingTransactionKind ??
        (line.bookingTransactionCode
          ? (liveBookingKind.get(line.bookingTransactionCode) ?? null)
          : null),
    })),
  };
}

/** Each incurred line's charge or refund side; planned (`future`) lines have none. */
export function classifyCapacityLines(
  graph: CapacityRead,
  fallback: CapacityPurchaseFallback,
): Map<CapacityLine, PurchaseExpenseSide> {
  const lines = graph.lines.filter((line) => !line.future);
  const input = capacitySideInput(graph, fallback, lines);
  const sides = classifyPurchaseExpenseSides(input);
  return new Map(
    lines.map((line, index) => [
      line,
      sides.get(input.expenses[index]!) ?? "out_of_scope",
    ]),
  );
}

/**
 * The graph as `bookingAction` facts. `lines` is separate because a caller may
 * have re-read them, and only it knows which costs another line carries.
 */
export function capacityBookingFacts(
  graph: CapacityRead,
  fallback: CapacityPurchaseFallback,
  lines: readonly (CapacityLine & { carriedElsewhere: boolean })[],
) {
  const input = capacitySideInput(graph, fallback, lines);
  const refundPairs = capacityRefundPairs(graph);
  return {
    ...input,
    expenses: input.expenses.map((line) => ({
      ...line,
      refundPaired: isRefundPairedLine(line, refundPairs),
    })),
  };
}

export function isInvalidLinkedSettlement(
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

function classifyIncurredVendorLines<TLine extends CapacityLine>(
  graph: Omit<CapacityRead, "lines"> & { lines: readonly TLine[] },
): { lines: TLine[]; sides: Map<CapacityLine, PurchaseExpenseSide> } | null {
  const lines = graph.lines.filter(
    (line) => !line.future && line.economicRole === "vendor",
  );
  if (
    !lines.length ||
    lines.some(
      (line) => line.costMinor === null || line.lineKind === "unclassified",
    )
  ) {
    return null;
  }
  return {
    lines,
    sides: classifyCapacityLines(graph, NO_PURCHASE_FALLBACK),
  };
}

function availableSpendingMinorFromClassified(
  graph: CapacityRead,
  lines: readonly CapacityLine[],
  sides: ReadonlyMap<CapacityLine, PurchaseExpenseSide>,
  amountMinor: bigint,
  currentId?: string,
) {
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

/** Reads: all live incurred vendor Expense costs/roles and every linked allocation's transaction/account validity, total allocations and reimbursement provenance. */
export function availableSpendingMinor(
  graph: CapacityRead | undefined,
  amountMinor: bigint,
  currentId?: string,
) {
  if (!graph) return null;
  const classified = classifyIncurredVendorLines(graph);
  if (!classified) return null;
  return availableSpendingMinorFromClassified(
    graph,
    classified.lines,
    classified.sides,
    amountMinor,
    currentId,
  );
}

export type AuthoritativeCapacityGraph = Omit<CapacityRead, "lines"> & {
  lines: readonly (CapacityLine & { offsetsExpenseId: string | null })[];
};

type AuthoritativeOrderCapacity = {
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
  const classified = classifyIncurredVendorLines(graph);
  if (!classified) return null;
  const { lines: vendorLines, sides } = classified;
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

  const remaining = availableSpendingMinorFromClassified(
    graph,
    vendorLines,
    sides,
    1n,
  );
  if (remaining === null || remaining <= 0n) return null;

  const incurredTotal = vendorLines.reduce(
    (sum, line) => sum + (line.costMinor ?? 0n),
    0n,
  );
  const settled = incurredTotal - remaining;

  return {
    orderTotalMinor: Number(incurredTotal),
    settledMinor: Number(settled),
    remainingCapacityMinor: Number(remaining),
  };
}
