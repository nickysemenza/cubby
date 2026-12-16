import {
  browserEvidenceDestination,
  browserEvidenceUrlMatches,
  type BrowserEvidenceClaim,
  type BrowserEvidenceRequest,
  type BrowserEvidenceResult,
  type BrowserEvidenceTarget,
} from "@cubby/schemas/browser-repair";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { expect, test } from "@playwright/test";

import { connect, launch } from "./harness.ts";

const orderNumber = "12-34567-89012";

async function setup(
  target: BrowserEvidenceTarget,
  html: string,
  options: {
    receiptPreview?: boolean;
    detail?: string;
    revokeAfterHistory?: boolean;
    revokedBeforeNavigation?: boolean;
    restricted?: boolean;
  } = {},
) {
  const harness = await launch(options.restricted ? "restricted" : "consented");
  harness.mock.setConfig((config) => {
    config.quietHours = { timeZone: "UTC", startHour: 0, endHour: 0 };
  });
  const claim: BrowserEvidenceClaim = {
    run: "RUN-AAAA" as BrowserEvidenceClaim["run"],
    lease: "00000000-0000-4000-8000-000000000024",
    expiresAt: new Date(Date.now() + 90_000).toISOString(),
    target,
  };
  const origin = browserEvidenceDestination(target)!;
  let visits = 0;
  await harness.context.route(
    (url) => url.origin === origin.origin,
    (route) => {
      visits += 1;
      if (
        options.detail &&
        target.kind === "missing_order" &&
        route.request().url() ===
          "https://www.amazon.com/your-orders/order-details?orderID=" +
            target.orderNumber
      )
        return route.fulfill({
          contentType: "text/html",
          body: options.detail,
        });
      if (!browserEvidenceUrlMatches(target, route.request().url()))
        return route.fulfill({ status: 404 });
      return route.fulfill({ contentType: "text/html", body: html });
    },
  );
  const requests: BrowserEvidenceRequest[] = [];
  const results: BrowserEvidenceResult[] = [];
  let given = false;
  harness.mock.setEvidence(
    (request) => {
      requests.push(request);
      switch (request.action) {
        case "claim": {
          const next = given ? null : claim;
          given = true;
          return { action: "claim", version: 1, claim: next };
        }
        case "check":
          return {
            action: "check",
            version: 1,
            accepted:
              !options.revokedBeforeNavigation &&
              !(
                options.revokeAfterHistory &&
                requests.filter((x) => x.action === "check").length >= 3
              ),
          };
        case "report":
          results.push(request.result);
          return { action: "report", version: 1, accepted: true };
        default:
          throw new Error(`Unexpected evidence action: ${request.action}`);
      }
    },
    options.receiptPreview,
    Boolean(options.detail),
  );
  return {
    harness,
    visits: () => visits,
    results,
    requests,
    async start() {
      const page = await connect(harness);
      await page.close();
    },
  };
}

test("bound retailer evidence observes only the exact requested order", async () => {
  const target = {
    kind: "missing_order",
    accountIdentityDigest: await sha256Hex("ebay:fixture-buyer"),
    orderNumber,
    page: 9,
  } as const;
  const fixture = await setup(
    target,
    `
    <title>Purchase history</title>
    <nav id="gh-ug"><a href="https://www.ebay.com/usr/fixture-buyer">Profile</a></nav>
    <main>
      <h1>Purchase history</h1>
      <a href="https://vod.ebay.com/vod/FetchOrderDetails?orderId=${orderNumber}">View order details</a>
      <button>Buy this item again</button>
      <p>Synthetic private detail that should never be uploaded</p>
    </main>`,
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([
        {
          kind: "missing_order",
          orderFound: true,
          accountIdentityDigest: target.accountIdentityDigest,
          finalUrl: browserEvidenceDestination(target)!.href,
          hasNextPage: false,
        },
      ]);
    expect(
      fixture.requests
        .map((request) => request.action)
        .filter((action) => action !== "claim"),
    ).toEqual(["check", "check", "report"]);
    expect(fixture.harness.mock.clips).toEqual([]);
    expect(fixture.harness.mock.uploads.size).toBe(0);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("refuses an account switch even when the exact order appears", async () => {
  const fixture = await setup(
    {
      kind: "missing_order",
      accountIdentityDigest: await sha256Hex("ebay:fixture-buyer"),
      orderNumber,
      page: 1,
    },
    `
    <title>Purchase history</title>
    <nav id="gh-ug"><a href="https://www.ebay.com/usr/someone-else">Profile</a></nav>
    <main><h1>Purchase history</h1>
    <a href="https://vod.ebay.com/vod/FetchOrderDetails?orderId=${orderNumber}">View order details</a></main>`,
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "identity" }]);
    expect(fixture.harness.mock.clips).toEqual([]);
  } finally {
    await fixture.harness.cleanup();
  }
});

