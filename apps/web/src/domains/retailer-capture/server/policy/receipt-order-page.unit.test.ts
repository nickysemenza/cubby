import { expect, it } from "vite-plus/test";

import { receiptOrderDestination } from "./receipt-order-page";
const home = "https://paper.example";
const url = home + "/orders?orderID=ORD-23";
const read = (body: string) =>
  receiptOrderDestination(body, [], home, "ORD-23", async () => null);
it("keeps exact direct receipt destinations and removes only referral labels", async () => {
  expect(await read("Orders\r\n" + url + "&ref_=view_order\r\n" + url)).toBe(
    url,
  );
  expect(await read(url.replace("?", "?ref=mail&"))).toBe(url);
});
it.each([
  url + "9",
  url + "&token=abc",
  url + "&orderID=ORD-23",
  url + "#fragment",
  url + "&ref_=a%40b",
  url.replace("/orders", "/cancel"),
  url.replace("paper", "other"),
  url.replace("paper", "store.paper"),
  url.replace("https", "http"),
  url + "\n" + url.replace("/orders", "/detail"),
  home + "/click?to=" + encodeURIComponent(url),
  "Open " + url,
])("refuses ambiguous or unsafe receipt text %s", async (body) => {
  expect(await read(body)).toBeNull();
});

const anchor = {
  text: "#ORD-23",
  href: home + "/account/orders/detail/?o=Abc4567890XYZ%3D%3D",
};
const detail = home + "/account/orders/details/ORD-23";
it("uses the store's exact order destination once", async () => {
  const visits: string[] = [];
  expect(
    await receiptOrderDestination(
      "",
      [anchor, anchor, { ...anchor, href: "https://other.example/click" }],
      home,
      "ORD-23",
      async (link) => {
        visits.push(link.href);
        return new URL(detail);
      },
    ),
  ).toBe(detail);
  expect(visits).toEqual([anchor.href]);
});
it.each([
  detail + "0",
  detail + "?token=x",
  detail.replace("paper", "other"),
  home + "/login",
  home + "/cancel/orders/ORD-23",
  null,
])("rejects a redirect to %s", async (target) => {
  expect(
    await receiptOrderDestination("", [anchor], home, "ORD-23", async () =>
      target ? new URL(target) : null,
    ),
  ).toBeNull();
});
it("only requests one unambiguous store detail link labeled with the order number", async () => {
  const visits: URL[] = [];
  for (const links of [
    [{ ...anchor, text: "ORD-230" }],
    [anchor, { ...anchor, href: anchor.href.replace("Abc", "Def") }],
    ...[
      anchor.href.replace("paper", "other"),
      anchor.href.replace("account", "cancel"),
      anchor.href + "&action=pay",
      anchor.href.replace("detail", "return"),
    ].map((href) => [{ ...anchor, href }]),
  ]) {
    expect(
      await receiptOrderDestination("", links, home, "ORD-23", async (link) => {
        visits.push(link);
        return null;
      }),
    ).toBeNull();
  }
  expect(visits).toEqual([]);
});

it("compares destinations across receipts before requesting a redirect", async () => {
  const links = [
    { ...anchor, href: url + "&ref=shipped" },
    { ...anchor, href: "https://other.example/click" },
    anchor,
  ];
  const visits: string[] = [];
  const resolve = async (link: URL) => {
    visits.push(link.href);
    return null;
  };
  expect(
    await receiptOrderDestination(url, links, home, "ORD-23", resolve),
  ).toBe(url);
  expect(
    await receiptOrderDestination(detail, links, home, "ORD-23", resolve),
  ).toBeNull();
  expect(
    await receiptOrderDestination(
      url + "\n" + detail,
      [anchor],
      home,
      "ORD-23",
      resolve,
    ),
  ).toBeNull();
  expect(visits).toEqual([]);
});
