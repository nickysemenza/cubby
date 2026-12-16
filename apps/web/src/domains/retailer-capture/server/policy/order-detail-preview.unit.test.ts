import { expect, it } from "vite-plus/test";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";

import { verifiedOrderPreview } from "./order-detail-preview";
const evidence = {
  date: "January 5, 2031",
  orderNumber: "123-1234567-1234567",
  summary: [
    "Item(s) Subtotal: $4.00",
    "Estimated tax to be collected: $0.25",
    "Grand Total: $4.25",
  ],
  status: ["Delivered"],
  items: [{ price: "$4.00", quantity: "", asin: "SYN0000001" }],
};
const order: BrowserExtractedOrder = {
  orderId: evidence.orderNumber,
  orderedAt: null,
  merchantName: null,
  currency: "USD",
  total: 4.25,
  subtotal: 4,
  lines: [
    {
      title: "SYN0000001",
      unitPrice: 4,
      quantity: 1,
      amount: 4,
      unit: null,
      sku: null,
      sourceBlockIds: [],
      productLinkId: null,
      imageId: null,
    },
  ],
  charges: [{ kind: "tax", label: "Tax", amount: 0.25 }],
  payments: [],
  refunds: [],
  tender: "not_printed",
  tenderNotes: [],
  warnings: [],
  confidence: "high",
};
it("requires the AI reading to agree with the original order, line, tax and total", () => {
  expect(verifiedOrderPreview(evidence, order)).toMatchObject({
    totalMinor: 425,
    taxMinor: 25,
    lines: [{ asin: "SYN0000001", unitMinor: 400 }],
  });
  expect(
    verifiedOrderPreview(
      { ...evidence, summary: [...evidence.summary, "Refund: $1.00"] },
      order,
    ),
  ).toBeUndefined();
  for (const change of [
    { orderId: "123-1234567-1234568" },
    { total: 4.26 },
    { warnings: ["refund"] },
    { lines: order.lines.map((line) => ({ ...line, title: "Other" })) },
  ])
    expect(
      verifiedOrderPreview(evidence, { ...order, ...change }),
    ).toBeUndefined();
  expect(
    verifiedOrderPreview(
      { ...evidence, summary: evidence.summary.slice(1) },
      order,
    ),
  ).toBeUndefined();
});

it("reuses the counted line rule when the page prints only unit price and quantity", () => {
  expect(
    verifiedOrderPreview(
      {
        ...evidence,
        items: evidence.items.map((x) => ({
          ...x,
          quantity: "2",
          price: "$2.00",
        })),
      },
      {
        ...order,
        lines: order.lines.map((l) => ({
          ...l,
          quantity: 2,
          unitPrice: 2,
          amount: null,
        })),
      },
    ),
  ).toMatchObject({ lines: [{ quantity: 2, unitMinor: 200 }] });
});
