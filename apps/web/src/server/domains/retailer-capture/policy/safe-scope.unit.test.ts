import {
  browserClipRequest,
  DEFAULT_BROWSER_COMPANION_SETTINGS,
} from "@cubby/schemas/browser-companion";
import { describe, expect, it } from "vite-plus/test";

import { verifiedPageUrl } from "~/lib/vendor/safe-page-url";

import { isApprovedHost, resolveBrowserSettings } from "./browser-policy";

// Every domain and URL here is synthetic.
describe("safe page URL verifier", () => {
  it.each([
    "https://shop.example.test/orders/%2Fcancel",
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
  ])("keeps %s", (url) => {
    expect(verifiedPageUrl(url)).toBe(url);
  });
});

describe("approved domains on read", () => {
  it("drops private-suffix roots, platforms, bare suffixes and denied entries", () => {
    const settings = resolveBrowserSettings({
      ...DEFAULT_BROWSER_COMPANION_SETTINGS,
      approvedDomains: [
        "myshopify.com",
        "cloudfront.net",
        "github.io",
        "com",
        "co.uk",
        "chase.com",
        "blocked-shop.test",
        "sub.blocked-shop.test",
        "acme.myshopify.com",
        "shop.example.test",
      ],
      deniedDomains: ["blocked-shop.test"],
    });
    expect(settings.approvedDomains).toEqual([
      "acme.myshopify.com",
      "shop.example.test",
    ]);
    expect(isApprovedHost("evil.cloudfront.net", settings)).toBe(false);
    expect(isApprovedHost("other.myshopify.com", settings)).toBe(false);
    expect(isApprovedHost("orders.shop.example.test", settings)).toBe(true);
  });
});

describe("approve-domain scope contract", () => {
  const clip = (patch: Record<string, unknown>) => ({
    destination: "order",
    pageUrl: "https://www.shop.example.test/orders/1",
    title: "Order",
    ...patch,
  });

  it("requires the exact scope whenever a clip remembers its store", () => {
    expect(
      browserClipRequest.safeParse(clip({ approveDomain: true })).success,
    ).toBe(false);
    expect(
      browserClipRequest.safeParse(
        clip({ approveDomain: true, approveDomainScope: "shop.example.test" }),
      ).success,
    ).toBe(true);
    expect(browserClipRequest.safeParse(clip({})).success).toBe(true);
  });

  it.each([
    "www.shop.example.test",
    "WWW.shop.example.test",
    "Shop.Example.Test",
    " shop.example.test",
    "https://shop.example.test",
    "shop.example.test/orders",
    "shop.example.test:443",
  ])("refuses %j rather than normalizing it", (scope) => {
    expect(
      browserClipRequest.safeParse(
        clip({ approveDomain: true, approveDomainScope: scope }),
      ).success,
    ).toBe(false);
  });
});
