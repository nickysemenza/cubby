import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vite-plus/test";

import {
  namesOrder,
  unattendedListing,
  unattendedPage,
} from "./unattended-repair";

const ORIGIN = "https://store.example";
const START = `${ORIGIN}/orders/SYN-1001`;
const linkTo = (...paths: string[]) =>
  paths.map((path, i) => ({
    ref: `l${i}`,
    label: "Link",
    href: ORIGIN + path,
    kind: "other" as const,
  }));

const read = (
  change: Partial<BrowserCommandObservation>,
  orderNumber = "SYN-1001",
  start = START,
) =>
  unattendedPage(
    fromPartial<BrowserCommandObservation>({
      kind: "order",
      finalUrl: start,
      title: "Order details",
      headings: [],
      text: `Order #${orderNumber}\nPine mug $12.00`,
      tables: [],
      links: [],
      challenge: { detected: false },
      ...change,
    }),
    start,
    orderNumber,
  );
const refusal = (...args: Parameters<typeof read>) => {
  const result = read(...args);
  return result.page ? null : result.errorCode;
};

it("keeps a page that shows its one order", () => {
  expect(refusal({})).toBeNull();
  expect(refusal({}, "syn-1001")).toBeNull();
  expect(
    refusal({
      links: linkTo("/orders/SYN-1001/invoice", "/products/MUG-77", "/orders"),
    }),
  ).toBeNull();
});

it.each(["Check #100", "Return #100"])(
  "never takes %s for order 100, beside another order's number",
  (orderNumber) => {
    const start = `${ORIGIN}/orders/100`;
    const page = {
      text: `Order #42\n${orderNumber}\nOak bowl $12.00`,
      jsonLdSummary: JSON.stringify([{ "@type": "Order", orderNumber }]),
    };
    expect(refusal(page, "100", start)).toBe("other_page");
  },
);

it.each([
  ["another number", { text: "Order #SYN-1001\nSYN-2002 Chair" }],
  ["a split of it", { text: "Order #SYN-1001\nSee SYN-1001-2" }],
  ["a split by a long dash", { text: "Order #SYN-1001\nSee SYN-1001–2" }],
  ["another in a table", { tables: [{ rows: [["SYN-2002", "Chair"]] }] }],
  ["another in a caption", { tables: [{ caption: "SYN-2002", rows: [] }] }],
  ["another in a folded item", { collapsedItems: ["SYN-2002 Chair $88"] }],
  ["another in its data", { jsonLdSummary: '{"isRelatedTo":"SYN-2002"}' }],
  ["another in a link", { links: linkTo("/view/SYN-2002") }],
  ["another in an encoded link", { links: linkTo("/view/SYN%2D2002") }],
] satisfies [string, Partial<BrowserCommandObservation>][])(
  "drops a page with %s",
  (_name, change) => {
    expect(refusal(change)).toBe("order_list");
  },
);

it("takes the shape from the number, whatever it is made of", () => {
  for (const [number, other] of [
    ["112-7654321-1234567", "112-7654322-1234567"],
    ["W1A2B3C4", "9XY81Z77"],
    ["7654321", "7654322"],
  ] as const) {
    const start = `${ORIGIN}/orders/${number}`;
    expect(refusal({}, number, start)).toBeNull();
    const text = `Order #${number}\n${other}`;
    expect(refusal({ text }, number, start)).not.toBeNull();
  }
});

it.each([
  ["/orders/SYN-1001/", null],
  ["/orders/SYN%2D1001", null],
  ["/%6Frders/SYN-1001", null],
  ["/orders/SYN-1001?page=2", "other_page"],
  ["/find?orderId=SYN-1001", "other_page"],
  ["/orders%2FSYN-1001", "other_page"],
  ["/orders/SYN%252D1001", "other_page"],
  ["/orders", "other_page"],
])("reads a landing at %s as %s", (path, expected) => {
  expect(refusal({ finalUrl: ORIGIN + path })).toBe(expected);
});

it("drops a page that is another order's, cut short, a challenge or unclear", () => {
  expect(refusal({ text: "Order #SYN-2002\nSYN-1001" })).toBe("other_page");
  expect(refusal({ text: "Welcome" })).toBe("other_page");
  expect(refusal({ truncated: true })).toBe("other_page");
  expect(
    refusal({
      incomplete: {
        reason: "loading",
        textChars: 0,
        linkCount: 0,
        retryable: true,
      },
    }),
  ).toBe("other_page");
  expect(refusal({ kind: "page" })).toBe("other_page");
  expect(
    refusal({
      finalUrl: "https://auth.example/signin",
      challenge: { detected: true, reason: "captcha" },
    }),
  ).toBe("captcha");
});

