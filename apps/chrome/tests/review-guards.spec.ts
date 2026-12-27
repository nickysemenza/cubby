import { expect, test, type Page } from "@playwright/test";

import { safeOrderDetailUrl, storeSite } from "../src/deny-list.ts";
import {
  ACCOUNT,
  connect,
  FIRST_ORDER,
  launch,
  LIST_URL,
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

/**
 * Guards from cross-check reviews: fresh config for passive
 * capture, safe order-list link validation, store-only thumbnails, list
 * classification, JSON-LD in the receipt fingerprint, token-like product-link
 * values, and div-grid order lines. Every page is synthetic.
 */

/** Ages the worker's cached config; by default its next sync asks Cubby again. */
const staleConfig = (harness: Harness, ageMs = Date.now()) =>
  harness.worker.evaluate(async (ageMs) => {
    const { config } = await chrome.storage.local.get("config");
    await chrome.storage.local.set({
      config: {
        ...(config as Record<string, unknown>),
        syncedAt: new Date(Date.now() - ageMs).toISOString(),
      },
    });
  }, ageMs);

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

const listOf = (cards: string) =>
  `<!doctype html><html><head><title>Orders - Shop Example</title></head><body><main><h1>Orders</h1>${cards}</main></body></html>`;

test("passive capture re-checks the pause after staging, and asks Cubby before it reads a receipt", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    await connect(harness);
    // Paused while the line pictures stage, so the clip is never sent.
    const pause = (paused: boolean) =>
      harness.worker.evaluate(
        (paused) => chrome.storage.local.set({ paused }),
        paused,
      );
    let staging = 0;
    await harness.context.route(
      "https://cdn.shop.example/**",
      async (route) => {
        if (route.request().serviceWorker() && ++staging === 1)
          await pause(true);
        await route.fulfill({ contentType: "image/png", body: PNG });
      },
    );
    await visit(harness, orderUrl(FIRST_ORDER));
    await expect.poll(() => staging, { timeout: 15_000 }).toBeGreaterThan(0);
    await quiet(3_000);
    expect(passiveClips(harness)).toHaveLength(0);
    const page = harness.context.pages().at(-1)!;
    await page.close();
    await pause(false);

    // Disabled in Cubby; the worker still has a fresh copy that says it is on.
    harness.mock.revoke();
    const uploads = harness.mock.callsTo("media-upload").length;
    await visit(harness, orderUrl(SECOND_ORDER));
    await quiet(3_500);
    expect(harness.mock.callsTo("clip")).toHaveLength(0);
    expect(harness.mock.callsTo("media-upload")).toHaveLength(uploads);
  } finally {
    await harness.cleanup();
  }
});

