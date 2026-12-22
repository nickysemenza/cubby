import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { fromPartial } from "@total-typescript/shoehorn";
import { expect, it } from "vite-plus/test";

import { namesOrder, unattendedPageRefusal } from "./unattended-repair";

const ORIGIN = "https://store.example";
const START = `${ORIGIN}/orders/SYN-1001`;
const linkTo = (...paths: string[]) =>
  paths.map((path, i) => ({
    ref: `l${i}`,
    label: "Link",
    href: ORIGIN + path,
    kind: "other" as const,
  }));

const refusal = (
  change: Partial<BrowserCommandObservation>,
  orderNumber = "SYN-1001",
  start = START,
) =>
  unattendedPageRefusal(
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
  )?.errorCode ?? null;

it("keeps a page that shows its one order", () => {
  expect(refusal({})).toBeNull();
  expect(refusal({}, "syn-1001")).toBeNull();
  expect(
    refusal({
      links: linkTo("/orders/SYN-1001/invoice", "/products/MUG-77", "/orders"),
    }),
  ).toBeNull();
});

it.each([
  ["another number", { text: "Order #SYN-1001\nSYN-2002 Chair" }],
  ["a split of it", { text: "Order #SYN-1001\nSee SYN-1001-2" }],
  ["a split by a long dash", { text: "Order #SYN-1001\nSee SYN-1001–2" }],
  ["another in a table", { tables: [{ rows: [["SYN-2002", "Chair"]] }] }],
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

it.each([
  ["/orders/SYN-1001", true],
  ["/orders/syn-1001/", true],
  ["/view?orderId=SYN-1001", true],
  ["/orders/SYN-1001-2", false],
  ["/orders/2-SYN-1001", false],
  ["/orders/f3a9c2", false],
  ["/orders", false],
  ["/orders/?page=2&orderId=SYN-1001", false],
  ["/%6Frders?orderId=SYN-1001", false],
  ["/%256Frders?orderId=SYN-1001", false],
  ["/x%2F..%2Forders?orderId=SYN-1001", false],
  ["/orders?orderId=SYN-1001#SYN-1001", false],
])("lets a Run start at %s: %s", async (path, expected) => {
  for (const enrolled of ["/orders", "/orders/"])
    for (const origin of [ORIGIN, "https://STORE.example", "https://x.example"])
      expect(
        await namesOrder(new URL(origin + path), {
          orderNumber: "SYN-1001",
          history: {
            origin: ORIGIN,
            key: await sha256Hex(ORIGIN + enrolled),
          },
        }),
      ).toBe(expected);
});