it("keeps the order and drops what leads elsewhere", () => {
  const { page } = read({
    links: linkTo("/orders", "/products/MUG-77"),
    images: [fromPartial({ alt: "Mug" })],
    identifiers: { orderId: "SYN-1001" },
    tables: [
      fromPartial({
        caption: "Items",
        rows: [["Pine mug", "$12.00"]],
        rowAssets: [],
      }),
    ],
    collapsedItems: ["Oak tray $8.00"],
  });
  expect(page).toMatchObject({
    text: "Order #SYN-1001\nPine mug $12.00",
    tables: [{ caption: "Items", rows: [["Pine mug", "$12.00"]] }],
    collapsedItems: ["Oak tray $8.00"],
    links: [],
    images: [],
    identifiers: {},
  });
  expect(page?.tables[0]).not.toHaveProperty("rowAssets");
});

it("keeps the links of the purchase's own items alone", () => {
  const link = (label: string, path: string) => ({
    ...linkTo(path)[0]!,
    label,
  });
  const own = link("PINE mug!", "/products/MUG-77");
  const page = fromPartial<BrowserCommandObservation>({
    kind: "order",
    finalUrl: START,
    title: "Order details",
    headings: [],
    text: "Order #SYN-1001",
    tables: [],
    links: [
      own,
      link("Pine mug rack", "/products/RACK-1"),
      link("Orders", "/orders"),
    ],
    challenge: { detected: false },
  });
  const kept = unattendedPage(page, START, "SYN-1001", new Set(["pine mug"]));
  expect(kept.page?.links).toEqual([own]);
});

it("keeps a listing's title and pictures alone", () => {
  const listing = `${ORIGIN}/products/MUG-77`;
  const keep = (change: Partial<BrowserCommandObservation> = {}) =>
    unattendedListing(
      fromPartial<BrowserCommandObservation>({
        kind: "page",
        finalUrl: listing,
        title: "Pine mug",
        headings: ["Pine mug"],
        text: "Deliver to Synthetic member",
        jsonLdSummary: "{}",
        links: linkTo("/account"),
        images: [fromPartial({ alt: "Mug" })],
        challenge: { detected: false },
        truncated: true,
        ...change,
      }),
      listing,
    );
  const { page } = keep();
  expect(page).toMatchObject({
    title: "Pine mug",
    headings: [],
    text: "",
    links: [],
    images: [{ alt: "Mug" }],
  });
  expect(page).not.toHaveProperty("jsonLdSummary");
  for (const kind of ["order", "order_list"] as const)
    expect(keep({ kind })).toMatchObject({ errorCode: "other_page" });
  expect(keep({ finalUrl: `${listing}-2` })).toMatchObject({
    errorCode: "other_page",
  });
});

const mayStart = async (
  url: string,
  list: { enrolled?: string; bookmark?: string | null } = {},
) => {
  const { enrolled = "/orders", bookmark = ORIGIN + "/orders" } = list;
  return namesOrder(
    new URL(url),
    {
      orderNumber: "SYN-1001",
      history: { origin: ORIGIN, key: await sha256Hex(ORIGIN + enrolled) },
    },
    bookmark,
  );
};

it.each([
  ["/orders/SYN-1001", true],
  ["/orders/syn-1001/", true],
  ["/orders/SYN-1001-2", false],
  ["/orders/2-SYN-1001", false],
  ["/orders/f3a9c2", false],
  ["/orders", false],
  ["/orders%2FSYN-1001", false],
])("needs the number as a part of the path %s: %s", async (path, expected) => {
  for (const bookmark of [null, ORIGIN + "/orders"])
    expect(await mayStart(ORIGIN + path, { bookmark })).toBe(expected);
});

it.each(["/orders/SYN-1001", "/orders/SYN-1001/", "/%6Frders/SYN-1001"])(
  "never starts at the history page itself: %s",
  async (path) => {
    for (const enrolled of ["/orders/SYN-1001", "/orders/SYN-1001/"])
      expect(await mayStart(ORIGIN + path, { enrolled })).toBe(false);
    const bookmark = ORIGIN + "/Orders/SYN%2D1001/";
    expect(await mayStart(ORIGIN + path, { bookmark })).toBe(false);
  },
);

it("takes a number in the query only beside a known history page", async () => {
  // One page per order, apart from the list, as many large stores do it.
  const detail = ORIGIN + "/account/order-details?ref=list&orderID=SYN-1001";
  const list = {
    enrolled: "/account/history",
    bookmark: ORIGIN + "/account/history",
  };
  expect(await mayStart(detail, list)).toBe(true);
  expect(
    await mayStart(detail, { ...list, bookmark: list.bookmark + "?ref=nav" }),
  ).toBe(true);

  expect(await mayStart(detail, { ...list, bookmark: null })).toBe(false);
  expect(
    await mayStart(detail, { ...list, bookmark: ORIGIN + "/account/orders" }),
  ).toBe(false);
  for (const path of [
    "/account/history?orderID=SYN-1001",
    "/account/History/?orderID=SYN-1001",
    "/account/%68istory?orderID=SYN-1001",
    "/account%2Fhistory?orderID=SYN-1001",
    "/account/%2568istory?orderID=SYN-1001",
    "/account/order-details?orderID=SYN-2002",
  ])
    expect([path, await mayStart(ORIGIN + path, list)]).toEqual([path, false]);
  expect(
    await mayStart("https://x.example/account/order-details?orderID=SYN-1001", {
      ...list,
    }),
  ).toBe(false);
});