test("a settled page reuses config for 15 minutes, and at any age in quiet hours", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  const { mock } = harness;
  const settle = async (path: string) => {
    const before = mock.callsTo("config").length;
    const page = await visit(harness, `https://plain.example/${path}`);
    await quiet(2_500);
    await page.close();
    return mock.callsTo("config").length - before;
  };
  try {
    await harness.serve(
      /^https:\/\/plain\.example\//u,
      "<!doctype html><title>Notes</title><main><p>Plain page.</p></main>",
    );
    const options = await connect(harness);
    await options.close();

    await staleConfig(harness, 5 * 60_000);
    expect(await settle("recent")).toBe(0);
    await staleConfig(harness, 16 * 60_000);
    expect(await settle("stale")).toBe(1);

    const hour = new Date().getUTCHours();
    mock.setConfig((config) => {
      config.quietHours = {
        timeZone: "UTC",
        startHour: hour,
        endHour: (hour + 2) % 24,
      };
    });
    await staleConfig(harness);
    // This sync, still outside the cached window, brings in the quiet hours.
    expect(await settle("window")).toBe(1);
    await staleConfig(harness);
    expect(await settle("overnight")).toBe(0);

    // A receipt still syncs before it is sent, whatever the hour.
    const syncs = mock.callsTo("config").length;
    await visit(harness, orderUrl(FIRST_ORDER));
    await expect.poll(() => passiveClips(harness).length).toBe(1);
    expect(mock.callsTo("config").length).toBeGreaterThan(syncs);

    // No cached config: even now the page must ask Cubby.
    await harness.worker.evaluate(() => chrome.storage.local.remove("config"));
    expect(await settle("empty")).toBe(1);

    // A browser disabled overnight sends no other receipt.
    mock.revoke();
    await staleConfig(harness);
    await visit(harness, orderUrl(SECOND_ORDER));
    await quiet(3_500);
    expect(passiveClips(harness)).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("two shops on one shared platform are two stores", () => {
  for (const platform of ["toasttab.com", "carrd.co", "myshopify.com"]) {
    expect(storeSite(`a.${platform}`)).toBe(`a.${platform}`);
    expect(storeSite(`b.${platform}`)).toBe(`b.${platform}`);
    expect(storeSite(`www.${platform}`)).toBeNull();
  }
});

test("observed marketplace links stay on the exact origin without granting store scope", () => {
  const list = "https://www.shop.app/history";
  const detail = "https://www.shop.app/orders/SYN-1";
  expect(safeOrderDetailUrl(detail, list)).toBe(true);
  for (const url of [
    "https://shop.app/orders/SYN-1",
    "https://merchant.shop.app/orders/SYN-1",
    "https://www.shop.app:8443/orders/SYN-1",
    "https://member@www.shop.app/orders/SYN-1",
    detail + "?token=SYN",
    detail + "%252Fcancel",
  ])
    expect(safeOrderDetailUrl(url, list), url).toBe(false);
  expect(
    safeOrderDetailUrl(
      "https://tenant.shop.app/detail?orderId=SYN-1",
      list,
      "SYN-1",
    ),
  ).toBe(false);
  const storage = "https://s3.example.com/orders";
  expect(safeOrderDetailUrl(storage, storage)).toBe(false);
});

test("order-list detail links that act, sign in, carry secrets or leave the store are never safe", async () => {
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
    `${ACCOUNT}/orders/AB205/place_order`,
    `${ACCOUNT}/orders/AB205?mode=%2565dit`,
    `${ACCOUNT}/orders/AB205/pay`,
    `https://other-store.example/orders/AB206`,
    `https://shop.example/orders/AB207`,
    `http://account.shop.example/orders/AB208`,
    `https://user:pw@account.shop.example/orders/AB209`,
  ])
    expect(safeOrderDetailUrl(unsafe, list), unsafe).toBe(false);
  for (const safe of [
    `${ACCOUNT}/orders/9000001234567`,
    `${ACCOUNT}/orders?id=AB123`,
    `${ACCOUNT}/orders/AB123/confirmation`,
  ])
    expect(safeOrderDetailUrl(safe, list), safe).toBe(true);
});

