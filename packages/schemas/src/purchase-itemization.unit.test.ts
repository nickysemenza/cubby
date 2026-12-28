import { describe, expect, it } from "vite-plus/test";

import { itemizePurchaseRequest } from "./purchase-itemization";

const baseOrder = {
  orderId: "SYN-1001",
  orderedAt: "2026-02-03",
  currency: "USD",
  total: 20,
  subtotal: 18,
  lines: [
    { title: "Pine mug", quantity: 1, unitPrice: null, amount: 11 },
    { title: "Oak tray", quantity: 1, unitPrice: null, amount: 7 },
  ],
  charges: [{ kind: "tax" as const, label: "Sales tax", amount: 2 }],
  payments: [],
  refunds: [],
  tenderNotes: [],
  tender: "not_printed" as const,
  confidence: "high" as const,
  warnings: [],
};

describe("itemizePurchaseRequest multi-email validation", () => {
  it("accepts 2 to 12 distinct emailShortcodes with a purchaseShortcode", () => {
    const parsed = itemizePurchaseRequest.safeParse({
      requestKey: "multi-mail-1",
      purchaseShortcode: "PUR-4K7M",
      emailShortcodes: ["EML-44444", "EML-55555"],
      order: baseOrder,
    });
    expect(parsed.success).toBe(true);

    const twelve = [
      "EML-2222A",
      "EML-2222B",
      "EML-2222C",
      "EML-2222D",
      "EML-2222E",
      "EML-2222F",
      "EML-2222G",
      "EML-2222H",
      "EML-2222J",
      "EML-2222K",
      "EML-2222M",
      "EML-2222N",
    ];
    expect(
      itemizePurchaseRequest.safeParse({
        requestKey: "multi-mail-12",
        purchaseShortcode: "PUR-4K7M",
        emailShortcodes: twelve,
        order: baseOrder,
      }).success,
    ).toBe(true);

    expect(
      itemizePurchaseRequest.safeParse({
        requestKey: "multi-mail-13",
        purchaseShortcode: "PUR-4K7M",
        emailShortcodes: [...twelve, "EML-2222P"],
        order: baseOrder,
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate, single, combined, or purchase-less emailShortcodes", () => {
    expect(
      itemizePurchaseRequest.safeParse({
        requestKey: "multi-dup",
        purchaseShortcode: "PUR-4K7M",
        emailShortcodes: ["EML-44444", "EML-44444"],
        order: baseOrder,
      }).success,
    ).toBe(false);

    expect(
      itemizePurchaseRequest.safeParse({
        requestKey: "multi-one",
        purchaseShortcode: "PUR-4K7M",
        emailShortcodes: ["EML-44444"],
        order: baseOrder,
      }).success,
    ).toBe(false);

    expect(
      itemizePurchaseRequest.safeParse({
        requestKey: "multi-both",
        purchaseShortcode: "PUR-4K7M",
        emailShortcode: "EML-44444",
        emailShortcodes: ["EML-44444", "EML-55555"],
        order: baseOrder,
      }).success,
    ).toBe(false);

    expect(
      itemizePurchaseRequest.safeParse({
        requestKey: "multi-page-and-mails",
        purchaseShortcode: "PUR-4K7M",
        pageRef: "page:1",
        emailShortcodes: ["EML-44444", "EML-55555"],
        order: baseOrder,
      }).success,
    ).toBe(false);

    expect(
      itemizePurchaseRequest.safeParse({
        requestKey: "multi-no-purchase",
        emailShortcodes: ["EML-44444", "EML-55555"],
        order: baseOrder,
      }).success,
    ).toBe(false);
  });
});

/** The bytes a claim's digest is made of. */
const claimBytes = (options: object) =>
  JSON.stringify(
    itemizePurchaseRequest.shape.order.parse({
      orderId: "TEST-1001",
      orderedAt: "2026-02-03",
      currency: "USD",
      total: 20,
      lines: [{ title: "Crew tee", ...options, quantity: 1, amount: 20 }],
      payments: [],
      tender: "not_printed",
      confidence: "high",
    }),
  );

it("gives a claim without a color or size the bytes it had before them", () => {
  const omitted = claimBytes({});
  expect(omitted).not.toMatch(/color|size/u);
  expect(claimBytes({ color: null, size: null })).toBe(omitted);
  expect(claimBytes({ color: undefined })).toBe(omitted);
});

it("gives one claim to a color and size spaced differently", () => {
  const spaced = claimBytes({ color: " Navy \n blue ", size: "US  10" });
  expect(spaced).toBe(claimBytes({ color: "Navy blue", size: "US 10" }));
  expect(spaced).not.toBe(claimBytes({}));
});
