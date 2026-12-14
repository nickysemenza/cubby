import { expect, test, type Page } from "@playwright/test";

import { safeOrderDetailUrl } from "../src/deny-list.ts";
import {
  ACCOUNT,
  connect,
  FIRST_ORDER,
  launch,
  LIST_URL,
  orderCard,
  orderPage,
  orderUrl,
  passiveClips,
  PNG,
  popupFor,
  quiet,
  SECOND_ORDER,
  THIRD_ORDER,
  visit,
  type Harness,
} from "./harness.ts";
import { policy } from "./mock-cubby.ts";

/**
 * Guards from the second cross-check of the 0.9.0 companion: fresh policy
 * for passive capture, safe order-list links, store-only thumbnails, the
 * exact "Remember" scope, list classification, JSON-LD in the receipt
 * fingerprint, token-like product-link values, and a sync bound to its
 * connection before it waits. Every page is a synthetic fixture and Cubby is
 * the local mock.
 */

/** Approves `domains` for capture, as "Remember" in the popup would. */
const approve = (harness: Harness, domains = ["shop.example"]) =>
  harness.mock.setConfig((config) => {
    config.approvedDomains = domains;
    config.settings.approvedDomains = domains;
  });

/** Ages the worker's cached config, so its next sync asks Cubby again. */
const staleConfig = (harness: Harness) =>
  harness.worker.evaluate(async () => {
    const { config } = await chrome.storage.local.get("config");
    await chrome.storage.local.set({
      config: {
        ...(config as Record<string, unknown>),
        syncedAt: new Date(0).toISOString(),
      },
    });
  });

/** Sends `body` to the worker for the tab showing `url`, as the popup does. */
const message = <T>(
  options: Page,
  url: string,
  body: Record<string, unknown>,
) =>
  options.evaluate(
    async ({ url, body }) => {
      const [tab] = (await chrome.tabs.query({})).filter(
        (candidate) => candidate.url === url,
      );
      return chrome.runtime.sendMessage({ ...body, tabId: tab!.id });
    },
    { url, body },
  ) as Promise<T>;

const clipBody = (harness: Harness, index = 0) =>
  harness.mock.callsTo("clip")[index]!.body as Record<string, unknown>;

/** An order-list card whose one detail link is `href`. */
const cardLinking = (orderId: string, href: string) => `
<div class="order-card">
  <h2>Order #${orderId}</h2>
  <p>Delivered January 15, 2026 · $12.00</p>
  <a href="${href}">View order</a>
</div>`;

const listOf = (cards: string) =>
  `<!doctype html><html><head><title>Orders - Shop Example</title></head><body><main><h1>Orders</h1>${cards}</main></body></html>`;

