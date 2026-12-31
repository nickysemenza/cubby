import {
  browserAgentCommandClaimOut,
  browserAgentCommandResultInput,
  browserCommandObservation,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { expect, it } from "vite-plus/test";

import {
  formatClaimLabel,
  scopeObservationLinks,
} from "./browser-command-lifecycle";

// Every domain, URL, and order ID here is synthetic.
const allowedOrigins = ["shop.example.test"];

const orderUrl1 = "https://shop.example.test/orders/1001";
const orderUrl2 = "https://shop.example.test/orders/1002";
const orderUrl3 = "https://shop.example.test/orders/1003";

const basePage: BrowserCommandObservation = {
  kind: "order_list",
  url: "https://shop.example.test/orders",
  finalUrl: "https://shop.example.test/orders",
  origin: "https://shop.example.test",
  title: "Order history",
  text: "Order history\n#SYN-1001\n#SYN-1002\n#SYN-1003",
  headings: ["Order history"],
  tables: [],
  links: [
    {
      ref: "l1",
      kind: "order",
      href: orderUrl1,
      label: "Order #SYN-1001",
    },
  ],
  images: [],
  identifiers: {},
  challenge: { detected: false },
  truncated: false,
  observedAt: "2026-01-20T00:00:00Z",
};

const first = { orderId: "SYN-1001", linkRef: "l1" };
const sibling = { orderId: "SYN-1003", linkRef: "l3" };
function scope(rows: (typeof first)[], href: string, ref = "l2") {
  const link = basePage.links[0]!;
  return scopeObservationLinks(
    {
      ...basePage,
      links: [
        link,
        { ...link, ref, href },
        { ...link, ref: "l3", href: orderUrl3 },
      ],
      visibleOrders: [first, ...rows, sibling],
    },
    allowedOrigins,
  );
}

it("keeps independent orders, duplicate rows and equivalent URLs", () => {
  expect(scopeObservationLinks(basePage, allowedOrigins)).toEqual(basePage);
  const second = { orderId: "SYN-1002", linkRef: "l2" };
  expect(scope([second], orderUrl2).visibleOrders).toEqual([
    first,
    second,
    sibling,
  ]);
  const same = { orderId: "#syn-1001", linkRef: "l2" };
  const result = scope(
    [first, same],
    "https://SHOP.EXAMPLE.TEST/orders/1001#details",
  );
  expect(result.visibleOrders).toEqual([first, first, same, sibling]);
  expect(result.links.map((l) => l.href)).toEqual([
    orderUrl1,
    orderUrl1,
    orderUrl3,
  ]);
});

it("keeps conflicts unresolved even if the competing link is removed", () => {
  const rival = { orderId: "#syn-1001", linkRef: "l2" };
  for (const href of [
    orderUrl2,
    "https://other.example.test/orders/1002",
    "https://blocked.example.test/orders/1001",
    "https://shop.example.test/orders/cancel",
  ]) {
    const result = scope([rival, first], href);
    expect(result.visibleOrders).toEqual([sibling]);
    expect(result.links.some((l) => l.ref === "l2")).toBe(href === orderUrl2);
  }
  expect(
    scope([{ ...first, linkRef: "missing" }], orderUrl2).visibleOrders,
  ).toEqual([sibling]);
});

it("rejects a shared destination and every destination of an ambiguous reference", () => {
  for (const orderId of ["SYN-1002", " "]) {
    expect(
      scope([{ orderId, linkRef: "l2" }], orderUrl1).visibleOrders,
    ).toEqual([sibling]);
  }
  const conflict = scope([], orderUrl3, "l1");
  expect(conflict.links.map((l) => l.ref)).toEqual(["l3"]);
  expect(conflict.visibleOrders).toEqual([]);
  expect(
    scope([], "https://other.example.test/orders/1002", "l1").visibleOrders,
  ).toEqual([sibling]);
});

const gallery = {
  ...basePage,
  links: [
    ...basePage.links,
    { ...basePage.links[0]!, ref: "l3", href: orderUrl3 },
  ],
  images: ["i1", "i2"].map((ref) => ({
    ref,
    src: "https://shop.example.test/" + ref + ".png",
    width: 120,
    height: 120,
    alt: "Mug",
  })),
  positions: ["l1", "i1", "l3", "i2"].map((ref, i) => ({
    ref,
    offset: i * 10,
  })),
  visibleOrders: [first, sibling],
};

it("preserves the saved report while omitting old photo assignments from scoped reads", () => {
  const raw = {
    ...gallery,
    visibleOrders: [
      { ...first, imageRefs: ["i1", "i2"] },
      { ...sibling, imageRefs: ["i2"] },
    ],
  };
  expect(browserCommandObservation.parse(raw)).toEqual(gallery);
  expect(scopeObservationLinks(raw, allowedOrigins)).toEqual(gallery);
  expect(raw.visibleOrders.map((row) => row.imageRefs)).toEqual([
    ["i1", "i2"],
    ["i2"],
  ]);
});

it("keeps images but drops positions when filtering removes a link or order", () => {
  const link = gallery.links[0]!;
  const blocked = [
    link,
    { ...gallery.links[1]!, href: "https://blocked.example.test/orders/1003" },
  ];
  const check = (
    page: BrowserCommandObservation,
    orders?: (typeof first)[],
  ) => {
    const result = scopeObservationLinks(page, allowedOrigins);
    expect(result.images).toEqual(gallery.images);
    expect(result.positions).toBeUndefined();
    expect(result.visibleOrders).toEqual(orders);
    return result.links;
  };
  check({ ...gallery, links: blocked }, [first]);
  check({ ...gallery, links: blocked, visibleOrders: undefined });
  check(
    {
      ...gallery,
      visibleOrders: [first, sibling, { ...sibling, linkRef: "unknown" }],
    },
    [first],
  );
  expect(
    check(
      { ...gallery, links: [...gallery.links, { ...link, href: orderUrl2 }] },
      [sibling],
    ),
  ).toEqual([gallery.links[1]]);
});

it("builds store-plus-subject claim labels without duplicating a leading store name", () => {
  expect(
    formatClaimLabel("Example Supply", "Synthetic Trail Kettle", "PRD-22222"),
  ).toBe("Example Supply · Synthetic Trail Kettle");
  expect(
    formatClaimLabel("Example Supply", "Example Supply — Order 1001", "PUR-22"),
  ).toBe("Example Supply — Order 1001");
  expect(formatClaimLabel("Example Supply", "Example Supply", "PUR-22")).toBe(
    "Example Supply",
  );
  expect(formatClaimLabel(null, "Synthetic Order", "PUR-22")).toBe(
    "Synthetic Order",
  );
  expect(formatClaimLabel("Example Supply", null, "PUR-22")).toBe(
    "Example Supply",
  );
  expect(formatClaimLabel(null, null, "PUR-22")).toBe("PUR-22");
});

it("keeps browser command claim and failure contracts compatible across old and new extension/server versions", () => {
  const baseCommand = {
    id: "00000000-0000-4000-8000-000000000010",
    claimToken: "00000000-0000-4000-8000-000000000011",
    runShortcode: "RUN-SYN22",
    kind: "read" as const,
    url: orderUrl1,
    expectedHost: "shop.example.test",
    sectionHint: null,
    claimExpiresAt: "2026-08-11T18:05:00.000Z",
  };
  // Old server payload without `storeName` still parses on the new extension contract.
  expect(
    browserAgentCommandClaimOut.parse({
      command: {
        ...baseCommand,
        target: {
          kind: "product",
          shortcode: "PRD-SYN22",
          label: "Product research",
        },
      },
      pendingCount: 0,
    }).command?.storeName,
  ).toBeUndefined();
  // New server payload includes optional `storeName` and store+subject `target.label`.
  expect(
    browserAgentCommandClaimOut.parse({
      command: {
        ...baseCommand,
        storeName: "Example Supply",
        target: {
          kind: "product",
          shortcode: "PRD-SYN22",
          label: "Example Supply · Synthetic Trail Kettle",
        },
      },
      pendingCount: 0,
    }).command,
  ).toMatchObject({
    storeName: "Example Supply",
    target: { label: "Example Supply · Synthetic Trail Kettle" },
  });

  // Old extension failure without `redirectOrigin` stays valid.
  expect(
    browserAgentCommandResultInput.safeParse({
      outcome: "failed",
      claimToken: baseCommand.claimToken,
      errorCode: "host_changed",
      errorMessage: "Page redirected to a different host.",
      observedUrl: "https://other.example.test/orders",
    }).success,
  ).toBe(true);

  // New extension failure accepts origin-only `redirectOrigin` and rejects paths/queries.
  expect(
    browserAgentCommandResultInput.safeParse({
      outcome: "failed",
      claimToken: baseCommand.claimToken,
      errorCode: "host_changed",
      errorMessage: "Page redirected to a different host.",
      redirectOrigin: "https://other.example.test",
    }).success,
  ).toBe(true);
  expect(
    browserAgentCommandResultInput.safeParse({
      outcome: "failed",
      claimToken: baseCommand.claimToken,
      errorCode: "host_changed",
      errorMessage: "Page redirected to a different host.",
      redirectOrigin: "https://other.example.test/login?token=secret",
    }).success,
  ).toBe(false);
});
