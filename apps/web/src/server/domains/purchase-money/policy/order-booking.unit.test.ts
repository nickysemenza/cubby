/** Synthetic receipts: a ready capture with parsed lines and no printed
 * order date books on its Email's arrival day instead of holding forever. */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vite-plus/test";

import { householdLocalDate } from "~/lib/household-date";
import {
  orderBookingInput,
  orderDateFallsBackToReceipt,
} from "~/server/domains/purchase-money/policy/order-booking";

type Observation = Parameters<typeof orderBookingInput>[0];
type Event =
  | "confirmation"
  | "shipped"
  | "delivered"
  | "other"
  | "refunded"
  | "cancelled";

const receivedAt = new Date("2026-03-14T19:30:00.000Z");
const observation = (
  sourceEvent: Event | undefined,
  options: { orderedAt?: string | null; lines?: number } = {},
): Observation =>
  fromPartial<Observation>({
    id: "obs-synthetic",
    productBindings: [],
    extraction: {
      status: "ready",
      candidate: {
        orderId: "SYN-1001",
        orderedAt: options.orderedAt ?? null,
        merchant: "Synthetic Grocer",
        currency: "USD",
        printedGrandTotal: 12.5,
        lines: Array.from({ length: options.lines ?? 2 }, (_, index) => ({
          title: `Item ${index}`,
          amount: index === 0 ? 10 : 2.5,
          lineKind: "principal" as const,
          quantity: 1,
        })),
        payments: [],
        ...(sourceEvent ? { sourceEvent } : {}),
      },
    },
  });

describe("orderDateFallsBackToReceipt", () => {
  it.each([
    [undefined, true],
    ["confirmation", true],
    ["delivered", true],
    ["other", true],
    ["shipped", false],
    ["refunded", false],
    ["cancelled", false],
  ] as const)("%s → %s", (event, expected) => {
    expect(orderDateFallsBackToReceipt(observation(event).extraction)).toBe(
      expected,
    );
  });

  it("needs parsed lines outside a confirmation", () => {
    expect(
      orderDateFallsBackToReceipt(
        observation("delivered", { lines: 0 }).extraction,
      ),
    ).toBe(false);
  });
});

describe("orderBookingInput receipt-date fallback", () => {
  it("books a dateless delivered receipt on its Email's household day", () => {
    const booking = orderBookingInput(observation("delivered"), {
      purchaseDate: null,
      receivedAt,
    });
    expect(booking.date).toBe(householdLocalDate(receivedAt));
    expect(booking.dateFromReceipt).toBe(true);
    expect(booking.policy.semanticPlan.writeBlockReason).toBeNull();
    expect(booking.policy.writesLines).toBe(true);
  });

  it("prefers the existing Purchase date over the receipt time", () => {
    const booking = orderBookingInput(observation("other"), {
      purchaseDate: "2026-03-10",
      receivedAt,
    });
    expect(booking.date).toBe("2026-03-10");
    expect(booking.dateFromReceipt).toBe(false);
  });

  it("keeps an explicit printed order date", () => {
    const booking = orderBookingInput(
      observation("delivered", { orderedAt: "2026-03-01" }),
      { purchaseDate: null, receivedAt },
    );
    expect(booking.date).toBe("2026-03-01");
    expect(booking.dateFromReceipt).toBe(false);
  });

  it("still holds a dateless refund on missing_date", () => {
    const booking = orderBookingInput(observation("refunded"), {
      purchaseDate: null,
      receivedAt,
    });
    expect(booking.date).toBeNull();
    expect(booking.policy.semanticPlan.writeBlockReason).toBe("missing_date");
  });

  it("holds without a retained Email", () => {
    const booking = orderBookingInput(observation("delivered"), {
      purchaseDate: null,
      receivedAt: null,
    });
    expect(booking.date).toBeNull();
    expect(booking.policy.semanticPlan.writeBlockReason).toBe("missing_date");
  });
});

describe("orderBookingInput source currency", () => {
  const foreign = (
    currency: string,
    lines: { amount: number }[],
    printedGrandTotal: number,
    extra: Record<string, unknown> = {},
  ): Observation =>
    fromPartial<Observation>({
      id: "obs-synthetic-foreign",
      productBindings: [],
      extraction: {
        status: "ready",
        ...extra,
        candidate: {
          orderId: "SYN-2002",
          orderedAt: "2026-04-02",
          merchant: "Synthetic Atelier",
          currency,
          printedGrandTotal,
          lines: lines.map((line, index) => ({
            title: `Item ${index}`,
            amount: line.amount,
            lineKind: "principal" as const,
            quantity: 1,
          })),
          payments: [],
        },
      },
    });
  const context = { purchaseDate: null, receivedAt };

  it("books a priced EUR order in its source currency with no USD yet", () => {
    const booking = orderBookingInput(
      foreign("EUR", [{ amount: 400 }, { amount: 163.5 }], 563.5),
      context,
    );
    expect(booking.policy.semanticPlan.writeBlockReason).toBeNull();
    expect(booking.policy.foreignPriced).toBe(true);
    expect(booking.policy.writesLines).toBe(true);
    expect(booking.sourceCurrency).toBe("EUR");
    expect(booking.sourceStatedTotalMinor).toBe(56_350);
    expect(booking.totalMinor).toBeNull();
    expect(booking.lines.map((line) => line.sourceCostMinor)).toEqual([
      40_000, 16_350,
    ]);
    expect(booking.lines.map((line) => line.amountMinor)).toEqual([null, null]);
  });

  it("books a retailer capture flagged foreign_currency once it is fully priced", () => {
    const booking = orderBookingInput(
      foreign("JPY", [{ amount: 9800 }, { amount: 3000 }], 12_800, {
        status: "needs_review",
        reason: "foreign_currency",
        detail: "Retailer capture uses non-USD currency JPY.",
      }),
      context,
    );
    expect(booking.policy.semanticPlan.writeBlockReason).toBeNull();
    expect(booking.sourceStatedTotalMinor).toBe(12_800);
    expect(booking.lines.map((line) => line.sourceCostMinor)).toEqual([
      9_800, 3_000,
    ]);
  });

  it("keeps a USD receipt in USD", () => {
    const booking = orderBookingInput(
      foreign("USD", [{ amount: 48.2 }, { amount: 1.8 }], 50),
      context,
    );
    expect(booking.policy.foreignPriced).toBe(false);
    expect(booking.sourceCurrency).toBeNull();
    expect(booking.totalMinor).toBe(5_000n);
    expect(booking.lines.map((line) => line.sourceCostMinor)).toEqual([
      null,
      null,
    ]);
  });

  it("leaves an unrecognized currency unpriced and blocked", () => {
    const booking = orderBookingInput(
      foreign("UGC", [{ amount: 10 }], 10),
      context,
    );
    expect(booking.policy.semanticPlan.writeBlockReason).toBe(
      "foreign_currency",
    );
    expect(booking.policy.foreignPriced).toBe(false);
    expect(booking.policy.unpricedForeign).toBe(true);
    expect(booking.sourceCurrency).toBeNull();
    expect(booking.lines[0]?.sourceCostMinor).toBeNull();
  });
});
