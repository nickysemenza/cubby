import type { ImportExtractionOutcome } from "@cubby/schemas/purchase-import";
import type { PageEvidence } from "@cubby/schemas/retailer-intake";
import { describe, expect, it } from "vite-plus/test";

import { assessGap, type GapInputs } from "./history-gaps";

// All orders, products and amounts are synthetic.
describe("assessGap", () => {
  const orderId = "111-0000000-0000001";
  const CARD = "B000000001";
  const LINE = "B000000002";
  // SAFETY: only the fields the gap rules read; the stored shape is wider.
  const receipt = (giftCard = 0) =>
    ({
      status: "ready",
      candidate: {
        orderedAt: "2026-01-15",
        printedGrandTotal: 30,
        lines: [{ productUrl: "https://www.amazon.com/dp/" + LINE }],
        payments: giftCard
          ? [{ tender: "stored_value", amount: giftCard }]
          : [],
      },
    }) as unknown as ImportExtractionOutcome;
  const gap = (input: Partial<GapInputs> = {}) =>
    assessGap({
      order: {
        orderId,
        kind: "Amazon",
        orderedAt: "2026-01-15",
        total: 30,
        products: [CARD],
      },
      receipt: receipt(),
      refunds: [],
      giftHold: null,
      accepted: [],
      held: [],
      described: new Set(),
      delivered: false,
      returnRecorded: false,
      ...input,
    });
  const product = (asin: string, title = "Synthetic Widget"): PageEvidence => ({
    kind: "product",
    orderId,
    asin,
    title,
  });
  const shipment = (status: "in_transit" | "delivered"): PageEvidence => ({
    kind: "shipment",
    orderId,
    tracking: "TBA000000000001",
    status,
  });
  const back = (status: "started" | "refunded", amount?: number) =>
    ({
      kind: "return",
      orderId,
      reference: "return-1",
      status,
      ...(amount ? { amount } : {}),
    }) satisfies PageEvidence;
  const gift = (reference: string, amount: number): PageEvidence => ({
    kind: "gift_card",
    orderId,
    reference,
    amount,
    occurredAt: "2026-01-16",
  });
  const refund = (hold: string | null = null) => ({
    reference: "refund-1",
    amount: 5,
    creditedAt: "2026-01-16",
    hold,
  });

  it("wants card and receipt products until a page or the linked Product covers them", () => {
    expect(gap()).toEqual({
      orderId,
      products: [CARD, LINE],
      shipment: true,
      return: false,
      gift_card: false,
      review: false,
    });
    expect(
      gap({ accepted: [product(CARD)], described: new Set([LINE]) }).products,
    ).toEqual([CARD]);
    expect(
      gap({
        accepted: [
          {
            kind: "product",
            orderId,
            asin: CARD,
            title: "Example",
            brand: "Farm",
            imageUrl: "https://m.media-amazon.com/images/I/example.jpg",
          },
        ],
      }).products,
    ).toEqual([LINE]);
    expect(gap({ returnPackage: true }).return).toBe(true);
    // A read kept aside before the card named its product is wanted again.
    expect(gap({ held: [product(CARD)] })).toMatchObject({
      products: [CARD, LINE],
      review: false,
    });
  });

  it("wants tracking until delivery and skips confirmed deliveries", () => {
    expect(gap({ delivered: true }).shipment).toBe(false);
    expect(gap({ accepted: [shipment("in_transit")] }).shipment).toBe(true);
    expect(
      gap({ accepted: [shipment("in_transit")], delivered: true }).shipment,
    ).toBe(false);
    expect(gap({ accepted: [shipment("delivered")] }).shipment).toBe(false);
    expect(
      gap({
        accepted: [shipment("delivered")],
        held: [shipment("in_transit")],
      }),
    ).toMatchObject({ shipment: false, review: true });
  });

  it("wants a return page only for a return the card shows and nothing records", () => {
    const order = {
      orderId,
      kind: "Amazon" as const,
      orderedAt: "2026-01-15",
      total: 30,
      products: [CARD],
      returnStatus: "started" as const,
    };
    expect(gap().return).toBe(false);
    expect(gap({ order }).return).toBe(true);
    expect(gap({ order, returnRecorded: true }).return).toBe(false);
    expect(gap({ order, accepted: [back("started")] }).return).toBe(true);
    expect(gap({ order, accepted: [back("refunded", 5)] }).return).toBe(false);
    // A refund above the printed total stays held for the member.
    expect(gap({ order, held: [back("refunded", 31)] })).toMatchObject({
      return: true,
      review: true,
    });
  });

  it("wants gift card activity only for receipt tender and refunds not yet verified", () => {
    expect(gap({ receipt: receipt(10) }).gift_card).toBe(true);
    expect(
      gap({ receipt: receipt(10), accepted: [gift("spend-1", -10)] }).gift_card,
    ).toBe(false);
    // The receipt changed after the spend was verified.
    expect(
      gap({ receipt: receipt(12), accepted: [gift("spend-1", -10)] }).gift_card,
    ).toBe(true);
    expect(gap({ refunds: [refund()] }).gift_card).toBe(true);
    expect(
      gap({ refunds: [refund()], accepted: [gift("refund-1", 5)] }),
    ).toMatchObject({ gift_card: false, review: false });
    // Activity read before the receipt printed its tender now verifies.
    expect(
      gap({ receipt: receipt(10), held: [gift("spend-1", -10)] }),
    ).toMatchObject({ gift_card: true, review: false });
    expect(gap({ held: [gift("spend-1", -10)] })).toMatchObject({
      gift_card: false,
      review: true,
    });
    expect(gap({ refunds: [refund("invalid_refund")] }).review).toBe(true);
    expect(gap({ giftHold: "no_stored_value_account" }).review).toBe(true);
  });
});
