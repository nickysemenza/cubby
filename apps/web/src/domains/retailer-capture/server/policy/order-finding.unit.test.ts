import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { browserJsonLdSummary } from "@cubby/schemas/values/browser-order";
import { it, expect, vi } from "vite-plus/test";

import { captureWasm } from "~/server/wasm-capture";

import {
  bookingMatches,
  observedParcelOrders,
  supportsOrderFinding,
  reviewOrderFindings,
} from "./order-finding";

const source = "https://shop.example/orders/8341";
const order = { orderId: "SYN-12345" };
const detail: BrowserCommandObservation = {
  kind: "order",
  url: source,
  finalUrl: source,
  origin: "https://shop.example",
  title: "Order details",
  text: "Order #SYN-12345\nOrder date: 2026-01-14",
  headings: [],
  tables: [],
  links: [],
  images: [],
  identifiers: {},
  challenge: { detected: false },
  truncated: false,
  observedAt: "2026-01-20T00:00:00Z",
};
const history: BrowserCommandObservation = {
  ...detail,
  url: "https://shop.example/orders",
  kind: "order_list",
  text: "Order history\n#SYN-12345",
  finalUrl: "https://shop.example/orders",
  links: [{ ref: "l1", kind: "order", href: source, label: "Details" }],
  visibleOrders: [{ orderId: order.orderId, linkRef: "l1" }],
};

it("requires the exact order at the final URL or a unique observed row binding", () => {
  expect(supportsOrderFinding([history], source, order)).toBe(true);
  expect(supportsOrderFinding([detail], source, order)).toBe(true);
  for (const page of [
    { ...history, visibleOrders: [] },
    { ...history, text: "Order history" },
    { ...history, text: "Order #SYN-12345-2" },
    { ...history, visibleOrders: [{ orderId: "SYN-12345-2", linkRef: "l1" }] },
    { ...history, links: [...history.links, ...history.links] },
    { ...detail, finalUrl: history.finalUrl },
    { ...detail, text: "Order #SYN-12345-2" },
    { ...detail, text: detail.text + "\nOrder #SYN-77777" },
    { ...detail, challenge: { detected: true } },
  ])
    expect(supportsOrderFinding([page], source, order)).toBe(false);
  expect(
    supportsOrderFinding(
      [history, { ...detail, text: "Order #SYN-55555" }],
      source,
      order,
    ),
  ).toBe(false);
});
it("counts a page that names no order only where the caller vouches for it", () => {
  const unnamed = {
    ...detail,
    kind: "page" as const,
    text: "Transaction number\nSYN-12345",
  };
  const proves = (
    ...rest: [proof?: "complete_detail", isOwn?: () => boolean]
  ) => supportsOrderFinding([unnamed], source, order, ...rest);
  expect(proves()).toBe(false);
  expect(proves("complete_detail")).toBe(false);
  expect(proves("complete_detail", () => false)).toBe(false);
  expect(proves("complete_detail", () => true)).toBe(true);
});
it("requires a complete detail for automatic repair even with an exact history row", () => {
  const accepts = (...pages: BrowserCommandObservation[]) =>
    supportsOrderFinding(pages, source, order, "complete_detail");
  expect(accepts(history)).toBe(false);
  expect(accepts(history, { ...detail, truncated: true })).toBe(false);
  const loading = {
    ...detail,
    incomplete: {
      reason: "loading",
      retryable: true,
      textChars: 0,
      linkCount: 0,
    },
  };
  expect(accepts(history, loading)).toBe(false);
  expect(accepts(history, loading, detail)).toBe(true);
  expect(accepts(detail, { ...detail, text: "Order #OTHER-888" })).toBe(false);
});
it("requires a unique order date on the same detail when a date is supplied", () => {
  const dated = { ...order, orderDate: "2026-01-14" };
  expect(supportsOrderFinding([detail], source, dated)).toBe(true);
  expect(supportsOrderFinding([history], source, dated)).toBe(false);
  expect(
    supportsOrderFinding([detail], source, {
      ...order,
      orderDate: "2026-01-15",
    }),
  ).toBe(false);
  expect(
    supportsOrderFinding(
      [{ ...detail, text: detail.text.replace("Order date", "Delivery date") }],
      source,
      dated,
    ),
  ).toBe(false);
  expect(
    supportsOrderFinding(
      [{ ...detail, text: detail.text + "\nOrder date: 2026-01-15" }],
      source,
      dated,
    ),
  ).toBe(false);
});

