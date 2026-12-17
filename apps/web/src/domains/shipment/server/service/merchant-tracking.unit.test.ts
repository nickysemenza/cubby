import { describe, expect, it, vi } from "vite-plus/test";

import { selectTrackingLinks } from "~/domains/purchase-import/server/repo/gmail/structured-signals";
import { retainedMailEvidence } from "~/domains/purchase-import/server/repo/mail-rule-evidence";
import { redactTrackingUrl } from "~/domains/shipment/server/repo/tracking-portals";

import { merchantTracking } from "./merchant-tracking";

const order = "WM00000001";
const number = "123456789012";
const sender = "Store <notice@order.homedepot.com>";
const ups = "1Z999AA10123456789";

describe("merchant tracking evidence", () => {
  it("reads the order-bound parcel image without fetching it", () => {
    const evidence = retainedMailEvidence({
      subject: "Order #WM00000001 shipped",
      content: {
        snippet: null,
        bodyText: null,
        bodyHtml: `<p>Order #WM00000001 shipped</p>
      <img alt="delivery" src="https://prod.narvar.com/shop/trackingimg/FEDEX?tracking_numbers=${number}&amp;order_number=${order}">
      <img alt="delivery" src="https://prod.narvar.com/shop/trackingimg/FEDEX?tracking_numbers=222222222222&amp;order_number=OTHER">
      <img src="https://example.test/shop/trackingimg/FEDEX?tracking_numbers=333333333333&amp;order_number=${order}">`,
      },
    });
    expect(evidence.trackingKeys).toEqual([]);
    expect(evidence.structuredSignals.resolvedTracking).toEqual([
      { order, number, carrier: "FedEx" },
    ]);
  });
  it("indexes tracking beyond the bounded read, including long USPS links", () => {
    const code = "9400111899223856928499";
    const result = retainedMailEvidence({
      subject: "Order shipped",
      content: {
        snippet: null,
        bodyText: "text ".repeat(30000) + ups,
        bodyHtml: `<a href="https://tools.usps.com/go/TrackConfirmAction_input?extra=${"x".repeat(1800)}&amp;qtc_tLabels1=${code}">Track</a>`,
      },
    });
    expect(result.trackingKeys.map((k) => k.number).sort()).toEqual([
      ups,
      code,
    ]);
  });
  it.each([
    "link.order.homedepot.com",
    "url4400.sendcutsend.com",
    "ablink.mail.route.com",
  ])("selects only tracking actions on %s", (host) => {
    const href = "http://" + host + "/ls/click?upn=secret";
    expect(
      selectTrackingLinks([
        { href, text: "Manage my order" },
        { href, text: "Track my order" },
      ]),
    ).toEqual([{ href, text: "Track my order", wrapped: true }]);
    expect(redactTrackingUrl(href)).not.toContain("secret");
  });
  it.each([
    "delivery-tracker.extapps.homedepot.com/ui/v2/abc/" + number + "?h_ord=",
    "delivery-tracker.pr-sc-delivery-execution.gcp.homedepot.com/v1/orders/abc/tracking/" +
      number +
      "?ecc_ord=",
  ])("requires the merchant and order for %s", async (path) => {
    const url = "https://" + path + order;
    await Promise.all([
      expect(merchantTracking(url, sender, [order])).resolves.toEqual([
        { number, carrier: null, order },
      ]),
      expect(merchantTracking(url, sender, ["OTHER"])).resolves.toEqual([]),
      expect(
        merchantTracking(url, "unrelated@example.test", [order]),
      ).resolves.toEqual([]),
    ]);
  });
  it("reads only the matching public order without leaking the code", async () => {
    const target =
      "https://app.sendcutsend.com/public#/tracker?code=syntheticSecret0000";
    const fetcher = vi.fn(async () =>
      Response.json({
        data: {
          reference_number: order,
          shipments: [{ tracking_number: ups, service: "ups" }],
        },
      }),
    );
    expect(redactTrackingUrl(target)).not.toContain("syntheticSecret");
    expect(
      await merchantTracking(target, "info@sendcutsend.com", [order], fetcher),
    ).toEqual([{ number: ups, order, carrier: "UPS" }]);
    expect(
      await merchantTracking(
        target,
        "info@sendcutsend.com",
        ["OTHER"],
        fetcher,
      ),
    ).toEqual([]);
    expect(
      await merchantTracking(target, "user@example.test", [order], fetcher),
    ).toEqual([]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
