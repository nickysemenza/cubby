import { expect, it } from "vite-plus/test";

import {
  corroboratesOrderId,
  linksNameAnotherOrder,
  mailLinkTargets,
} from "./mail-order-proof";
const id = "SYN-1001";
const body = "Reference · SYN-1001";
const original = {
  preheader: "Your purchase SYN-1001 is confirmed",
  bodyText: body,
};
it("verifies a contiguous citation without interpreting a vendor label", () => {
  expect(corroboratesOrderId(id, "Reference ·\nSYN-1001", original, [])).toBe(
    true,
  );
  expect(corroboratesOrderId(id, id, original, [])).toBe(true);
});
it("holds missing, unrelated, split, truncated or conflicting citations", () => {
  for (const quote of [
    null,
    "Reference",
    "Reference: SYN-1001",
    "SYN-100",
    "SYN-1001 extra",
  ]) {
    expect(corroboratesOrderId(id, quote, original, [])).toBe(false);
  }
  for (const content of [
    { ...original, preheader: null, snippet: body },
    { ...original, preheader: id + "-B" },
    { ...original, bodyText: null },
    { ...original, bodyText: body + "-B and unrelated " + id },
    { ...original, bodyText: "Reference · ASYN-1001" },
  ])
    expect(corroboratesOrderId(id, body, content, [])).toBe(false);
});
it("keeps observed and recognizable tracking numbers out of order identity", () => {
  expect(
    corroboratesOrderId(id, id, original, [
      { number: "SYN1001", carrier: null },
    ]),
  ).toBe(false);
  const ups = "1Z999AA10000000001";
  expect(
    corroboratesOrderId(ups, ups, { preheader: ups, bodyText: ups }, []),
  ).toBe(false);
});

it("derives targets from live links, unique sender orders and parcel evidence only", () => {
  const order = {
    id: "a",
    vendorId: "seller",
    orderId: "SYN-1001",
    basis: "order_id",
  };
  const known = {
    orderIds: ["#syn-1001"],
    senderVendor: { id: "seller" },
    purchases: [order],
    shipments: [{ purchaseId: "b" }, { purchaseId: "b" }],
    linkablePurchaseIds: ["stale"],
  };
  expect([...mailLinkTargets(["linked"], known)]).toEqual(["linked", "a", "b"]);
  expect([
    ...mailLinkTargets([], { ...known, senderVendor: null, shipments: [] }),
  ]).toEqual([]);
  expect([
    ...mailLinkTargets([], {
      ...known,
      purchases: [order, { ...order, id: "other" }],
      shipments: [...known.shipments, { purchaseId: "c" }],
    }),
  ]).toEqual([]);
  expect([
    ...mailLinkTargets([], {
      ...known,
      purchases: [
        { ...order, basis: "thread" },
        { ...order, vendorId: "another" },
      ],
      shipments: [],
    }),
  ]).toEqual([]);
});

it.each([
  ["https://shop.example/track?orderId=123-7654321-0000002", true],
  ["https://shop.example/your-orders/123-7654321-0000002", true],
  [
    "https://shop.example/r?U=https%3A%2F%2Fshop.example%2Ft%3ForderID%3D123-7654321-0000002%26p%3D0",
    true,
  ],
  [
    "https://shop.example/r?U=https%253A%252F%252Fshop.example%252Ft%253Forder_id%253D123-7654321-0000002",
    true,
  ],
  ["https://shop.example/track?orderId=123-7654321-0000001", false],
  ["https://shop.example/orders/2f9c1b7e4a", false],
  ["https://shop.example/order-history?ref_=123-7654321-0000002", false],
  ["https://shop.example/product?itemId=123-7654321-0000002", false],
])("reads another order's number from a link: %s", (href, expected) => {
  expect(linksNameAnotherOrder([{ href }], "123-7654321-0000001")).toBe(
    expected,
  );
});
