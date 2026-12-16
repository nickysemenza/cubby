import { describe, expect, it } from "vite-plus/test";

import { bookingAction } from "./booking-action";
import {
  availableSpendingMinor,
  capacityRefundPairs,
  type CapacityRead,
} from "./recorded-spending";
import { isRefundPairedLine } from "./refund-paired";

const settlement = (
  transactionCode: string,
  amountMinor: bigint,
  overrides: Partial<CapacityRead["settlements"][number]> = {},
): CapacityRead["settlements"][number] => ({
  transactionId: `tx-${transactionCode}`,
  transactionCode,
  amountMinor,
  transactionAmountMinor: amountMinor,
  allocatedMinor: amountMinor,
  deleted: false,
  accountDeleted: false,
  status: "posted",
  ledgerTransferId: null,
  kind: amountMinor < 0n ? "refund" : "purchase",
  ...overrides,
});

const line = (
  costMinor: bigint,
  lineKind: string,
  bookingTransactionCode: string | null = null,
) => ({
  costMinor,
  lineKind,
  future: false,
  economicRole: "vendor",
  bookingTransactionCode,
});

// Synthetic split order: $100.00 gross, $40.00 gift card, $60.00 card, and a
// $20.00 gift card refund booked against it.
const receiptFirst: CapacityRead = {
  lines: [
    line(10_000n, "principal"),
    line(-2_000n, "other_adjustment", "FTX-REFUND"),
  ],
  settlements: [
    settlement("FTX-GIFT", 4_000n),
    settlement("FTX-REFUND", -2_000n),
  ],
};
const statementFirst: CapacityRead = {
  lines: [line(10_000n, "principal"), line(-2_000n, "principal", "FTX-REFUND")],
  settlements: receiptFirst.settlements,
};

const decide = (graph: CapacityRead, amountMinor: bigint, settled: bigint) => {
  const pairs = capacityRefundPairs(graph);
  return bookingAction({
    economicRole: "vendor",
    transactionAmountMinor: amountMinor,
    expenses: graph.lines.map((entry) => ({
      ...entry,
      carriedElsewhere: false,
      refundPaired: isRefundPairedLine(entry, pairs),
    })),
    previouslySettledMinor: settled,
  });
};

describe("refund-paired Expense lines", () => {
  it("pairs a credit line with its own live, equal refund allocation, whatever its line kind", () => {
    const pairs = capacityRefundPairs(receiptFirst);
    expect(isRefundPairedLine(receiptFirst.lines[1]!, pairs)).toBe(true);
    expect(isRefundPairedLine(statementFirst.lines[1]!, pairs)).toBe(true);
    expect(
      isRefundPairedLine(line(-1_500n, "principal", "FTX-REFUND"), pairs),
    ).toBe(false);
    expect(isRefundPairedLine(line(-2_000n, "discount"), pairs)).toBe(false);
    const voided = capacityRefundPairs({
      settlements: [settlement("FTX-REFUND", -2_000n, { status: "void" })],
    });
    expect(isRefundPairedLine(receiptFirst.lines[1]!, voided)).toBe(false);
  });

  it("lets the card leg of a refunded split order link at the order's gross, from either arrival order", () => {
    for (const graph of [receiptFirst, statementFirst]) {
      expect(decide(graph, 6_000n, 4_000n)).toMatchObject({
        kind: "ready",
        action: "link_existing",
        existingBookedMinor: 10_000n,
        remainingBookedMinor: 6_000n,
      });
      expect(availableSpendingMinor(graph, 6_000n)).toBe(6_000n);
    }
  });

  it("counts the booked refund as credit capacity, so a second credit books its own aggregate", () => {
    for (const graph of [receiptFirst, statementFirst]) {
      expect(decide(graph, -500n, -2_000n)).toMatchObject({
        kind: "ready",
        action: "create_aggregate",
        existingBookedMinor: -2_000n,
        remainingBookedMinor: 0n,
      });
      expect(availableSpendingMinor(graph, -500n)).toBe(0n);
    }
  });

  it("keeps an unpaired negative adjustment in the charge's capacity", () => {
    const graph: CapacityRead = {
      lines: [line(10_000n, "principal"), line(-1_000n, "other_adjustment")],
      settlements: [],
    };
    expect(decide(graph, 9_000n, 0n)).toMatchObject({
      action: "link_existing",
      existingBookedMinor: 9_000n,
    });
  });
});
