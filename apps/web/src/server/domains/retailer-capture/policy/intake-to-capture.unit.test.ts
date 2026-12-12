import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import {
  isRetailerOrderPage,
  vendorMatchesRetailer,
  type RetailerIntakeOrder,
} from "@cubby/schemas/retailer-intake";
import { describe, expect, it } from "vite-plus/test";

import {
  connectionCode,
  mintCaptureToken,
  parseConnectionCode,
  presentedCaptureToken,
} from "./capture-token";
import {
  captureInputFromIntake,
  previewInputFromIntake,
  verifiedReceiptSubmission,
} from "./intake-to-capture";

const target = {
  vendorShortcode: parseShortcodeFor("vendor", "VEN-AAAA"),
  vendorName: "Example Retailer",
  vendorAccountShortcode: parseShortcodeFor("vendorAccount", "VACCT-AAAA"),
};

const syntheticOrder = {
  retailer: "amazon",
  orderId: "111-0000000-0000001",
  pageUrl:
    "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001",
  orderedAt: "2026-01-15",
  currency: "usd",
  grandTotal: 26.47,
  lines: [
    {
      title: "Synthetic Widget, 2-pack",
      quantity: 2,
      amount: 19.98,
      productUrl: "https://www.amazon.com/dp/B000000001",
      imageUrl: "https://m.media-amazon.com/images/I/widget.jpg",
      seller: "Example Seller",
    },
  ],
  charges: [
    { kind: "shipping", label: "Shipping & Handling", amount: 5.99 },
    { kind: "discount", label: "Promotion Applied", amount: -1.0 },
    { kind: "tax", label: "Estimated tax", amount: 1.5 },
  ],
  extractorVersion: "amazon-1",
};

const submission = (order: Record<string, unknown> = syntheticOrder) =>
  verifiedReceiptSubmission.safeParse({
    version: 1,
    client: "chrome_extension",
    order,
  });

describe("retailer intake contract", () => {
  it("accepts balanced in-store weights only on the store receipt route", () => {
    const weighted = {
      ...syntheticOrder,
      lines: [
        { title: "Synthetic produce", quantity: 0.5, unit: "lb", amount: 2.5 },
      ],
      charges: [],
      grandTotal: 2.5,
    };
    const receipt = {
      ...weighted,
      pageUrl: weighted.pageUrl.replace("/gp/your-account/", "/fopo/"),
    };
    expect(submission(receipt).success).toBe(true);
    expect(submission(weighted).success).toBe(false);
    expect(submission({ ...receipt, grandTotal: 2.51 }).success).toBe(false);
    expect(
      submission({
        ...receipt,
        lines: [{ title: "Synthetic produce", quantity: 0.5, amount: 2.5 }],
      }).success,
    ).toBe(false);
  });
  it("accepts order facts and normalizes currency", () => {
    const parsed = submission();
    expect(parsed.success).toBe(true);
    expect(parsed.data?.order.currency).toBe("USD");
  });

  it.each([
    ["a search page", "https://www.amazon.com/s?k=widget"],
    ["a product page", "https://www.amazon.com/dp/B000000001"],
    ["another host", "https://smile.amazon.com/gp/your-account/order-details"],
    ["plain http", "http://www.amazon.com/gp/your-account/order-details"],
    [
      "a lookalike host",
      "https://www.amazon.com.example.test/gp/your-account/order-details",
    ],
  ])("refuses %s as the page", (_label, pageUrl) => {
    expect(submission({ ...syntheticOrder, pageUrl }).success).toBe(false);
  });

  it("rejects tracked, mismatched and non-retailer URLs", () => {
    for (const suffix of ["&ref=tracking", "#fragment", "2"])
      expect(
        submission({
          ...syntheticOrder,
          pageUrl: syntheticOrder.pageUrl + suffix,
        }).success,
      ).toBe(false);
    for (const imageUrl of [
      "https://example.test/photo",
      "https://m.media-amazon.com/images/I/item.jpg?signature=value",
    ])
      expect(
        submission({
          ...syntheticOrder,
          lines: [{ ...syntheticOrder.lines[0], imageUrl }],
        }).success,
      ).toBe(false);
  });
  it("refuses anything beyond allowlisted facts", () => {
    expect(
      submission({ ...syntheticOrder, cookies: "session-id=x" }).success,
    ).toBe(false);
    expect(
      submission({ ...syntheticOrder, html: "<html></html>" }).success,
    ).toBe(false);
    expect(
      verifiedReceiptSubmission.safeParse({
        version: 1,
        client: "chrome_extension",
        order: syntheticOrder,
        targetPurchaseId: "PUR-AAAA",
      }).success,
    ).toBe(false);
  });

  it("refuses product links with query strings and bad order numbers", () => {
    expect(
      submission({
        ...syntheticOrder,
        lines: [
          {
            ...syntheticOrder.lines[0],
            productUrl: "https://www.amazon.com/dp/B000000001?ref=x",
          },
        ],
      }).success,
    ).toBe(false);
    expect(submission({ ...syntheticOrder, orderId: "12345" }).success).toBe(
      false,
    );
  });

  it("recognizes only order details pages", () => {
    expect(
      isRetailerOrderPage(
        "amazon",
        "https://www.amazon.com/your-orders/order-details?orderID=1",
      ),
    ).toBe(true);
    expect(
      isRetailerOrderPage(
        "amazon",
        "https://www.amazon.com/your-orders/orders",
      ),
    ).toBe(false);
  });

  it("proves a Vendor is the retailer only by a recorded domain", () => {
    expect(
      vendorMatchesRetailer("amazon", {
        website: "https://www.amazon.com",
        browserDomains: [],
      }),
    ).toBe(true);
    expect(
      vendorMatchesRetailer("amazon", {
        website: null,
        browserDomains: ["amazon.com"],
      }),
    ).toBe(true);
    expect(
      vendorMatchesRetailer("amazon", { website: null, browserDomains: [] }),
    ).toBe(false);
    expect(
      vendorMatchesRetailer("amazon", {
        website: "https://notamazon.com",
        browserDomains: [],
      }),
    ).toBe(false);
  });
});