it.each(["[{", "null", "false", '{"orderEvidenceIncomplete":true}'])(
  "rejects invalid order markup %s even with a matching visible order",
  (jsonLdSummary) => {
    const dated = { ...order, orderDate: "2026-01-14" };
    const pages = [{ ...detail, jsonLdSummary }];
    expect(supportsOrderFinding(pages, source, order)).toBe(false);
    expect(supportsOrderFinding(pages, source, dated)).toBe(false);
  },
);

it("keeps the seller calendar date and refuses conflicting or incomplete evidence", () => {
  const dated = { ...order, orderDate: "2026-01-14" };
  const jsonLdSummary = JSON.stringify([
    {
      "@type": "Order",
      orderNumber: order.orderId,
      orderDate: "2026-01-14T23:00:00-08:00",
    },
  ]);
  expect(
    supportsOrderFinding(
      [{ ...detail, text: "", jsonLdSummary }],
      source,
      dated,
    ),
  ).toBe(true);
  expect(
    supportsOrderFinding(
      [{ ...detail, text: "Order date: 2026-01-13", jsonLdSummary }],
      source,
      dated,
    ),
  ).toBe(false);
  expect(
    supportsOrderFinding(
      [history, { ...detail, finalUrl: history.finalUrl }],
      source,
      order,
    ),
  ).toBe(false);
});

it("recovers from an unfinished read and keeps the importer's exact number", () => {
  const pending = {
    ...detail,
    incomplete: {
      reason: "loading",
      retryable: true,
      textChars: 0,
      linkCount: 0,
    },
  };
  expect(supportsOrderFinding([pending], source, order)).toBe(false);
  expect(supportsOrderFinding([pending, detail], source, order)).toBe(true);
  expect(
    supportsOrderFinding([detail], source, { orderId: "Order #SYN-12345" }),
  ).toBe(false);
});

it("retains order identity and date conflicts across nested and oversized structured evidence", () => {
  const dated = { ...order, orderDate: "2026-01-14" };
  const node = {
    "@type": "Order",
    orderNumber: order.orderId,
    orderDate: "2026-01-15",
  };
  for (const size of [0, 9000]) {
    const jsonLdSummary = browserJsonLdSummary(
      [{ description: "x".repeat(size), "@graph": [{ mainEntity: node }] }],
      true,
    );
    expect(
      supportsOrderFinding([{ ...detail, jsonLdSummary }], source, dated),
    ).toBe(false);
    expect(
      supportsOrderFinding([{ ...detail, text: "", jsonLdSummary }], source, {
        ...order,
        orderDate: node.orderDate,
      }),
    ).toBe(true);
  }
  const unrelated = browserJsonLdSummary(
    [{ description: "x".repeat(9000) }],
    true,
  );
  expect(
    supportsOrderFinding(
      [{ ...detail, jsonLdSummary: unrelated }],
      source,
      dated,
    ),
  ).toBe(true);
  const oversized = browserJsonLdSummary(
    Array.from({ length: 500 }, () => ({ ...node })),
    true,
  );
  expect(
    supportsOrderFinding(
      [{ ...detail, jsonLdSummary: oversized }],
      source,
      order,
    ),
  ).toBe(false);
});

