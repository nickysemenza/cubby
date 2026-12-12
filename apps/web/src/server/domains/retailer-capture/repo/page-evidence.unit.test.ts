import { pageEvidenceSubmission } from "@cubby/schemas/retailer-intake";
import { describe, expect, it } from "vite-plus/test";

// All orders, products and amounts are synthetic.
describe("pageEvidenceSubmission", () => {
  const orderId = "111-0000000-0000001";
  const accepts = (...items: unknown[]) =>
    pageEvidenceSubmission.safeParse({ version: 1, items }).success;
  const product = { kind: "product", orderId, asin: "B000000001", title: "W" };
  const giftCard = {
    kind: "gift_card",
    orderId,
    reference: "spend-1",
    amount: -10,
    occurredAt: "2026-01-16",
  };

  it("accepts each order-linked kind", () => {
    expect(
      accepts(
        {
          ...product,
          brand: "Synthetic Co",
          model: "SW-1",
          imageUrl: "https://m.media-amazon.com/images/I/synthetic.jpg",
        },
        {
          kind: "shipment",
          orderId,
          tracking: "TBA000000000001",
          status: "delayed",
        },
        {
          kind: "return",
          orderId,
          reference: "return-1",
          status: "received",
          amount: 4.5,
        },
        giftCard,
        { ...giftCard, reference: "credit-1", amount: 2 },
      ),
    ).toBe(true);
  });

  it("refuses unbounded, unlinked or unlisted content", () => {
    expect(accepts()).toBe(false);
    expect(accepts(...Array.from({ length: 51 }, () => product))).toBe(false);
    const refused = [
      { ...product, orderId: "SYN-1" },
      { ...product, orderId: undefined },
      { ...product, asin: "b000000001" },
      { ...product, title: "W".repeat(501) },
      { ...product, title: "Line\nbreak" },
      { ...product, cookie: "session=synthetic" },
      { ...product, imageUrl: "https://example.test/images/I/synthetic.jpg" },
      {
        ...product,
        imageUrl: "https://m.media-amazon.com/images/I/synthetic.jpg?t=1",
      },
      { ...product, kind: "page" },
      { kind: "shipment", orderId, tracking: "TBA 1", status: "shipped" },
      { kind: "shipment", orderId, tracking: "TBA000001", status: "lost" },
      { kind: "return", orderId, reference: "r", status: "started" },
      {
        kind: "return",
        orderId,
        reference: "return-1",
        status: "refunded",
        amount: -4,
      },
      { ...giftCard, amount: 0 },
      { ...giftCard, amount: 10.001 },
      { ...giftCard, amount: -1000001 },
      { ...giftCard, occurredAt: "2026-01-16T00:00:00Z" },
    ];
    expect(refused.filter((item) => accepts(item))).toEqual([]);
  });
});