describe("captureInputFromIntake", () => {
  const order = submission().data!.order as RetailerIntakeOrder;

  it("files only order facts under the bound account", () => {
    const input = captureInputFromIntake(order, target);
    const [captured] = input.orders;
    expect(input.runId).toBeUndefined();
    expect(captured).toMatchObject({
      vendorId: "VEN-AAAA",
      vendorAccountId: "VACCT-AAAA",
      source: { externalKey: "amazon:111-0000000-0000001" },
      orderId: "111-0000000-0000001",
      orderedAt: "2026-01-15",
      printedGrandTotal: 26.47,
      payments: [],
    });
    expect(captured?.targetPurchaseId).toBeUndefined();
    expect(captured?.defaultProjectId).toBeUndefined();
    expect(captured?.productResolutions).toBeUndefined();
    expect(captured?.source.checksum).toBeUndefined();
  });

  it("keeps charges as their own lines so lines sum to the total", () => {
    const lines = captureInputFromIntake(order, target).orders[0]!.lines;
    expect(lines.map((line) => line.lineKind)).toEqual([
      "principal",
      "shipping",
      "discount",
      "tax",
    ]);
    const cents = lines.reduce(
      (sum, line) => sum + Math.round((line.amount ?? 0) * 100),
      0,
    );
    expect(cents).toBe(2647);
  });

  it("previews the same order identity", () => {
    expect(previewInputFromIntake(order, target).orders[0]).toMatchObject({
      vendorId: "VEN-AAAA",
      vendorAccountId: "VACCT-AAAA",
      orderId: "111-0000000-0000001",
      externalKey: "amazon:111-0000000-0000001",
      totalAmount: 26.47,
    });
  });
});

describe("capture token", () => {
  it("round-trips a connection code and reads only its own scheme", () => {
    const token = mintCaptureToken();
    const code = connectionCode("https://cubby.example.test", token);
    expect(parseConnectionCode(code)).toEqual({
      origin: "https://cubby.example.test",
      token,
    });
    expect(parseConnectionCode(`${code}.extra`)).toBeNull();
    expect(
      presentedCaptureToken(
        new Headers({ authorization: `CubbyCapture ${token}` }),
      ),
    ).toBe(token);
    expect(
      presentedCaptureToken(new Headers({ authorization: `Bearer ${token}` })),
    ).toBeNull();
  });
});

it("preserves gross price, tender, and independent refund identity", () => {
  const refund = {
    reference: "refund-1",
    amount: 3.21,
    creditedAt: "2026-01-19",
  };
  const order = {
    ...syntheticOrder,
    grandTotal: 6.47,
    giftCardApplied: 20,
    giftCardRefunds: [refund],
  };
  const parsed = submission(order);
  if (!parsed.success) throw parsed.error;
  expect(
    captureInputFromIntake(parsed.data.order, target).orders[0],
  ).toMatchObject({
    printedGrandTotal: 26.47,
    payments: [
      { tender: "stored_value", amount: 20 },
      { tender: "unknown", amount: 6.47 },
    ],
  });
  expect(submission({ ...order, giftCardApplied: 20.01 }).success).toBe(false);
  expect(
    submission({ ...order, giftCardRefunds: [refund, refund] }).success,
  ).toBe(false);
  expect(
    submission({ ...order, grandTotal: 0, giftCardApplied: 26.47 }).success,
  ).toBe(true);
});

it("rejects an older reader's gift-card discount", () => {
  expect(
    submission({
      ...syntheticOrder,
      grandTotal: 0,
      charges: [
        ...syntheticOrder.charges,
        { kind: "discount", label: "Gift Card Amount", amount: -26.47 },
      ],
    }).success,
  ).toBe(false);
});