it("binds a printed calendar date to its own order label", () => {
  expect(
    supportsOrderFinding(
      [
        {
          ...detail,
          text: "Order Details\nOrder placed\nJanuary 14, 2026\nOrder #\nSYN-12345",
        },
      ],
      source,
      { ...order, orderDate: "2026-01-14" },
      "complete_detail",
    ),
  ).toBe(true);
  for (const text of [
    "Order #\nOTHER-777\nOrder #SYN-12345",
    "Order #\nSYN-12345/2",
    "Order #\nSYN-12345-",
    "Order #\n\nSYN-12345",
    "Order #\nSYN-12345 pending",
    "Order #\nSYN-12345-2",
  ]) {
    expect(supportsOrderFinding([{ ...detail, text }], source, order)).toBe(
      false,
    );
  }
  expect(
    supportsOrderFinding(
      [{ ...detail, text: "Order #SYN-12345\nOrder date: 0000-00-00" }],
      source,
      order,
      "complete_detail",
    ),
  ).toBe(true);
  const supports = (text: string, date = "2026-01-14") =>
    supportsOrderFinding(
      [{ ...detail, text: "Order #SYN-12345\n" + text }],
      source,
      { ...order, orderDate: date },
    );
  expect(supports("Order date: 0000-00-00", "0000-00-00")).toBe(false);
  expect(supports("Order placed\nJanuary 14, 2026")).toBe(true);
  expect(supports("Ordered on: January 14, 2026")).toBe(true);
  expect(supports("Order date\n2026-01-14")).toBe(true);
  expect(supports("Order placed\nFebruary 29, 2024", "2024-02-29")).toBe(true);
  expect(supports("Order placed\nFebruary 29, 2026", "2026-03-01")).toBe(false);
  expect(supports("Order placed\nJan 14, 2026")).toBe(true);
  expect(supports("Ordered on: Jan. 14 2026")).toBe(true);
  for (const value of [
    "Delivery date\nJanuary 14, 2026",
    "Order date\nDelivered\nJanuary 14, 2026",
    "Order date\n\nJanuary 14, 2026",
    "Order placed\n01/14/2026",
    "Order placed\n14 January 2026",
    "Order date: 2026-01-14\nOrder placed\nJan 15, 2026",
    "Order date: 2026-01-14\nOrder placed\nFeb 30, 2026",
    "Order placed\nJanuary 14, 2026 by Friday",
    "Order placed\nJanuary 14, 2026\nOrder date: 2026-01-15",
    "Order date: 2026-01-14\nOrder placed\nJanuary 15, 2026",
  ])
    expect(supports(value)).toBe(false);
  expect(
    supportsOrderFinding(
      [
        {
          ...detail,
          headings: ["Order placed"],
          text: "January 14, 2026\nOrder #SYN-12345",
        },
      ],
      source,
      { ...order, orderDate: "2026-01-14" },
    ),
  ).toBe(false);
});

it("only compares parcels against complete, consistent order details", () => {
  expect(observedParcelOrders([history, detail])).toEqual([
    { key: order.orderId, text: detail.text, url: source },
  ]);
  expect(
    observedParcelOrders([
      history,
      { ...detail, truncated: true },
      { ...detail, challenge: { detected: true } },
      { ...detail, url: source + "/redirect" },
    ]),
  ).toEqual([]);
  expect(
    observedParcelOrders([detail, { ...detail, text: "Order #SYN-77777" }]),
  ).toEqual([]);
});

it("keeps a zero-total order with a positive payment for review without offering a second import", () => {
  const finding = {
    id: "gap",
    severity: "gap" as const,
    title: "Order",
    detail: "Check the receipt.",
    sourceUrl: source,
    missingOrder: order,
  };
  const page = (body: string) => ({
    ...detail,
    text: detail.text + "\n" + body,
  });
  const conflict = page(
    "Subtotal · 0 items\n$0.00\nTotal\nUSD $0.00\nPayment\nGift cardAB12\n$34.75 USDPaidJan 8",
  );
  const result = reviewOrderFindings([finding], [history, conflict]);
  expect(result[0]).toMatchObject({
    severity: "warning",
    sourceUrl: source,
    detail: expect.stringContaining("Check the receipt."),
  });
  expect(result[0]).not.toHaveProperty("missingOrder");
  expect(finding.missingOrder).toEqual(order);
  for (const clean of [
    page("Total: $34.75\nPaid $34.75"),
    page("Total: $0.00\nPaid $0.00"),
    page("Total: $0.00\nDiscount: $34.75\nPaid $0.00"),
    { ...conflict, finalUrl: history.finalUrl },
    { ...conflict, text: conflict.text.replace("SYN-12345", "OTHER-700") },
  ])
    expect(reviewOrderFindings([finding], [clean])).toEqual([finding]);
  expect(
    reviewOrderFindings([finding], [page("Total: $0.00\nPaid $12.00")])[0],
  ).not.toHaveProperty("missingOrder");
});

