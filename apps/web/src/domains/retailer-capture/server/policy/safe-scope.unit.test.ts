import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { describe, expect, it } from "vite-plus/test";

// Every domain and URL here is synthetic.
describe("safe page URL verifier", () => {
  it.each([
    "https://shop.example.test/orders/%2Fcancel",
    "https://shop.example.test/orders/%2562uy",
    "https://shop.example.test/cart",
    "https://shop.example.test/orders/returns",
    "https://shop.example.test/orders/verify-token",
    "https://shop.example.test/profile/edit-address",
    "https://shop.example.test/orders/%5Ccancel",
    "https://shop.example.test/orders/%E0%A4%A",
    "https://shop.example.test/orders/%00",
    "https://shop.example.test/orders/view?id=member%40example.test",
    "https://shop.example.test/orders/view?%69d=1&token=x",
    "https://shop.example.test/orders/view?id=https%3A%2F%2Fother.test",
    "https://shop.example.test/history?page=2&Page=4",
    "https://shop.example.test/detail?purchaseOrderId=ABC-123",
    "https://shop.example.test/orders/5550001?status=archived",
    "https://shop.example.test/signin",
  ])("refuses %s", (url) => {
    expect(verifiedPageUrl(url)).toBeNull();
  });

  it.each([
    "https://shop.example.test/orders/5550001",
    "https://shop.example.test/orders/view?id=5550001",
    "https://shop.example.test/products/blue%20widget?variant=9",
    "https://shop.example.test/authors/synthetic",
    "https://shop.example.test/history/payments",
    "https://shop.example.test/orders/edition",
    "https://shop.example.test/history?page=22",
    "https://shop.example.test/orders?year=2025&page=2",
    "https://shop.example.test/orders?status=delivered",
    "https://shop.example.test/6553894977/account/orders?year=2025",
    "https://shop.example.test/detail?orderId=SYN-123&purchaseOrderId=ABC-123",
  ])("keeps %s", (url) => {
    expect(verifiedPageUrl(url)).toBe(url);
  });
});