test("passive capture decides on fresh config, and re-checks the whole policy after staging", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    approve(harness);
    await connect(harness);
    // Cubby turns passive capture off for the store; the worker's copy is
    // old enough that the next capture must ask again before reading.
    harness.mock.setConfig((config) => {
      config.vendorAccounts[0]!.passiveCapture = policy(false);
    });
    await staleConfig(harness);
    const before = harness.mock.configResponses.length;
    await visit(harness, orderUrl(FIRST_ORDER));
    await quiet(3_500);
    expect(passiveClips(harness)).toHaveLength(0);
    expect(harness.mock.configResponses.length).toBeGreaterThan(before);

    // On again; this time Cubby unapproves the store while the line
    // pictures stage, so the clip is never sent.
    harness.mock.setConfig((config) => {
      config.vendorAccounts[0]!.passiveCapture = policy(true);
    });
    await staleConfig(harness);
    let staging = 0;
    await harness.context.route(
      "https://cdn.shop.example/**",
      async (route) => {
        // The worker staging a line picture, not the page showing it.
        if (route.request().serviceWorker() && ++staging === 1) {
          approve(harness, []);
          await staleConfig(harness);
        }
        await route.fulfill({ contentType: "image/png", body: PNG });
      },
    );
    await visit(harness, orderUrl(SECOND_ORDER));
    await expect.poll(() => staging, { timeout: 15_000 }).toBeGreaterThan(0);
    await quiet(3_000);
    expect(passiveClips(harness)).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("order-list detail links that act, sign in, carry secrets or leave the store are never read", async () => {
  const harness = await launch("consented");
  try {
    await harness.serve(
      LIST_URL,
      listOf(
        [
          cardLinking("AB201", "/orders/AB201%252Fcancel"),
          cardLinking("AB202", "/orders/view?id=member%40example.com"),
          cardLinking("AB203", "/orders/AB203?token=SYNTHETIC"),
          cardLinking("AB204", "/orders/AB204?ref=%2Flogout"),
          cardLinking("AB205", "/orders/AB205/%E0%A4%A"),
          cardLinking("AB206", "https://other-store.example/orders/AB206"),
          cardLinking("AB207", "/orders/AB207"),
        ].join(""),
      ),
    );
    const options = await connect(harness);
    await visit(harness, LIST_URL);
    expect(
      await message(options, LIST_URL, { type: "missing-orders" }),
    ).toMatchObject({ ok: true, visible: 1 });
    expect(harness.mock.callsTo("missing-orders")[0]!.body).toMatchObject({
      orderIds: ["AB207"],
    });
  } finally {
    await harness.cleanup();
  }

  // The worker checks each link again before a tab opens.
  const list = `${ACCOUNT}/orders`;
  for (const unsafe of [
    `${ACCOUNT}/orders/AB201%252Fcancel`,
    `${ACCOUNT}/orders/AB202%2Freorder`,
    `${ACCOUNT}/orders/view?id=member%40example.com`,
    `${ACCOUNT}/orders/view?id=member%2540example.com`,
    `${ACCOUNT}/orders/AB203?sig=SYNTHETIC`,
    `${ACCOUNT}/orders/AB203?Session=SYNTHETIC`,
    `${ACCOUNT}/orders/AB204/%E0%A4%A`,
    `${ACCOUNT}/orders/AB205/returns`,
    `https://other-store.example/orders/AB206`,
    `https://blocked.shop.example/orders/AB207`,
    `http://account.shop.example/orders/AB208`,
    `https://user:pw@account.shop.example/orders/AB209`,
  ])
    expect(
      safeOrderDetailUrl(unsafe, list, ["blocked.shop.example"]),
      unsafe,
    ).toBe(false);
  for (const safe of [
    `${ACCOUNT}/orders/9000001234567`,
    `${ACCOUNT}/orders?id=AB123`,
    `https://shop.example/account/orders/AB-123`,
    `${ACCOUNT}/orders/AB123/confirmation`,
  ])
    expect(safeOrderDetailUrl(safe, list, ["blocked.shop.example"]), safe).toBe(
      true,
    );
});

test("order line thumbnails stage public CDNs and never fetch denied hosts", async () => {
  const harness = await launch("consented");
  try {
    const hits: string[] = [];
    for (const host of ["denied-cdn.example", "static-cdn.example"])
      await harness.context.route(`https://${host}/**`, async (route) => {
        // Only the worker's own fetches; the page itself shows its images.
        if (route.request().serviceWorker())
          hits.push(new URL(route.request().url()).hostname);
        await route.fulfill({ contentType: "image/png", body: PNG });
      });
    harness.mock.setConfig((config) => {
      config.effectiveDeniedDomains.push("denied-cdn.example");
    });
    const page = orderUrl(FIRST_ORDER);
    await harness.serve(
      page,
      (await orderPage(FIRST_ORDER))
        .replace(
          "https://cdn.shop.example/files/mug.png?v=1&sig=SIGNED-image",
          "https://denied-cdn.example/pixel.png?uid=SYNTHETIC",
        )
        .replace(
          "https://cdn.shop.example/files/tea.png",
          "https://static-cdn.example/files/tea.png",
        ),
    );
    const options = await connect(harness);
    await visit(harness, page);
    expect(
      await message(options, page, { type: "clip", destination: "order" }),
    ).toMatchObject({ ok: true });
    // The denied host was never requested; the public commerce CDN was.
    expect(hits).toEqual(["static-cdn.example"]);
    const lines = clipBody(harness)["lineEvidence"] as {
      title: string;
      stagedMediaKey?: string;
    }[];
    expect(
      lines.map((line) => [line.title, Boolean(line.stagedMediaKey)]),
    ).toEqual([
      ["Synthetic Mug", false],
      ["Synthetic Tea Tin", true],
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("order list cards with #number and card-wrapping links classify as order_list", async () => {
  const harness = await launch("consented");
  try {
    const listPage = `${ACCOUNT}/orders`;
    await harness.serve(
      listPage,
      `<!doctype html><html><head><title>Purchase Synthetic Mug and 2 other items</title></head><body>
        <h1>Orders</h1>
        <div class="order-grid">
          <div class="card">
            <a href="/orders/9000001234567?region_country=US">
              <div>Delivered April 4</div>
              <div>#501234 · $42.00 USD</div>
            </a>
            <button type="button">Buy again</button>
          </div>
          <div class="card">
            <a href="/orders/9000001234568?region_country=US">
              <div>Delivered March 12, 2026</div>
              <div>#501235 · $19.50 USD</div>
            </a>
            <button type="button">Buy again</button>
          </div>
        </div>
      </body></html>`,
    );
    const options = await connect(harness);
    const tab = await visit(harness, listPage);
    await popupFor(options, tab);
    await expect(options.locator("#backfill")).toBeVisible();
    await expect(options.locator("#backfill-status")).toContainText(
      "2 of 2 orders on this page",
    );
    await expect(options.locator("#clipper")).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("persistent mini-cart sidebars and Item(s) Subtotal summary rows are excluded from order lines", async () => {
  const harness = await launch("consented");
  try {
    const page = orderUrl(FIRST_ORDER);
    await harness.serve(
      page,
      `<!doctype html><html><head><title>Order Details</title></head><body>
        <main>
          <h1>Order #${FIRST_ORDER}</h1>
          <table>
            <tr><td>Item(s) Subtotal:</td><td>$19.00</td></tr>
            <tr><td>Grand Total:</td><td>$19.00</td></tr>
          </table>
          <ul>
            <li class="order-item">
              <a href="/products/whisk">Synthetic Steel Whisk</a>
              <span>$14.00</span>
            </li>
            <li class="order-item">
              <a href="/products/ladle">Synthetic Soup Ladle</a>
              <span>$5.00</span>
            </li>
          </ul>
        </main>
        <aside id="orderReviewContainer" class="order-summary">
          <div id="viewContent"><p>Refund issued: $5.00</p></div>
        </aside>
        <div id="ewc-content" class="cart-sidebar">
          <p>3 items $21.50</p>
          <ul>
            <li>
              <span>Out of stock</span>
              <span>$2.50/lb</span>
              <select><option>2</option></select>
            </li>
            <li>
              <span>Synthetic Cart Beverage</span>
              <span>$6.00</span>
              <select><option>1</option></select>
            </li>
          </ul>
        </div>
      </body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, page);
    expect(
      await message(options, page, { type: "clip", destination: "order" }),
    ).toMatchObject({ ok: true });
    const lines = clipBody(harness)["lineEvidence"] as { title: string }[];
    expect(lines.map((line) => line.title)).toEqual([
      "Synthetic Steel Whisk",
      "Synthetic Soup Ladle",
    ]);
    const text = String(clipBody(harness)["compactText"] ?? "");
    expect(text).not.toContain("Synthetic Cart Beverage");
    expect(text).toContain("Refund issued");
  } finally {
    await harness.cleanup();
  }
});

test("Remember on a www host shows and sends the domain without www", async () => {
  const harness = await launch("consented");
  try {
    const listing = "https://www.shop.example.test/products/synthetic-kettle";
    await harness.serve(
      listing,
      `<!doctype html><html><head><title>Synthetic Kettle</title><meta property="og:type" content="product" /><meta property="og:title" content="Synthetic Kettle" /></head><body><h1>Synthetic Kettle</h1><p>Price $17.99</p></body></html>`,
    );
    harness.mock.setConfig((config) => {
      config.settings.livePopupMemory = false;
    });
    const options = await connect(harness);
    const product = await visit(harness, listing);
    await popupFor(options, product);
    await expect(options.locator("#remember-label")).toHaveText(
      "Remember shop.example.test for future captures",
    );
    await options
      .getByLabel("Remember shop.example.test for future captures")
      .check();
    await options.getByRole("button", { name: "Save product" }).click();
    await expect(options.locator("#clip-result")).toContainText(
      "Saved product",
    );
    expect(clipBody(harness)).toMatchObject({
      approveDomain: true,
      approveDomainScope: "shop.example.test",
    });
  } finally {
    await harness.cleanup();
  }
});

test("a one-card /orders list linking to /orders?id= is a list, never a passive order", async () => {
  const harness = await launch("consented");
  try {
    await harness.serve(
      LIST_URL,
      listOf(`
<div class="order-card">
  <h2>Order #AB123</h2>
  <p>Receipt · Order total $40.10</p>
  <a href="/orders?id=AB123">View order</a>
</div>`),
    );
    approve(harness);
    const options = await connect(harness);
    await visit(harness, LIST_URL);
    await expect
      .poll(async () => {
        const detected = await message<{
          kind: string;
          orderId: string | null;
        }>(options, LIST_URL, { type: "detect" });
        return [detected.kind, detected.orderId];
      })
      .toEqual(["order_list", null]);
    await quiet(3_500);
    expect(harness.mock.clips).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("a JSON-LD-only status change is a new receipt for passive capture", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    const page = orderUrl(FIRST_ORDER);
    const withStatus = async (status: string) =>
      (await orderPage(FIRST_ORDER)).replace(
        "</head>",
        `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Order","orderNumber":"${FIRST_ORDER}","orderStatus":${status},"price":"40.10","priceCurrency":"USD"}</script></head>`,
      );
    await harness.serve(
      page,
      await withStatus('"https://schema.org/OrderProcessing"'),
    );
    approve(harness);
    await connect(harness);
    await visit(harness, page);
    await expect.poll(() => passiveClips(harness).length).toBe(1);

    // Cancelled, as a list: the page's text is unchanged.
    await harness.serve(
      page,
      await withStatus('["https://schema.org/OrderCancelled"]'),
    );
    await visit(harness, page);
    await expect.poll(() => passiveClips(harness).length).toBe(2);

    // Returned, as an object.
    await harness.serve(
      page,
      await withStatus(
        '{"@type":"OrderStatus","@id":"https://schema.org/OrderReturned"}',
      ),
    );
    await visit(harness, page);
    await expect.poll(() => passiveClips(harness).length).toBe(3);
    const prints = passiveClips(harness).map((clip) => clip.receiptFingerprint);
    expect(new Set(prints).size).toBe(3);

    // The same receipt again sends nothing.
    await visit(harness, page);
    await quiet(3_500);
    expect(passiveClips(harness)).toHaveLength(3);
  } finally {
    await harness.cleanup();
  }
});

test("a product link never keeps a token-like sku or variant", async () => {
  const harness = await launch("consented");
  try {
    const page = orderUrl(FIRST_ORDER);
    await harness.serve(
      page,
      (await orderPage(FIRST_ORDER))
        .replace(
          '<a\n              href="/products/synthetic-mug?variant=40001&utm_source=mail&sig=SIGNED-product"',
          '<a\n              href="/products/synthetic-mug?variant=0123456789abcdef0123456789abcdef&sku=SYN-MUG-L"',
        )
        .replace(
          '<a href="/products/synthetic-tea">Synthetic Tea Tin</a>',
          '<a href="/products/synthetic-tea?sku=AbCdEfGhIjKlMnOpQrStUvWx&variant=40002">Synthetic Tea Tin</a>',
        ),
    );
    const options = await connect(harness);
    await visit(harness, page);
    expect(
      await message(options, page, { type: "clip", destination: "order" }),
    ).toMatchObject({ ok: true });
    const lines = clipBody(harness)["lineEvidence"] as {
      productUrl?: string;
    }[];
    expect(lines.map((line) => line.productUrl)).toEqual([
      "https://account.shop.example/products/synthetic-mug?sku=SYN-MUG-L",
      "https://account.shop.example/products/synthetic-tea?variant=40002",
    ]);
    const sent = JSON.stringify(clipBody(harness));
    expect(sent).not.toContain("0123456789abcdef0123456789abcdef");
    expect(sent).not.toContain("AbCdEfGhIjKlMnOpQrStUvWx");
  } finally {
    await harness.cleanup();
  }
});

test("a sync that waits on the runner lock never inherits a replacement connection", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await visit(harness, LIST_URL);
    // Something else holds the runner lock while the member clicks Sync.
    await harness.worker.evaluate(() => {
      void navigator.locks.request(
        "cubby-runner",
        () =>
          new Promise<void>((resolve) => {
            (globalThis as { releaseRunner?: () => void }).releaseRunner =
              resolve;
          }),
      );
    });
    const opened: string[] = [];
    harness.context.on("page", (page) => opened.push(page.url()));
    expect(
      await message(options, LIST_URL, {
        type: "sync-orders",
        mode: "sync",
        orderIds: [FIRST_ORDER, SECOND_ORDER, THIRD_ORDER],
      }),
    ).toMatchObject({ ok: true, started: 3 });
    // Another account's code is pasted while the batch waits.
    await options.evaluate(async () => {
      const { connection } = await chrome.storage.local.get("connection");
      await chrome.storage.local.set({
        connection: {
          ...(connection as Record<string, unknown>),
          token: `cct_${"U".repeat(43)}`,
        },
      });
    });
    await harness.worker.evaluate(() =>
      (globalThis as { releaseRunner?: () => void }).releaseRunner?.(),
    );
    await quiet(6_000);
    expect(harness.mock.clips).toHaveLength(0);
    expect(opened).toHaveLength(0);
    // The new key was never presented: Cubby never refused it.
    expect(
      await harness.worker.evaluate(
        async () =>
          (
            (await chrome.storage.local.get("connection"))["connection"] as {
              refusedAt: string | null;
            }
          ).refusedAt,
      ),
    ).toBeNull();
  } finally {
    await harness.cleanup();
  }
});

test("order-list rows keep hyphens, so AB-123 and AB123 are two orders", async () => {
  const harness = await launch("consented");
  try {
    await harness.serve(
      LIST_URL,
      listOf(
        cardLinking("AB-123", "/orders/9000000000001") +
          cardLinking("AB123", "/orders/9000000000002") +
          orderCard(FIRST_ORDER),
      ),
    );
    const options = await connect(harness);
    await visit(harness, LIST_URL);
    expect(
      await message(options, LIST_URL, { type: "missing-orders" }),
    ).toMatchObject({ ok: true, visible: 3 });
    expect(harness.mock.callsTo("missing-orders")[0]!.body).toMatchObject({
      orderIds: ["AB-123", "AB123", FIRST_ORDER],
    });
  } finally {
    await harness.cleanup();
  }
});

test("div-grid order lines are read while recommendation carousels are excluded", async () => {
  const harness = await launch("consented");
  try {
    const page = orderUrl(FIRST_ORDER);
    await harness.serve(
      page,
      `<!doctype html><html><head><title>Order Details</title></head><body>
        <main>
          <h1>Order #${FIRST_ORDER}</h1>
          <div class="summary-grid">
            <div>Item(s) Subtotal: $64.50</div>
            <div>Grand Total: $64.50</div>
          </div>
          <div class="shipment-items">
            <div class="item-grid-row">
              <div class="col-left">
                <a href="/dp/SYN0000001"><img src="https://cdn.shop.example/files/mug.png" width="80" height="80" alt="Synthetic Ceramic Pour-Over" /></a>
              </div>
              <div class="col-right">
                <div class="title-row"><a href="/dp/SYN0000001?ref=od_item">Synthetic Ceramic Pour-Over</a></div>
                <div class="price-row">$42.50</div>
              </div>
            </div>
            <div class="item-grid-row">
              <div class="col-left">
                <a href="/products/synthetic-filters"><img src="https://cdn.shop.example/files/tea.png" width="80" height="80" alt="Synthetic Paper Filters" /></a>
              </div>
              <div class="col-right">
                <div class="title-row"><a href="/products/synthetic-filters">Synthetic Paper Filters</a></div>
                <div class="price-row">$22.00</div>
              </div>
            </div>
          </div>
          <section class="recommendations-box">
            <h2>Pick up where you left off</h2>
            <div class="store-carousel-viewport">
              <ol class="store-carousel">
                <li class="store-carousel-card">
                  <a href="/dp/REC0000009">Synthetic Recommended Novel</a>
                  <span>$18.99</span>
                </li>
              </ol>
            </div>
          </section>
          <aside id="orderReviewContainer"><p>Refund issued: $5.00</p></aside>
        </main>
      </body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, page);
    expect(
      await message(options, page, { type: "clip", destination: "order" }),
    ).toMatchObject({ ok: true });
    const lines = clipBody(harness)["lineEvidence"] as {
      title: string;
      amount?: number;
      productUrl?: string;
      stagedMediaKey?: string;
    }[];
    expect(
      lines.map((line) => [
        line.title,
        line.amount,
        Boolean(line.stagedMediaKey),
      ]),
    ).toEqual([
      ["Synthetic Ceramic Pour-Over", 42.5, true],
      ["Synthetic Paper Filters", 22, true],
    ]);
    expect(lines[0]?.productUrl).toBe(
      "https://account.shop.example/dp/SYN0000001",
    );
    expect(String(clipBody(harness)["compactText"] ?? "")).toContain(
      "Refund issued",
    );
  } finally {
    await harness.cleanup();
  }
});

test("div-grid discovery keeps existing row totals/qty, rejects recommendation/total money, and ignores cross-origin seller links", async () => {
  const harness = await launch("consented");
  try {
    const page = orderUrl(SECOND_ORDER);
    await harness.serve(
      page,
      `<!doctype html><html><head><title>Order Details</title></head><body>
        <main>
          <h1>Order #${SECOND_ORDER}</h1>
          <table>
            <tr class="order-item">
              <td>
                <div>
                  <a href="/products/synthetic-cups">Synthetic Espresso Cups</a>
                  <span>$7.50</span>
                </div>
              </td>
              <td>Qty: 2</td>
              <td>$15.00</td>
            </tr>
          </table>
          <div class="grid-item-row">
            <a href="https://thirdparty-seller.example/profile/alice%40example.com">Third-Party Seller</a>
            <a href="/dp/SYN0000044">Synthetic Milk Pitcher</a>
            <span>$28.00</span>
          </div>
          <div class="variant-group">
            <div class="variant-row-a">
              <a href="/products/synthetic-shirt?variant=small">Synthetic Linen Shirt S</a>
              <span>$32.00</span>
            </div>
            <div class="variant-row-b">
              <img src="https://cdn.shop.example/files/mug.png" width="80" height="80" alt="Shirt M" />
              <a href="/products/synthetic-shirt?variant=medium">Synthetic Linen Shirt M</a>
              <span>$34.00</span>
            </div>
          </div>
          <div class="orphan-wrapper">
            <div class="unpriced-link"><a href="/dp/SYN0000099">Synthetic Unpriced Note</a></div>
            <div class="summary-block">Subtotal -$109.00</div>
          </div>
          <div class="orphan-section-wrapper">
            <div class="unpriced-link"><a href="/dp/SYN0000098">Synthetic Second Unpriced</a></div>
            <section>Shipping: $12.00</section>
          </div>
          <a href="/products/alice%40example.com">Synthetic Bad Link</a>
          <img src="https://cdn.shop.example/u/alice%2540example.com.png" width="80" height="80" alt="Bad Image" />
          <section class="recs-block">
            <h2>Customers also bought <a href="/recommendations">See all</a></h2>
            <div class="rec-card">
              <h3><a href="/dp/REC0000088">Synthetic Suggested Grinder</a></h3>
              <span>$59.00</span>
            </div>
            <div class="rec-card">
              <h3><a href="/dp/REC0000089">Synthetic Suggested Scale</a></h3>
              <span>$39.00</span>
            </div>
            <ul>
              <li>
                <a href="/dp/REC0000090">Synthetic Suggested Tamper</a>
                <span>$24.00</span>
              </li>
            </ul>
          </section>
          <section class="purchased-after-recs">
            <div class="grid-item-row">
              <a href="/dp/SYN0000055">Special Delivery (Paperback)</a>
              <span>$19.00</span>
            </div>
          </section>
        </main>
      </body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, page);
    expect(
      await message(options, page, { type: "clip", destination: "order" }),
    ).toMatchObject({ ok: true });
    const lines = clipBody(harness)["lineEvidence"] as {
      title: string;
      amount?: number;
      quantity?: number;
      productUrl?: string;
    }[];
    expect(lines).toEqual([
      expect.objectContaining({
        title: "Synthetic Espresso Cups",
        quantity: 2,
        amount: 15,
        productUrl: "https://account.shop.example/products/synthetic-cups",
      }),
      expect.objectContaining({
        title: "Synthetic Milk Pitcher",
        amount: 28,
        productUrl: "https://account.shop.example/dp/SYN0000044",
      }),
      expect.objectContaining({
        title: "Synthetic Linen Shirt S",
        amount: 32,
        productUrl:
          "https://account.shop.example/products/synthetic-shirt?variant=small",
      }),
      expect.objectContaining({
        title: "Synthetic Linen Shirt M",
        amount: 34,
        productUrl:
          "https://account.shop.example/products/synthetic-shirt?variant=medium",
      }),
      expect.objectContaining({
        title: "Special Delivery (Paperback)",
        amount: 19,
        productUrl: "https://account.shop.example/dp/SYN0000055",
      }),
    ]);
    expect(JSON.stringify(clipBody(harness))).not.toContain("alice%40example");
    expect(JSON.stringify(clipBody(harness))).not.toContain(
      "alice%2540example",
    );
    expect(JSON.stringify(clipBody(harness))).not.toContain(
      "thirdparty-seller.example",
    );
  } finally {
    await harness.cleanup();
  }
});

test("order list links matched orders to Cubby and does not claim unresolved stores are in Cubby", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.orders.set(FIRST_ORDER, {
      status: "complete",
      purchaseShortcode: "PUR-SYN23",
    });
    harness.mock.orders.set(SECOND_ORDER, {
      status: "needs_enrichment",
      purchaseShortcode: "PUR-SYN22",
      unlinkedItemCount: 1,
    });
    const options = await connect(harness);
    const tab = await visit(harness, LIST_URL);
    await popupFor(options, tab);
    await expect(options.locator("#backfill")).toBeVisible();
    await expect(options.locator("#backfill-matched li")).toHaveCount(2);
    const firstLink = options
      .locator("#backfill-matched a")
      .filter({ hasText: "PUR-SYN23 ↗" });
    await expect(firstLink).toHaveAttribute(
      "href",
      `${harness.mock.origin}/PUR-SYN23`,
    );
    const secondApp = options
      .locator("#backfill-matched li")
      .nth(1)
      .getByRole("link", { name: "App" });
    await expect(secondApp).toHaveAttribute("href", "cubby://entity/PUR-SYN22");

    // An order list on a store Cubby could not resolve must never say
    // "All N orders on this page are in Cubby."
    const unknownList = "https://unknown-store.example/orders";
    await harness.serve(
      unknownList,
      listOf(
        cardLinking("UK-101", "/orders/UK-101") +
          cardLinking("UK-102", "/orders/UK-102"),
      ),
    );
    const unknownTab = await visit(harness, unknownList);
    await popupFor(options, unknownTab);
    await expect(options.locator("#backfill")).toBeVisible();
    await expect(options.locator("#backfill-status")).toHaveText(
      "Cubby doesn’t have a matching store for this site yet.",
    );
    await expect(options.locator("#backfill-sync")).toBeHidden();
    await expect(options.locator("#backfill-matched")).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("split-line order heading + #id captures passively, and non-semantic support link clusters drop without hiding refund notices", async () => {
  const harness = await launch("consented");
  try {
    const orderId = "SYN-77410022";
    const page = `https://store.example.test/orders/${orderId}`;
    await harness.serve(
      page,
      `<!doctype html><html><head><title>Order Details</title></head><body>
        <main>
          <header>
            <h1>Order details</h1>
            <p>#${orderId}</p>
          </header>
          <p>Placed Dec 12, 2026</p>
          <ul>
            <li class="order-item">
              <a href="/products/synthetic-bolt">Synthetic Brass Bolt</a>
              <span>Qty: 4</span>
              <span>$4.25 /each</span>
            </li>
          </ul>
          <p>Total: $17.00</p>
        </main>
        <div id="site-bottom">
          <p>Refund issued</p>
          <ul>
            <li><a href="/help/status">Check Order Status</a></li>
            <li><a href="/help/cancellation">Order Cancellation</a></li>
            <li><a href="/help/returns">Return Policy</a></li>
            <li><a href="/help/shipping">Shipping &amp; Delivery</a></li>
          </ul>
        </div>
      </body></html>`,
    );
    harness.mock.setConfig((config) => {
      config.approvedDomains = ["store.example.test"];
      config.settings.approvedDomains = ["store.example.test"];
    });
    await connect(harness);
    await visit(harness, page);
    // Passive capture runs both initial inspection and lightweight passive recheck.
    await expect
      .poll(() => harness.mock.clips.length, { timeout: 15_000 })
      .toBe(1);
    const body = clipBody(harness);
    expect(body["trigger"]).toBe("passive");
    const text = String(body["compactText"] ?? "");
    expect(text).not.toContain("Order Cancellation");
    expect(text).not.toContain("Return Policy");
    expect(text).toContain("Refund issued");
    const lines = body["lineEvidence"] as {
      title: string;
      quantity?: number;
      amount?: number;
      unitPrice?: number;
    }[];
    expect(lines).toEqual([
      expect.objectContaining({
        title: "Synthetic Brass Bolt",
        quantity: 4,
        unitPrice: 4.25,
      }),
    ]);
    // Explicit `/each` unit price with quantity > 1 must report `unitPrice`, not `amount`.
    expect(lines[0]?.amount).toBeUndefined();
  } finally {
    await harness.cleanup();
  }
});