const alternate = "https://shop.example/orders/9999";
const siblingOrder = { orderId: "SYN-67890" };
function listing(
  orderId: string,
  href: string,
  ref = "l2",
): BrowserCommandObservation {
  return {
    ...history,
    text: "Order #" + orderId,
    links: [{ ...history.links[0]!, ref, href }],
    visibleOrders: [{ orderId, linkRef: ref }],
  };
}
function combined(page: BrowserCommandObservation): BrowserCommandObservation {
  return {
    ...history,
    text: history.text + "\n" + page.text,
    links: [...history.links, ...page.links],
    visibleOrders: [...history.visibleOrders!, ...page.visibleOrders!],
  };
}
it("refuses contradictory rows on one list or across history and detail pages", () => {
  for (const rival of [
    listing("#syn-12345", alternate),
    listing(order.orderId, "https://shop.example/orders/cancel"),
    { ...listing(order.orderId, alternate), links: [] },
    listing(siblingOrder.orderId, source + "#details"),
    listing(" ", source),
  ]) {
    expect(supportsOrderFinding([combined(rival)], source, order)).toBe(false);
    for (const pages of [
      [history, rival],
      [rival, history],
      [detail, rival],
      [rival, detail],
    ]) {
      expect(supportsOrderFinding(pages, source, order)).toBe(false);
    }
    expect(
      supportsOrderFinding([detail, rival], source, order, "complete_detail"),
    ).toBe(false);
  }
  const duplicateRef = combined(listing(siblingOrder.orderId, alternate, "l1"));
  expect(supportsOrderFinding([duplicateRef], source, order)).toBe(false);
  const otherDetail = { ...detail, url: alternate, finalUrl: alternate };
  expect(supportsOrderFinding([detail, otherDetail], source, order)).toBe(
    false,
  );
  expect(supportsOrderFinding([history, otherDetail], source, order)).toBe(
    false,
  );
});

it("accepts overlapping pages and unrelated siblings without swapping their destinations", () => {
  const same = listing("#syn-12345", "https://SHOP.EXAMPLE/orders/8341#row");
  const sibling = listing(siblingOrder.orderId, alternate);
  const otherDetail = {
    ...detail,
    url: alternate,
    finalUrl: alternate,
    text: "Order #" + siblingOrder.orderId,
  };
  const pages = [
    history,
    combined(same),
    combined(sibling),
    detail,
    detail,
    otherDetail,
  ];
  expect(supportsOrderFinding(pages, source, order, "complete_detail")).toBe(
    true,
  );
  expect(supportsOrderFinding(pages, alternate, siblingOrder)).toBe(true);
  expect(supportsOrderFinding(pages, alternate, order)).toBe(false);
  const mixed = combined({
    ...sibling,
    links: [...sibling.links, { ...history.links[0]!, ref: "l4" }],
    visibleOrders: [
      ...sibling.visibleOrders!,
      { orderId: "SYN-77777", linkRef: "l4" },
    ],
  });
  expect(supportsOrderFinding([mixed], alternate, siblingOrder)).toBe(true);
});

it("inspects each order once per parcel scan and rechecks changed evidence", () => {
  const pages = Array.from({ length: 6 }, (_, index) => ({
    ...detail,
    url: source + index,
    finalUrl: source + index,
    text: "Order #SYN-1234" + index,
  }));
  const inspect = vi.spyOn(captureWasm, "inspect_page_bundle");
  try {
    expect(observedParcelOrders(pages)).toHaveLength(6);
    expect(inspect).toHaveBeenCalledTimes(6);
    pages[0]!.text = pages[1]!.text;
    expect(observedParcelOrders(pages)).toHaveLength(4);
    expect(inspect).toHaveBeenCalledTimes(12);
  } finally {
    inspect.mockRestore();
  }
});

it("uses each complete detail's own date and total for duplicate review only", () => {
  const page = { ...detail, text: detail.text + "\nGrand Total:\n$17.50" };
  const booking = observedParcelOrders([history, page])[0]?.booking;
  for (const date of ["2026-01-07", "2026-01-21"])
    expect(bookingMatches(booking, date, 17.5)).toBe(true);
  expect(bookingMatches(booking, "2026-01-22", 17.5)).toBe(false);
  expect(bookingMatches(booking, "2026-01-14", 17.51)).toBe(false);
  for (const text of [
    detail.text,
    page.text + "\nOrder date: 2026-01-15",
    page.text.replace("17.50", "0.00"),
  ]) {
    expect(
      observedParcelOrders([{ ...page, text }])[0]?.booking,
    ).toBeUndefined();
  }
  const finding = {
    id: "gap",
    severity: "gap" as const,
    title: "Order",
    detail: "Verify.",
    sourceUrl: source,
    missingOrder: order,
  };
  const [result] = reviewOrderFindings(
    [finding],
    [page],
    [{ ...order, purchaseShortcode: "PUR-SYN01", nearbyBooking: true }],
  );
  expect(result).not.toHaveProperty("missingOrder");
  expect(result?.detail).toContain("PUR-SYN01 has the same amount");
  expect(result?.detail).not.toContain("has this vendor and order number");
});
