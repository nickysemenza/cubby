import { DEFAULT_BROWSER_COMPANION_SETTINGS } from "@cubby/schemas/browser-companion";
import {
  browserCommandObservation,
  type BrowserCommandObservation,
} from "@cubby/schemas/browser-repair";
import { expect, it } from "vite-plus/test";

import { resolveBrowserSettings } from "../policy/browser-policy";
import { scopeObservationLinks } from "./browser-command-lifecycle";

// Every domain, URL, and order ID here is synthetic.
const allowedOrigins = ["shop.example.test"];
const settings = resolveBrowserSettings({
  ...DEFAULT_BROWSER_COMPANION_SETTINGS,
  deniedDomains: ["blocked.example.test"],
});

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
    settings,
  );
}

it("keeps independent orders, duplicate rows and equivalent URLs", () => {
  expect(scopeObservationLinks(basePage, allowedOrigins, settings)).toEqual(
    basePage,
  );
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

it("keeps only unambiguous photos from this observation, even when a rival link is denied", () => {
  const photo = (ref: string) => ({
    ref,
    src: "https://shop.example.test/" + ref + ".png",
    width: 120,
    height: 120,
    alt: "Mug",
  });
  const observation = browserCommandObservation.parse({
    ...basePage,
    positions: [
      { offset: 0, ref: "l3" },
      { offset: 0, ref: "i2" },
    ],
    images: ["i1", "i2", "i3", "i3", "i4"].map(photo),
    links: [
      ...basePage.links,
      {
        ...basePage.links[0],
        ref: "l3",
        href: "https://blocked.example.test/orders/1003",
      },
    ],
    visibleOrders: [
      { ...first, imageRefs: ["i1", "missing", "i2", "i3", "i1", "i4"] },
      { ...sibling, imageRefs: ["i2"] },
    ],
  });
  expect(
    scopeObservationLinks(observation, allowedOrigins, settings).positions,
  ).toBeUndefined();
  expect(
    scopeObservationLinks(observation, allowedOrigins, settings).visibleOrders,
  ).toEqual([{ ...first, imageRefs: ["i1", "i4"] }]);
  const shared = {
    ...observation,
    links: [
      ...basePage.links,
      { ...basePage.links[0]!, ref: "l3", href: orderUrl3 },
    ],
  };
  expect(
    scopeObservationLinks(shared, allowedOrigins, settings).visibleOrders,
  ).toEqual([
    { ...first, imageRefs: ["i1", "i2", "i4"] },
    { ...sibling, imageRefs: ["i2"] },
  ]);
  expect(
    scopeObservationLinks(
      {
        ...shared,
        visibleOrders: [
          ...shared.visibleOrders!,
          { ...sibling, linkRef: "unknown" },
        ],
      },
      allowedOrigins,
      settings,
    ).visibleOrders,
  ).toEqual([{ ...first, imageRefs: ["i1", "i4"] }]);
});