for (const [carrier, trackingNumber] of [
  ["ups", "1Z0000000000000000"],
  ["usps", "9400000000000000000000"],
  ["fedex", "999000000001"],
] as const) {
  test(`collects only matching ${carrier} tracking evidence`, async () => {
    const target = {
      kind: "carrier_tracking",
      carrier,
      trackingNumber,
    } as const;
    const fixture = await setup(
      target,
      `<title>Tracking</title><main>
        <p data-testid="tracking-number">${trackingNumber}</p>
        <p data-testid="tracking-status">Delivered</p>
        <button>Change delivery</button>
      </main>`,
    );
    try {
      await fixture.start();
      await expect
        .poll(() => fixture.results)
        .toEqual([
          {
            kind: "carrier_tracking",
            trackingNumber,
            status: "delivered",
            finalUrl: browserEvidenceDestination(target)!.href,
          },
        ]);
      expect(fixture.harness.mock.clips).toEqual([]);
    } finally {
      await fixture.harness.cleanup();
    }
  });
}

test("revocation after claim blocks the first external request", async () => {
  const fixture = await setup(
    {
      kind: "carrier_tracking",
      carrier: "ups",
      trackingNumber: "1Z0000000000000000",
    },
    "<title>Tracking</title>",
    { revokedBeforeNavigation: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() =>
        fixture.requests.some((request) => request.action === "check"),
      )
      .toBe(true);
    expect(fixture.visits()).toBe(0);
    expect(fixture.results).toEqual([]);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("missing Chrome permission returns a manual fallback without opening the tracker", async () => {
  const fixture = await setup(
    {
      kind: "carrier_tracking",
      carrier: "usps",
      trackingNumber: "9400000000000000000000",
    },
    "<title>Tracking</title>",
    { restricted: true },
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([{ kind: "refused", reason: "permission" }]);
    expect(fixture.visits()).toBe(0);
  } finally {
    await fixture.harness.cleanup();
  }
});

test("checks a single Amazon order with an exact signed-in profile", async () => {
  const profile = "amzn1.account.SYNTHETIC1234";
  const target = {
    kind: "missing_order",
    accountIdentityDigest: await sha256Hex("amazon:" + profile),
    orderNumber: "123-1234567-1234567",
    page: 1,
  } as const;
  const fixture = await setup(
    target,
    `<nav id="nav-al-your-account"><a href="/gp/profile/${profile}">Profile</a></nav><main><h1>Your Orders</h1><a href="/your-orders/order-details?orderID=${target.orderNumber}">Details</a></main>`,
  );
  try {
    await fixture.start();
    await expect
      .poll(() => fixture.results)
      .toEqual([
        {
          kind: "missing_order",
          orderFound: true,
          accountIdentityDigest: target.accountIdentityDigest,
          finalUrl: browserEvidenceDestination(target)!.href,
          hasNextPage: false,
        },
      ]);
    expect(fixture.harness.mock.clips).toEqual([]);
  } finally {
    await fixture.harness.cleanup();
  }
});

for (const receiptPreview of [false, true])
  test(
    receiptPreview
      ? "displays the accepted receipt preview in companion activity"
      : "omits receipt fields for a legacy Worker",
    async () => {
      const target = {
        kind: "missing_order",
        accountIdentityDigest: await sha256Hex("ebay:fixture-buyer"),
        orderNumber,
        page: 1,
      } as const;
      const order = {
        "@context": "https://schema.org",
        "@type": "Order",
        orderNumber,
        orderStatus: "OrderDelivered",
        price: "24.70",
        priceCurrency: "USD",
        orderedItem: [
          {
            "@type": "OrderItem",
            orderQuantity: 2,
            orderedItem: { "@type": "Product", name: "Fixture Kettle" },
            priceSpecification: {
              "@type": "UnitPriceSpecification",
              price: "12.35",
              priceCurrency: "USD",
            },
          },
        ],
      };
      const fixture = await setup(
        target,
        `
    <title>Purchase history</title><script type="application/ld+json">${JSON.stringify(order)}</script>
    <nav id="gh-ug"><a href="https://www.ebay.com/usr/fixture-buyer">Profile</a></nav>
    <main><h1>Purchase history</h1>
      <a href="https://vod.ebay.com/vod/FetchOrderDetails?orderId=${orderNumber}">View order details</a>
      <p>Private note</p>
    </main>`,
        { receiptPreview },
      );
      try {
        await fixture.start();
        if (!receiptPreview) {
          await expect
            .poll(() => fixture.results)
            .toMatchObject([{ kind: "missing_order", orderFound: true }]);
          expect(fixture.results[0]).not.toHaveProperty("receipt");
          return;
        }
        await expect
          .poll(() => fixture.results)
          .toMatchObject([
            {
              kind: "missing_order",
              receipt: {
                currency: "USD",
                orderNumber,
                totalMinor: 2470,
                lines: [
                  { title: "Fixture Kettle", quantity: 2, unitMinor: 1235 },
                ],
              },
            },
          ]);
        const panel = await fixture.harness.context.newPage();
        await panel.goto(
          "chrome-extension://" +
            fixture.harness.extensionId +
            "/options.html?surface=sidepanel",
        );
        await expect(
          panel.getByText("2 × Fixture Kettle · $24.70"),
        ).toBeVisible();
        await expect(
          panel.getByText("Preview only", { exact: true }),
        ).toBeVisible();
        expect(JSON.stringify(fixture.requests)).not.toContain("Private note");
        expect(fixture.harness.mock.clips).toEqual([]);
      } finally {
        await fixture.harness.cleanup();
      }
    },
  );

for (const mode of ["supported", "revoked", "switched", "legacy"] as const) {
  test("Amazon history to authorized detail: " + mode, async () => {
    const account = "A1234567890";
    const nav = (id: string) =>
      `<div id="a-page"><script type="text/javascript">/* $Nav.declare('config.fixedBarBeacon', { customerId: "${id}" }) */</script></div>`;
    const order = "123-1234567-1234567";
    const target = {
      kind: "missing_order",
      accountIdentityDigest: await sha256Hex("amazon:" + account),
      orderNumber: order,
      page: 1,
    } as const;
    const fixture = await setup(
      target,
      nav(account) +
        `<section class="your-orders-content-container"><h1>Your Orders</h1><a href="/your-orders/order-details?orderID=${order}&ref=discard">Details</a></section>`,
      {
        receiptPreview: true,
        revokeAfterHistory: mode === "revoked",
        ...(mode === "legacy"
          ? {}
          : {
              detail:
                nav(mode === "switched" ? "A9876543210" : account) +
                `<main>Order placed January 5, 2031 Order # ${order}<div>Grand Total: $4.25</div><section data-component="shipments"><h4>Delivered yesterday</h4><div data-component="purchasedItems"><a href="/dp/SYN0000001">Fixture</a><span data-component="unitPrice">$4.00 $4.00</span></div></section></main>`,
            }),
      },
    );
    try {
      await fixture.start();
      if (mode === "revoked") {
        await expect
          .poll(
            () => fixture.requests.filter((r) => r.action === "check").length,
          )
          .toBeGreaterThanOrEqual(3);
        expect(fixture.results).toHaveLength(0);
      } else {
        await expect.poll(() => fixture.results.length).toBe(1);
        expect(fixture.results[0]).toMatchObject(
          mode === "switched"
            ? { kind: "refused", reason: "identity" }
            : { kind: "missing_order", orderFound: true },
        );
        const report = fixture.requests.find((r) => r.action === "report");
        expect(Boolean(report?.detail)).toBe(mode === "supported");
      }
      expect(fixture.visits()).toBe(
        mode === "legacy" || mode === "revoked" ? 1 : 2,
      );
    } finally {
      await fixture.harness.cleanup();
    }
  });
}