test("order line thumbnails stage public CDNs and never fetch denied hosts", async () => {
  const harness = await launch("consented");
  try {
    const hits: string[] = [];
    for (const host of ["cdn.internal", "static-cdn.example"])
      await harness.context.route(`https://${host}/**`, async (route) => {
        // Only the worker's own fetches; the page itself shows its images.
        if (route.request().serviceWorker())
          hits.push(new URL(route.request().url()).hostname);
        await route.fulfill({ contentType: "image/png", body: PNG });
      });
    const page = orderUrl(FIRST_ORDER);
    await harness.serve(
      page,
      (await orderPage(FIRST_ORDER))
        .replace(
          "https://cdn.shop.example/files/mug.png?v=1&sig=SIGNED-image",
          "https://cdn.internal/pixel.png?uid=SYNTHETIC",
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
    const doc = clipBody(harness)["evidenceDoc"] as {
      images: { url: string; stagedMediaKey?: string }[];
    };
    expect(
      doc.images.map((img) => [img.url, Boolean(img.stagedMediaKey)]),
    ).toEqual([
      ["https://cdn.internal/pixel.png", false],
      ["https://static-cdn.example/files/tea.png", true],
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("a history with detail buttons cannot be saved as a single receipt", async () => {
  const harness = await launch("consented");
  try {
    const page = `${ACCOUNT}/member/archive`;
    await harness.serve(
      page,
      `<!doctype html><title>Purchases | Synthetic Store</title>
       <main>
         <article><p>Order #SYN-1001</p><button>View order details</button></article>
         <article><p>Order #SYN-1002</p><button>View order details</button></article>
       </main>`,
    );
    const options = await connect(harness);
    const tab = await visit(harness, page);
    await popupFor(options, tab);
    await expect(options.locator("#answer-title")).toContainText(
      "order history",
    );
    await expect(options.locator("#clip-save")).toBeHidden();
    expect(passiveClips(harness)).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("a filtered history with only one detail control stays out of receipt capture", async () => {
  const harness = await launch("consented");
  try {
    const page = `${ACCOUNT}/member/archive`;
    await harness.serve(
      page,
      `<!doctype html><title>Orders | Synthetic Store</title>
       <main>
         <h1>Order history</h1><p>Orders placed</p>
         <article><p>Order #SYN-1001</p><button>View order details</button></article>
         <article><p>Order #SYN-1002</p><p>Total $11.00</p></article>
       </main>`,
    );
    const options = await connect(harness);
    const tab = await visit(harness, page);
    await popupFor(options, tab);
    await expect(options.locator("#answer-title")).toContainText(
      "order history",
    );
    await expect(options.locator("#clip-save")).toBeHidden();
    const lookups = harness.mock.calls.filter(
      (call) => call.path === "/api/capture/context",
    );
    expect(lookups.length).toBeGreaterThan(0);
    for (const lookup of lookups)
      expect(lookup.body).toEqual({ url: page, match: "exact" });
    await options.getByRole("button", { name: "Check these orders" }).click();
    await expect.poll(() => harness.mock.investigations.length).toBe(1);
    expect(harness.mock.investigations[0]).toMatchObject({
      targetKind: "vendor_account",
      url: page,
      initialObservation: { kind: "order_list", finalUrl: page },
    });
    expect(passiveClips(harness)).toHaveLength(0);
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
    await quiet(1_500);
    expect(passiveClips(harness)).toHaveLength(0);
    await popupFor(options, tab);
    await expect(options.locator("#answer-title")).toContainText(
      "order history",
    );
    await expect(options.locator("#clip-save")).toBeHidden();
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
    const doc = clipBody(harness)["evidenceDoc"] as {
      blocks: { text: string; groupId?: string }[];
    };
    const groupedText = doc.blocks
      .filter((block) => block.groupId)
      .map((block) => block.text)
      .join("\n");
    expect(groupedText).toContain("Synthetic Steel Whisk");
    expect(groupedText).toContain("Synthetic Soup Ladle");
    expect(groupedText).not.toContain("Synthetic Cart Beverage");
    const text = String(clipBody(harness)["compactText"] ?? "");
    expect(text).not.toContain("Synthetic Cart Beverage");
    expect(text).toContain("Refund issued");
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
    // Token-like sku/variant values are never kept or leaked; links that drop
    // an identity/variant parameter fail closed rather than conflating items.
    const doc = clipBody(harness)["evidenceDoc"] as {
      links: { href: string }[];
    };
    expect(doc.links.some((link) => link.href.includes("sku=SYN-MUG-L"))).toBe(
      false,
    );
    expect(doc.links.some((link) => link.href.includes("variant=40002"))).toBe(
      false,
    );
    const sent = JSON.stringify(clipBody(harness));
    expect(sent).not.toContain("0123456789abcdef0123456789abcdef");
    expect(sent).not.toContain("AbCdEfGhIjKlMnOpQrStUvWx");
  } finally {
    await harness.cleanup();
  }
});

test("div-grid order lines keep intact cards and ordered section provenance for Pi", async () => {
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
    const doc = clipBody(harness)["evidenceDoc"] as {
      blocks: { text: string; groupId?: string }[];
      links: { href: string; groupId?: string }[];
      images: { stagedMediaKey?: string }[];
    };
    const groupedText = doc.blocks
      .filter((block) => block.groupId)
      .map((block) => block.text)
      .join("\n");
    expect(groupedText).toContain("Synthetic Ceramic Pour-Over");
    expect(groupedText).toContain("$42.50");
    expect(groupedText).toContain("Synthetic Paper Filters");
    expect(groupedText).toContain("$22.00");
    const recHeadingIndex = doc.blocks.findIndex((block) =>
      block.text.includes("Pick up where you left off"),
    );
    const recCardIndex = doc.blocks.findIndex((block) =>
      block.text.includes("Synthetic Recommended Novel"),
    );
    expect(recHeadingIndex).toBeGreaterThan(-1);
    expect(recCardIndex).toBeGreaterThan(recHeadingIndex);
    expect(
      doc.images.filter((img) => Boolean(img.stagedMediaKey)),
    ).toHaveLength(2);
    expect(doc.links.map((link) => link.href)).toContain(
      "https://account.shop.example/dp/SYN0000001",
    );
    expect(String(clipBody(harness)["compactText"] ?? "")).toContain(
      "Refund issued",
    );
  } finally {
    await harness.cleanup();
  }
});

test("div-grid provenance keeps rows intact, separates summary siblings, and drops cross-origin or email URLs", async () => {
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
    const doc = clipBody(harness)["evidenceDoc"] as {
      blocks: { text: string; groupId?: string; linkIds?: string[] }[];
      links: { id: string; href: string; groupId?: string }[];
    };
    expect(doc.links.map((link) => link.href)).toEqual([
      "https://account.shop.example/products/synthetic-cups",
      "https://account.shop.example/dp/SYN0000044",
      "https://account.shop.example/products/synthetic-shirt?variant=small",
      "https://account.shop.example/products/synthetic-shirt?variant=medium",
      "https://account.shop.example/dp/SYN0000099",
      "https://account.shop.example/dp/SYN0000098",
      "https://account.shop.example/recommendations",
      "https://account.shop.example/dp/REC0000088",
      "https://account.shop.example/dp/REC0000089",
      "https://account.shop.example/dp/REC0000090",
      "https://account.shop.example/dp/SYN0000055",
    ]);
    const groupedText = doc.blocks
      .filter((block) => block.groupId)
      .map((block) => block.text)
      .join("\n");
    for (const expected of [
      "Synthetic Espresso Cups",
      "Qty: 2",
      "$15.00",
      "Synthetic Milk Pitcher",
      "$28.00",
      "Synthetic Linen Shirt S",
      "Synthetic Linen Shirt M",
      "Special Delivery (Paperback)",
    ]) {
      expect(groupedText).toContain(expected);
    }
    // Unpriced note stays separate from its sibling summary row.
    const unpricedBlock = doc.blocks.find((block) =>
      block.text.includes("Synthetic Unpriced Note"),
    );
    expect(unpricedBlock?.text).not.toContain("Subtotal");
    // Ordered provenance preserves the section heading ahead of recommendation cards.
    const recsHeadingIdx = doc.blocks.findIndex((block) =>
      block.text.includes("Customers also bought"),
    );
    const grinderIdx = doc.blocks.findIndex((block) =>
      block.text.includes("Synthetic Suggested Grinder"),
    );
    const afterRecsIdx = doc.blocks.findIndex((block) =>
      block.text.includes("Special Delivery (Paperback)"),
    );
    expect(recsHeadingIdx).toBeGreaterThan(-1);
    expect(grinderIdx).toBeGreaterThan(recsHeadingIdx);
    expect(afterRecsIdx).toBeGreaterThan(grinderIdx);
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
    expect(body["lineEvidence"]).toBeUndefined();
    const doc = body["evidenceDoc"] as {
      blocks: { text: string; groupId?: string }[];
    };
    expect(
      doc.blocks.some(
        (block) =>
          block.groupId &&
          block.text.includes("Synthetic Brass Bolt") &&
          block.text.includes("Qty: 4") &&
          block.text.includes("$4.25 /each"),
      ),
    ).toBe(true);
  } finally {
    await harness.cleanup();
  }
});

test("passive capture never auto-uploads off-main order ids, invoice-split receipts, or PENDING JSON-LD without printed totals/items", async () => {
  test.setTimeout(60_000);
  const harness = await launch("consented");
  try {
    const cases = [
      {
        name: "order id only in aside paragraph",
        url: orderUrl(SECOND_ORDER),
        html: `<!doctype html><html><head><title>Order Summary - Shop Example</title></head><body>
          <main>
            <h1>Order confirmed</h1>
            <p>Placed on January 15, 2026</p>
            <p>Order Total: $40.10</p>
          </main>
          <aside><p>Order #${SECOND_ORDER}</p></aside>
        </body></html>`,
      },
      {
        name: "primary order plus separate invoice id in main",
        url: orderUrl(FIRST_ORDER),
        html: (await orderPage(FIRST_ORDER)).replace(
          `<h1>Order #${FIRST_ORDER}</h1>`,
          `<h1>Order #${FIRST_ORDER}</h1><p>Invoice #SYN-99402</p>`,
        ),
      },
      {
        name: "JSON-LD orderNumber PENDING and price without printed total or items",
        url: orderUrl(THIRD_ORDER),
        html: `<!doctype html><html><head>
          <title>Order #${THIRD_ORDER} - Shop Example</title>
          <script type="application/ld+json">{"@context":"https://schema.org","@type":"Order","orderNumber":"PENDING","price":"40.10","priceCurrency":"USD"}</script>
        </head><body>
          <main>
            <h1>Order #${THIRD_ORDER}</h1>
            <p>Order confirmed</p>
          </main>
        </body></html>`,
      },
    ];
    const options = await connect(harness);
    for (const scenario of cases) {
      await harness.serve(scenario.url, scenario.html);
      const tab = await visit(harness, scenario.url);
      await expect
        .poll(async () => {
          const detected = await message<{
            passiveDecision?: { action: string };
          } | null>(options, scenario.url, { type: "detect" });
          return detected?.passiveDecision?.action ?? "";
        })
        .toMatch(/^(?:suggest|ignore)$/u);
      await quiet(2_500);
      expect(passiveClips(harness), scenario.name).toHaveLength(0);
      expect(harness.mock.clips, scenario.name).toHaveLength(0);
      await tab.close();
    }
  } finally {
    await harness.cleanup();
  }
});
