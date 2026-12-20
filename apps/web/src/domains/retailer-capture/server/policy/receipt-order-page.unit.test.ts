import { expect, it } from "vite-plus/test";

import { receiptOrderPage } from "./receipt-order-page";
const home = "https://paper.example";
const url = home + "/orders?orderID=ORD-23";
const read = (body: string) => receiptOrderPage(body, home, "ORD-23");
it("keeps exact direct receipt destinations and removes only referral labels", () => {
  expect(read("Orders\r\n" + url + "&ref_=view_order\r\n" + url)).toBe(url);
  expect(read(url.replace("?", "?ref=mail&"))).toBe(url);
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
])("refuses ambiguous or unsafe receipt text %s", (body) => {
  expect(read(body)).toBeNull();
});
