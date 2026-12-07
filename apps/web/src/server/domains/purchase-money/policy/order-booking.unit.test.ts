/** Synthetic receipts: a ready capture with parsed lines and no printed
 * order date books on its Email's arrival day instead of holding forever. */
import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it } from "vitest";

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
