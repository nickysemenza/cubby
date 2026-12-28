import { browserClipInput } from "@cubby/schemas/browser-companion";
import { verifiedPageUrl } from "@cubby/schemas/values/safe-page-url";
import { describe, expect, it } from "vite-plus/test";

// Every domain and URL here is synthetic.
describe("safe page URL verifier", () => {
  it.each([
    "https://shop.example.test/orders/%2Fcancel",
    "https://shop.example.test/orders/%2562uy",
    "https://shop.example.test/cart",
    "https://shop.example.test/orders/magic",
    "https://shop.example.test/orders/returns",
    "https://shop.example.test/orders/verify-token",
    "https://shop.example.test/pay",
    "https://shop.example.test/orders/place_order",
    "https://shop.example.test/profile/edit-address",
    "https://shop.example.test/orders/send_message",
    "https://shop.example.test/orders/return",
    "https://shop.example.test/orders/%5Ccancel",
    "https://shop.example.test/orders/view?id=edit",
    "https://shop.example.test/orders/1%2Fcancel",
    "https://shop.example.test/orders/%63ancel",
    "https://shop.example.test/orders/%2563ancel",
    "https://shop.example.test/orders/%25252Fcancel",
    "https://shop.example.test/orders/%E0%A4%A",
    "https://shop.example.test/orders/%00",
    "https://shop.example.test/orders/member@example.test",
    "https://shop.example.test/orders/view?id=member@example.test",
    "https://shop.example.test/orders/view?id=member%40example.test",
    "https://shop.example.test/orders/view?id=member%2540example.test",
    "https://shop.example.test/orders/view?%69d=1&token=x",
    "https://shop.example.test/orders/view?id=%2Fcancel%2F1",
    "https://shop.example.test/orders/view?id=https%3A%2F%2Fother.test",
    "https://shop.example.test/history?page=2&Page=4",
    "https://shop.example.test/history?page=next",
    "https://shop.example.test/detail?purchaseOrderId=ABC-123",
    "https://shop.example.test/detail?orderId=SYN-123&purchaseOrderId=ABC-123&orderId=SYN-999",
    "https://shop.example.test/detail?orderId=SYN-123&purchaseOrderId=cancel-123",
    "https://shop.example.test/detail?orderId=SYN-123&purchaseOrderId=ABC%26123",
    "https://shop.example.test/history?page=0",
    "https://shop.example.test/history?page=2%26action%3Dcancel",
    "https://shop.example.test/history?id=1&id=2",
    "https://shop.example.test/history/approve",
    "https://shop.example.test/history/%2563onfirm",
    "https://shop.example.test/history?id=submit",
    "https://shop.example.test/orders/5550001?status=archived",
    "https://shop.example.test/orders?id=5550001&status=archived",
    "https://shop.example.test/orders/5550001/status?status=archived",
    "https://shop.example.test/orders/5550001/history?status=archived",
    "https://shop.example.test/receipts/5550001/history?status=archived",
    "https://shop.example.test/receipt-5550001/history?status=archived",
    "https://shop.example.test/settings?view=hidden",
    "https://shop.example.test/orders?status=canceled%26id",
    "https://shop.example.test/orders?year=2025&action=hide",
    "https://shop.example.test/signin",
    "https://shop.example.test/auth/callback?id=1",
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

describe("strict clip request schema", () => {
  it("accepts clean order clips and rejects unknown legacy fields", () => {
    const base = {
      destination: "order",
      pageUrl: "https://www.shop.example.test/orders/1",
      title: "Order",
    };
    expect(browserClipInput.safeParse(base).success).toBe(true);
    expect(
      browserClipInput.safeParse({ ...base, approveDomain: true }).success,
    ).toBe(false);
    expect(
      browserClipInput.safeParse({
        ...base,
        taskId: "00000000-0000-4000-8000-000000000001",
      }).success,
    ).toBe(false);
  });
});
