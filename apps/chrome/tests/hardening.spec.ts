import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";

import { expect, test, type Page } from "@playwright/test";

import {
  ACCOUNT,
  connect,
  fireAlarm,
  FIRST_ORDER,
  launch,
  LIST_URL,
  ORDER_URL,
  orderCard,
  orderList,
  orderPage,
  ORDERS,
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
import { shopAccount } from "./mock-cubby.ts";

/**
 * Guardrails of the 0.9.0 companion: where a background tab may land, what a
 * worker fetch may follow, the rolling daily cap, order-list sync recovery,
 * per-account background overrides, and what a page bundle never carries.
 * Every page is a synthetic fixture and Cubby is the local mock.
 */
const SHOP = "https://shop.example";
const BLOCKED = "https://blocked.example";
const PRODUCT_URL = `${SHOP}/products/synthetic-kettle`;
const ORDER_HOST = "account.shop.example";
const claim = () => new Date(Date.now() + 120_000).toISOString();
const taskId = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

/** A Product task Cubby hands out for a listing on `expectedHost`. */
const productTask = (
  n: number,
  url: string,
  expectedHost = "shop.example",
) => ({
  id: taskId(n),
  kind: "product_enrichment" as const,
  url,
  expectedHost,
  expectedOrderId: null,
  targetShortcode: "PRD-SYN27",
  vendorAccountId: null,
  claimExpiresAt: claim(),
});

/** An order task for the synthetic store's order `orderId`. */
const orderTask = (n: number, url: string, orderId: string) => ({
  id: taskId(n),
  kind: "order_detail" as const,
  url,
  expectedHost: ORDER_HOST,
  expectedOrderId: orderId,
  targetShortcode: "PUR-SYN43",
  vendorAccountId: shopAccount.vendorAccountId,
  claimExpiresAt: claim(),
});

const orderClips = (harness: Harness) =>
  harness.mock.clips.filter((clip) => clip.destination === "order");

const productPage = (extraHead = "", body = "") => `<!doctype html><html><head>
<title>Synthetic Kettle – Example Shop</title>
<meta property="og:type" content="product" />
<meta property="og:title" content="Synthetic Kettle" />
${extraHead}
</head><body>
<h1>Synthetic Kettle</h1>
<p>Price $17.99</p>
${body}
</body></html>`;

/**
 * Answers `from` with a 302 to `to`. Playwright routes only the first URL of
 * a redirect, so a routed `to` never loads: the tab ends on `to` showing
 * Chrome's error page, which is all a URL-only check needs.
 */
const redirect = (harness: Harness, from: string, to: string) =>
  harness.context.route(from, (route) =>
    route.fulfill({ status: 302, headers: { location: to } }),
  );

/** Sends a clip for the tab showing `url`, as the popup's save button does. */
const clipFrom = (options: Page, url: string, destination: string) =>
  options.evaluate(
    async ({ url, destination }) => {
      const [tab] = (await chrome.tabs.query({})).filter(
        (candidate) => candidate.url === url,
      );
      return chrome.runtime.sendMessage({
        type: "clip",
        tabId: tab!.id,
        destination,
      }) as Promise<{ ok: boolean; message?: string }>;
    },
    { url, destination },
  );

const clipBody = (harness: Harness, index = 0) =>
  harness.mock.callsTo("clip")[index]!.body as Record<string, unknown>;

test("a background tab that lands on a denied, unrelated or different page is closed unread", async () => {
  test.setTimeout(120_000);
  const harness = await launch("consented");
  try {
    const moved = `${SHOP}/products/moved`;
    const renamed = `${SHOP}/products/old-kettle`;
    const lostOrder = `${ACCOUNT}/orders/8172986007790`;
    // The same listing on the store's www host is the same page.
    const wwwListing = "https://www.shop.example/products/synthetic-kettle";
    await redirect(harness, moved, `${BLOCKED}/products/moved`);
    await harness.serve(`${BLOCKED}/products/moved`, productPage());
    await redirect(harness, renamed, `${SHOP}/products/another-kettle`);
    await harness.serve(`${SHOP}/products/another-kettle`, productPage());
    await redirect(harness, lostOrder, "https://other.example/orders");
    await harness.serve("https://other.example/orders", productPage());
    await harness.serve(wwwListing, productPage());
    harness.mock.setConfig((config) => {
      // Background work runs only on a store approved for capture.
      config.approvedDomains = ["shop.example"];
      config.settings.backgroundOrderFetch = true;
      config.settings.backgroundProductEnrichment = true;
    });
    await connect(harness);
    harness.mock.tasks.push(
      productTask(1, moved),
      productTask(2, renamed),
      orderTask(3, lostOrder, "103590"),
      productTask(4, wwwListing),
    );
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 30_000 })
      .toBe(3);
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 30_000 })
      .toBe(4);
    const mismatch = {
      outcome: "failed",
      reason: "identity_mismatch",
      detail: "redirected",
    };
    expect(harness.mock.reports).toEqual([
      { id: taskId(1), body: { outcome: "skipped", reason: "denied_domain" } },
      { id: taskId(2), body: mismatch },
      { id: taskId(3), body: mismatch },
      { id: taskId(4), body: { outcome: "completed" } },
    ]);
    // Only the listing that stayed put was read and sent.
    expect(harness.mock.clips).toHaveLength(1);
    expect(clipBody(harness)).toMatchObject({
      destination: "product",
      targetProductId: "PRD-SYN27",
      pageUrl: wwwListing,
      trigger: "background",
      taskId: taskId(4),
    });
  } finally {
    await harness.cleanup();
  }
});

test("worker image fetches drop redirects to denied sites, and Cubby never sees signed image queries", async () => {
  // A plain-http host the worker could reach if it followed redirects blindly;
  // manual redirect validation checks `Location` before following, so the
  // denied target is never requested at all.
  let deniedHits = 0;
  const denied = createServer((_request, response) => {
    deniedHits += 1;
    response.writeHead(200, {
      "content-type": "image/png",
      "access-control-allow-origin": "*",
    });
    response.end(PNG);
  });
  await new Promise<void>((resolve) => denied.listen(0, "127.0.0.1", resolve));
  const deniedUrl = `http://127.0.0.1:${(denied.address() as AddressInfo).port}/img/moved.png`;
  const harness = await launch("consented");
  try {
    await harness.serve(
      PRODUCT_URL,
      productPage(
        `<meta property="og:image" content="${SHOP}/img/moved.png" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Synthetic Kettle","image":"${SHOP}/img/kettle.png?sig=SIGNED-SECRET-1#frag"}</script>`,
      ),
    );
    await harness.context.route(
      /^https:\/\/shop\.example\/img\/kettle\.png/u,
      (route) => route.fulfill({ contentType: "image/png", body: PNG }),
    );
    await redirect(harness, `${SHOP}/img/moved.png`, deniedUrl);
    const options = await connect(harness);
    await visit(harness, PRODUCT_URL);
    expect(await clipFrom(options, PRODUCT_URL, "product")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    expect(body["candidateImageUrls"]).toEqual([
      `${SHOP}/img/moved.png`,
      `${SHOP}/img/kettle.png`,
    ]);
    expect(JSON.stringify(body)).not.toContain("SIGNED");
    // The signed picture staged; the one that redirected to a denied site
    // was never read.
    expect(harness.mock.callsTo("media-upload")).toHaveLength(1);
    expect(
      (harness.mock.callsTo("media-upload")[0]!.body as { files: unknown[] })
        .files,
    ).toHaveLength(1);
    expect(body["stagedMediaKeys"]).toHaveLength(1);
    // The redirect target was validated before following and never requested.
    expect(deniedHits).toBe(0);
  } finally {
    await harness.cleanup();
    await new Promise((resolve) => denied.close(resolve));
  }
});

test("the daily cap is a rolling 24 hours kept across restarts", async () => {
  const harness = await launch("consented");
  try {
    await harness.serve(PRODUCT_URL, productPage());
    harness.mock.setConfig((config) => {
      // Background work runs only on a store approved for capture.
      config.approvedDomains = ["shop.example"];
      config.settings.backgroundProductEnrichment = true;
      config.settings.backgroundDailyCap = 3;
    });
    await connect(harness);
    // Three tabs in the last day, as a previous browser session left them,
    // and one from two days ago that no longer counts.
    const seed = (recent: number) =>
      harness.worker.evaluate((recent) => {
        const now = Date.now();
        return chrome.storage.local.set({
          runnerClaims: [
            now - 48 * 3_600_000,
            ...Array.from(
              { length: recent },
              (_, index) => now - (index + 1) * 3_600_000,
            ),
          ],
        });
      }, recent);
    await seed(3);
    harness.mock.tasks.push(productTask(21, PRODUCT_URL));
    const before = harness.mock.callsTo("tasks/next").length;
    await fireAlarm(harness, "cubby-tasks");
    await quiet();
    expect(harness.mock.callsTo("tasks/next")).toHaveLength(before);

    await seed(2);
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 30_000 })
      .toBe(1);
    expect(harness.mock.reports[0]).toEqual({
      id: taskId(21),
      body: { outcome: "completed" },
    });
    const claims = await harness.worker.evaluate(
      async () =>
        (await chrome.storage.local.get("runnerClaims"))[
          "runnerClaims"
        ] as number[],
    );
    // The stale entry is pruned; the new tab counts.
    expect(claims).toHaveLength(3);
    expect(Math.min(...claims)).toBeGreaterThan(Date.now() - 24 * 3_600_000);
  } finally {
    await harness.cleanup();
  }
});

test("an order-list sync counts failures, survives a worker restart, and keeps Retry", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    // The second order's page shows no order at all.
    await harness.serve(
      orderUrl(SECOND_ORDER),
      "<!doctype html><title>Order details</title><p>Nothing here.</p>",
    );
    const options = await connect(harness);
    const list = await visit(harness, LIST_URL);
    await popupFor(options, list);
    await expect(options.locator("#backfill-status")).toHaveText(
      "3 of 3 orders on this page aren’t in Cubby yet.",
    );
    await options
      .getByRole("button", { name: "Sync 3 missing orders" })
      .click();
    await expect(options.locator("#backfill-status")).toHaveText(
      "Synced 2 of 3 orders. 1 couldn’t be read.",
      { timeout: 45_000 },
    );
    expect(orderClips(harness).map((clip) => clip.orderId)).toEqual([
      FIRST_ORDER,
      THIRD_ORDER,
    ]);
    await popupFor(options, list);
    await expect(
      options.getByRole("button", { name: "Retry 1 missing order" }),
    ).toBeVisible();
    const progress = await harness.worker.evaluate(
      async () => (await chrome.storage.session.get("backfill"))["backfill"],
    );
    expect(progress).toMatchObject({
      mode: "sync",
      total: 3,
      done: 3,
      succeeded: 2,
      failed: 1,
      running: false,
    });
    expect(progress).not.toHaveProperty("workerTabId");

    // A worker that stopped mid-sync left its tab and a running counter.
    const orphan = await visit(harness, orderUrl(FIRST_ORDER));
    await harness.worker.evaluate(
      async ({ orphanUrl, listUrl }) => {
        const tabs = await chrome.tabs.query({});
        const find = (url: string) =>
          tabs.find((candidate) => candidate.url === url)!.id!;
        await chrome.storage.session.set({
          backfill: {
            tabId: find(listUrl),
            listUrl,
            mode: "sync",
            workerTabId: find(orphanUrl),
            total: 2,
            done: 1,
            succeeded: 1,
            failed: 0,
            running: true,
          },
        });
      },
      { orphanUrl: orphan.url(), listUrl: LIST_URL },
    );
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => orphan.isClosed()).toBe(true);
    await expect
      .poll(() =>
        harness.worker.evaluate(
          async () =>
            (await chrome.storage.session.get("backfill"))["backfill"],
        ),
      )
      .toMatchObject({ running: false, interrupted: true });
    await popupFor(options, list);
    await expect(options.locator("#backfill-status")).toHaveText(
      "Synced 1 of 2 orders. The sync was interrupted.",
    );
    await expect(
      options.getByRole("button", { name: /^Retry \d missing orders?$/u }),
    ).toBeVisible();
    // A sync is never reported as a server task.
    expect(
      harness.mock.calls.filter(
        (call) =>
          call.path.includes("/tasks/") && call.path.endsWith("/report"),
      ),
    ).toEqual([]);
  } finally {
    await harness.cleanup();
  }
});

test("a recipe with only JSON-LD still sends recipe markup, scrubbed of contact details", async () => {
  const harness = await launch("consented");
  try {
    const recipeUrl = "https://recipes.example/recipe/synthetic-stew";
    await harness.serve(
      recipeUrl,
      `<!doctype html><html><head><title>Synthetic Stew</title>
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[
{"@type":"WebPage","name":"SECRET-webpage","potentialAction":{"@type":"SearchAction"}},
{"@type":"Recipe","name":"Synthetic Stew","description":"A <b>warm</b> stew.",
 "author":{"@type":"Person","name":"Example Cook","email":"SECRET@example.com","telephone":"555-0100","address":{"@type":"PostalAddress","streetAddress":"SECRET-street"}},
 "publisher":{"@type":"Organization","name":"Example Recipes","telephone":"SECRET-phone","taxID":"SECRET-tax"},
 "recipeIngredient":["2 cups broth","1 synthetic carrot"],
 "recipeInstructions":[{"@type":"HowToSection","name":"Prep","itemListElement":[{"@type":"HowToStep","text":"Chop the carrot."}]},{"@type":"HowToStep","text":"Simmer gently."}],
 "nutrition":{"@type":"NutritionInformation","calories":"120 calories"},
 "comment":"call 4111 1111 1111 1111 or token AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}
]}</script>
</head><body><h1>Synthetic Stew</h1><p>Warm and simple.</p></body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, recipeUrl);
    expect(await clipFrom(options, recipeUrl, "recipe")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    const html = String(body["recipeHtml"]);
    expect(html).toContain('<script type="application/ld+json">');
    expect(html).toContain("<li>Chop the carrot.</li>");
    expect(html).toContain("<li>Simmer gently.</li>");
    expect(html).toContain("<li>2 cups broth</li>");
    expect(html).toContain("A &lt;b&gt;warm&lt;/b&gt; stew.");
    const [graph] = body["jsonLd"] as [{ "@graph": Record<string, unknown>[] }];
    expect(graph["@graph"]).toHaveLength(1);
    expect(graph["@graph"][0]).toMatchObject({
      "@type": "Recipe",
      author: { "@type": "Person", name: "Example Cook" },
      publisher: { "@type": "Organization", name: "Example Recipes" },
      nutrition: { calories: "120 calories" },
    });
    expect(graph["@graph"][0]!["author"]).toEqual({
      "@type": "Person",
      name: "Example Cook",
    });
    const sent = JSON.stringify(body);
    expect(sent).not.toContain("SECRET");
    expect(sent).not.toContain("555-0100");
    expect(sent).not.toContain("4111");
    expect(sent).not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  } finally {
    await harness.cleanup();
  }
});

test("tables, JSON-LD and OpenGraph leave out hidden cells, contact fields and tokens", async () => {
  const harness = await launch("consented");
  try {
    const receiptUrl = `${SHOP}/orders/SYN-1001`;
    await harness.serve(
      receiptUrl,
      `<!doctype html><html><head><title>Order SYN-1001</title>
<meta property="og:description" content="Sent to member@example.com" />
<meta property="og:url" content="${receiptUrl}?session=SECRET-session#SECRET-frag" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Order","orderNumber":"SYN-1001",
 "customer":{"@type":"Person","name":"Example Member","email":"SECRET@example.com"},
 "billingAddress":{"@type":"PostalAddress","postalCode":"SECRET-zip"},
 "paymentMethodId":"SECRET-pm","accountId":"SECRET-acct",
 "seller":{"@type":"Organization","name":"Example Shop","telephone":"SECRET-phone"},
 "partOfInvoice":{"@type":"Invoice","accountId":"SECRET-invoice"},
 "acceptedOffer":{"@type":"Offer","price":"17.99","priceCurrency":"USD","itemOffered":{"@type":"Product","name":"Synthetic Kettle","gtin13":"0000000000017"}}}</script>
</head><body>
<h1>Order SYN-1001</h1>
<table><caption>Items <span hidden>SECRET-caption</span></caption>
<tr><th>Item</th><th>Price</th></tr>
<tr><td>Synthetic Kettle <span hidden>SECRET-hidden</span><span aria-hidden="true">SECRET-aria</span><span style="display:none">SECRET-css</span><input value="SECRET-input" /><textarea>SECRET-textarea</textarea><select><option>SECRET-option</option></select><span contenteditable>SECRET-editable</span><template>SECRET-template</template><noscript>SECRET-noscript</noscript></td><td>$17.99</td></tr>
</table>
</body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, receiptUrl);
    expect(await clipFrom(options, receiptUrl, "order")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    expect(body["tables"]).toEqual([
      {
        caption: "Items",
        rows: [
          ["Item", "Price"],
          ["Synthetic Kettle", "$17.99"],
        ],
      },
    ]);
    expect(body["jsonLd"]).toEqual([
      {
        "@context": "https://schema.org",
        "@type": "Order",
        orderNumber: "SYN-1001",
        seller: { "@type": "Organization", name: "Example Shop" },
        acceptedOffer: {
          "@type": "Offer",
          price: "17.99",
          priceCurrency: "USD",
          itemOffered: {
            "@type": "Product",
            name: "Synthetic Kettle",
            gtin13: "0000000000017",
          },
        },
      },
    ]);
    expect(body["openGraph"]).toMatchObject({
      "og:description": "Sent to member@example.com",
      "og:url": receiptUrl,
    });
    expect(JSON.stringify(body)).not.toContain("SECRET");
  } finally {
    await harness.cleanup();
  }
});

test("a task page that navigates to another product or order while it is read sends nothing", async () => {
  test.setTimeout(120_000);
  const harness = await launch("consented");
  try {
    const listing = (n: number) => `${SHOP}/products/item-${n}`;
    const imageFetches: string[] = [];
    for (const n of [2, 3, 4])
      await harness.serve(
        listing(n),
        productPage(
          `<meta property="og:image" content="${SHOP}/img/item-${n}.png" />`,
        ),
      );
    await harness.context.route(/^https:\/\/shop\.example\/img\//u, (route) => {
      if (route.request().serviceWorker())
        imageFetches.push(route.request().url());
      return route.fulfill({ contentType: "image/png", body: PNG });
    });
    harness.mock.setConfig((config) => {
      // Background work runs only on a store approved for capture.
      config.approvedDomains = ["shop.example"];
      config.settings.backgroundProductEnrichment = true;
      config.settings.backgroundOrderFetch = true;
    });
    await connect(harness);
    // The page moves elsewhere in the same document (as a storefront script
    // would): item 2 and the order right after they are read, item 3 just
    // before.
    await harness.worker.evaluate(
      ({ orderPath, elsewhere }) => {
        const scripting = chrome.scripting;
        const original = scripting.executeScript.bind(scripting);
        const moveTo = async (tabId: number, path: string) => {
          await original({
            target: { tabId },
            func: (to: string) => history.pushState(null, "", to),
            args: [path],
          });
          for (let waited = 0; waited < 2_000; waited += 50) {
            if ((await chrome.tabs.get(tabId)).url?.endsWith(path)) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        };
        scripting.executeScript = (async (
          injection: Parameters<typeof original>[0],
        ) => {
          const tabId = injection.target.tabId;
          const reading =
            (injection as { func?: { name?: string } }).func?.name ===
            "compactPageBundle";
          const url = reading ? (await chrome.tabs.get(tabId)).url : "";
          if (url?.endsWith("/item-3"))
            await moveTo(tabId, "/products/item-993");
          const result = await original(injection);
          if (url?.endsWith("/item-2"))
            await moveTo(tabId, "/products/item-992");
          if (url?.endsWith(orderPath)) await moveTo(tabId, elsewhere);
          return result;
        }) as typeof scripting.executeScript;
      },
      {
        orderPath: new URL(orderUrl(SECOND_ORDER)).pathname,
        elsewhere: new URL(orderUrl(THIRD_ORDER)).pathname,
      },
    );
    harness.mock.tasks.push(
      ...[2, 3, 4].map((n) => productTask(40 + n, listing(n))),
      orderTask(45, orderUrl(SECOND_ORDER), SECOND_ORDER),
    );
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 45_000 })
      .toBe(3);
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 45_000 })
      .toBe(4);
    const navigated = {
      outcome: "failed",
      reason: "identity_mismatch",
      detail: "navigated",
    };
    expect(harness.mock.reports).toEqual([
      { id: taskId(42), body: navigated },
      { id: taskId(43), body: navigated },
      { id: taskId(44), body: { outcome: "completed" } },
      { id: taskId(45), body: navigated },
    ]);
    // Only the page that stayed put staged its picture and was clipped.
    expect(imageFetches).toEqual([`${SHOP}/img/item-4.png`]);
    expect(harness.mock.callsTo("media-upload")).toHaveLength(1);
    expect(harness.mock.clips).toHaveLength(1);
    expect(clipBody(harness)).toMatchObject({ pageUrl: listing(4) });
  } finally {
    await harness.cleanup();
  }
});

test("a card receipt keeps its payment method and total while loyalty, private objects, query strings and hidden link text stay out", async () => {
  const harness = await launch("consented");
  try {
    const receiptUrl = `${SHOP}/orders/SYN-2002`;
    const workerImages: string[] = [];
    await harness.context.route(/^https:\/\/shop\.example\/img\//u, (route) => {
      if (route.request().serviceWorker())
        workerImages.push(route.request().url());
      return route.fulfill({ contentType: "image/png", body: PNG });
    });
    await harness.serve(
      receiptUrl,
      `<!doctype html><html><head><title>Order SYN-2002</title>
<meta property="og:url" content="${receiptUrl}?id=SECRET-og-id&session=SECRET-session#SECRET-frag" />
<meta property="og:image" content="${SHOP}/img/og.png?id=SIGNED-og&sig=SIGNED-og-sig" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Order",
 "orderNumber":"SYN-2002","orderDate":"2026-01-15","orderStatus":"https://schema.org/OrderDelivered",
 "price":"26.47","priceCurrency":"USD","discount":"2.00","discountCurrency":"USD",
 "paymentMethod":"http://purl.org/goodrelations/v1#VISA",
 "totalPaymentDue":{"@type":"PriceSpecification","price":"26.47","priceCurrency":"USD"},
 "paymentMethodId":"SECRET-pm","accountId":"SECRET-acct",
 "customer":{"@type":"Person","name":"SECRET-customer"},
 "billingAddress":{"@type":"PostalAddress","streetAddress":"SECRET-street"},
 "programMembershipUsed":{"@type":"ProgramMembership","membershipNumber":"SECRET-loyalty"},
 "loyaltyNumber":"SECRET-loyalty-number",
 "privateNotes":{"note":"SECRET-untyped"},
 "seller":{"name":"Example Shop","email":"SECRET@example.com","extra":{"code":"SECRET-nested"}},
 "merchant":{"@type":"Organization","name":"Example Shop","url":"${SHOP}/?ref=SECRET-ref","logo":"img/logo.png?sig=SIGNED-logo"},
 "orderedItem":[{"@type":"OrderItem","orderQuantity":1,"giftMessage":{"text":"SECRET-gift"},
   "orderedItem":{"@type":"Product","name":"Synthetic Kettle","sku":"SYN-KTL-1",
     "image":"${SHOP}/img/kettle.png?X-Amz-Signature=SIGNED-ld#SECRET-frag"}}],
 "partOfInvoice":{"@type":"Invoice","totalPaymentDue":{"@type":"MonetaryAmount","value":26.47,"currency":"USD"},
   "accountId":"SECRET-invoice","customer":{"@type":"Person","name":"SECRET-invoice-customer"}},
 "url":"${receiptUrl}?session=SECRET-session#SECRET-frag"}</script>
</head><body>
<h1>Order SYN-2002</h1>
<p>Total $26.47</p>
<a href="/products/synthetic-kettle">Synthetic Kettle<span hidden> SECRET-hidden-link</span><span aria-hidden="true"> SECRET-aria-link</span><input value="SECRET-input-link" /></a>
</body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, receiptUrl);
    expect(await clipFrom(options, receiptUrl, "order")).toMatchObject({
      ok: true,
    });
    const body = clipBody(harness);
    expect(body["jsonLd"]).toEqual([
      {
        "@context": "https://schema.org",
        "@type": "Order",
        orderNumber: "SYN-2002",
        orderDate: "2026-01-15",
        orderStatus: "https://schema.org/OrderDelivered",
        price: "26.47",
        priceCurrency: "USD",
        discount: "2.00",
        discountCurrency: "USD",
        paymentMethod: "http://purl.org/goodrelations/v1#VISA",
        totalPaymentDue: {
          "@type": "PriceSpecification",
          price: "26.47",
          priceCurrency: "USD",
        },
        seller: { name: "Example Shop" },
        merchant: {
          "@type": "Organization",
          name: "Example Shop",
          url: `${SHOP}/`,
          logo: `${SHOP}/orders/img/logo.png`,
        },
        orderedItem: [
          {
            "@type": "OrderItem",
            orderQuantity: 1,
            orderedItem: {
              "@type": "Product",
              name: "Synthetic Kettle",
              sku: "SYN-KTL-1",
              image: `${SHOP}/img/kettle.png`,
            },
          },
        ],
        partOfInvoice: {
          "@type": "Invoice",
          totalPaymentDue: {
            "@type": "MonetaryAmount",
            value: 26.47,
            currency: "USD",
          },
        },
        url: receiptUrl,
      },
    ]);
    expect(body["openGraph"]).toMatchObject({
      "og:url": receiptUrl,
      "og:image": `${SHOP}/img/og.png`,
    });
    expect(body["links"]).toEqual([
      { href: `${SHOP}/products/synthetic-kettle`, text: "Synthetic Kettle" },
    ]);
    expect(body["candidateImageUrls"]).toEqual([`${SHOP}/img/og.png`]);
    const sent = JSON.stringify(body);
    expect(sent).not.toContain("SECRET");
    expect(sent).not.toContain("SIGNED");
    // The worker still fetched the signed picture to stage its bytes.
    expect(workerImages).toEqual([
      `${SHOP}/img/og.png?id=SIGNED-og&sig=SIGNED-og-sig`,
    ]);
    expect(body["stagedMediaKeys"]).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("quiet backfill stops at the rolling daily cap and counts each page it opens", async () => {
  test.setTimeout(60_000);
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.approvedDomains = ["shop.example"];
      config.settings.approvedDomains = ["shop.example"];
      config.settings.quietOrderListBackfill = true;
      config.settings.passiveOrderCapture = false;
      config.settings.backgroundDailyCap = 2;
    });
    await connect(harness);
    // One background tab already opened in the last day.
    await harness.worker.evaluate(() =>
      chrome.storage.local.set({ runnerClaims: [Date.now() - 3_600_000] }),
    );
    await visit(harness, LIST_URL);
    await expect
      .poll(
        () =>
          harness.worker.evaluate(
            async () =>
              (await chrome.storage.session.get("backfill"))["backfill"],
          ),
        { timeout: 30_000 },
      )
      .toMatchObject({
        running: false,
        stopped: "daily_cap",
        total: 3,
        done: 1,
        succeeded: 1,
      });
    await quiet();
    expect(orderClips(harness).map((clip) => clip.orderId)).toEqual([
      FIRST_ORDER,
    ]);
    const claims = await harness.worker.evaluate(
      async () =>
        (await chrome.storage.local.get("runnerClaims"))[
          "runnerClaims"
        ] as number[],
    );
    expect(claims).toHaveLength(2);
  } finally {
    await harness.cleanup();
  }
});

test("a finished sync stays with its own order list page, so the next page offers Sync", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    const nextPage = `${LIST_URL}?page=2`;
    await harness.context.route(/\/orders\?page=2$/u, async (route) =>
      route.fulfill({
        contentType: "text/html",
        body: (await orderList([])).replace(
          "<h1>Orders</h1>",
          "<h1>Orders</h1>" +
            orderCard("103570", "8172986007770") +
            orderCard("103571", "8172986007771"),
        ),
      }),
    );
    const options = await connect(harness);
    const list = await visit(harness, LIST_URL);
    await popupFor(options, list);
    await options
      .getByRole("button", { name: "Sync 3 missing orders" })
      .click();
    await expect(options.locator("#backfill-status")).toHaveText(
      "Synced 3 of 3 orders.",
      { timeout: 45_000 },
    );
    expect(
      await harness.worker.evaluate(
        async () => (await chrome.storage.session.get("backfill"))["backfill"],
      ),
    ).toMatchObject({ listUrl: LIST_URL, running: false });

    // The same tab moves on to the next page of the list.
    await list.goto(nextPage);
    await popupFor(options, list);
    await expect(options.locator("#backfill-status")).toHaveText(
      "2 of 2 orders on this page aren’t in Cubby yet.",
    );
    await expect(
      options.getByRole("button", { name: "Sync 2 missing orders" }),
    ).toBeVisible();

    // Back on the first page, its finished sync still shows.
    await list.goto(LIST_URL);
    await popupFor(options, list);
    await expect(options.locator("#backfill-status")).toHaveText(
      "Synced 3 of 3 orders.",
    );
  } finally {
    await harness.cleanup();
  }
});

/** Approves `domains` for capture, as "Remember" in the popup would. */
const approve = (harness: Harness, domains = ["shop.example"]) =>
  harness.mock.setConfig((config) => {
    config.approvedDomains = domains;
    config.settings.approvedDomains = domains;
  });

/** What the worker detects on the tab showing `url`. */
const detectOn = (options: Page, url: string) =>
  options.evaluate(async (url) => {
    const [tab] = (await chrome.tabs.query({})).filter(
      (candidate) => candidate.url === url,
    );
    return chrome.runtime.sendMessage({
      type: "detect",
      tabId: tab!.id,
    }) as Promise<{ kind: string; orderId: string | null } | null>;
  }, url);

/** The backfill progress the worker keeps in session storage. */
const backfillState = (harness: Harness) =>
  harness.worker.evaluate(
    async () => (await chrome.storage.session.get("backfill"))["backfill"],
  );

/** Starts an order-list sync of `orderIds` on the tab showing `url`. */
const syncFrom = (options: Page, url: string, orderIds: string[]) =>
  options.evaluate(
    async ({ url, orderIds }) => {
      const [tab] = (await chrome.tabs.query({})).filter(
        (candidate) => candidate.url === url,
      );
      return chrome.runtime.sendMessage({
        type: "sync-orders",
        tabId: tab!.id,
        mode: "sync",
        orderIds,
      }) as Promise<{ ok: boolean; started?: number }>;
    },
    { url, orderIds },
  );

test("a single-card order list is a list, never a passively captured order", async () => {
  const harness = await launch("consented");
  try {
    // One card on /orders, with its own total and a link to its detail page.
    await harness.serve(
      LIST_URL,
      (await orderList([FIRST_ORDER])).replace(
        "<p>Delivered January 15, 2026 · $40.10</p>",
        "<p>Delivered January 15, 2026</p><p>Order total $40.10</p>",
      ),
    );
    approve(harness);
    const options = await connect(harness);
    await visit(harness, LIST_URL);
    await expect
      .poll(async () => (await detectOn(options, LIST_URL))?.kind)
      .toBe("order_list");
    expect((await detectOn(options, LIST_URL))?.orderId).toBeNull();
    // Past the settle delay and its one retry.
    await quiet(3_500);
    expect(harness.mock.clips).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("the passive fingerprint tells stores apart and changes when a refund appears", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    const otherStore = `https://store2.example/orders/${ORDERS[FIRST_ORDER]}`;
    await harness.serve(otherStore, await orderPage(FIRST_ORDER));
    approve(harness, ["shop.example", "store2.example"]);
    await connect(harness);
    await visit(harness, orderUrl(FIRST_ORDER));
    await expect.poll(() => passiveClips(harness).length).toBe(1);
    // The same order number and lines on another store is another receipt.
    await visit(harness, otherStore);
    await expect.poll(() => passiveClips(harness).length).toBe(2);
    const [first, other] = passiveClips(harness);
    expect(other!.pageUrl).toBe(otherStore);
    expect(other!.receiptFingerprint).not.toBe(first!.receiptFingerprint);

    // The store issues a refund: the revisit is a new receipt, sent again.
    await harness.serve(
      orderUrl(FIRST_ORDER),
      (await orderPage(FIRST_ORDER)).replace(
        "<p>Confirmed January 15, 2026</p>",
        "<p>Confirmed January 15, 2026</p><p>Refunded $8.50 on January 20, 2026</p>",
      ),
    );
    await visit(harness, orderUrl(FIRST_ORDER));
    await expect.poll(() => passiveClips(harness).length).toBe(3);
    const refunded = passiveClips(harness)[2]!;
    expect(refunded.orderId).toBe(FIRST_ORDER);
    expect(refunded.receiptFingerprint).not.toBe(first!.receiptFingerprint);
    expect(refunded.receiptFingerprint).not.toBe(other!.receiptFingerprint);
  } finally {
    await harness.cleanup();
  }
});

test("tracking parameters are stripped while allowlisted order parameters stay", async () => {
  const harness = await launch("consented");
  try {
    const page = `${SHOP}/pages/receipt?orderId=SYN-1001&utm_source=mail&token=abcdefghijklmnopqrstuvwxyz123456`;
    await harness.serve(
      /\/pages\/receipt\?/u,
      `<!doctype html><title>Receipt SYN-1001</title><h1>Your receipt</h1><p>Thanks for shopping.</p>`,
    );
    const options = await connect(harness);
    await visit(harness, page);
    expect(await clipFrom(options, page, "auto")).toMatchObject({ ok: true });
    const body = clipBody(harness);
    expect(String(body["title"])).toBe("Receipt SYN-1001");
    const sentUrl = new URL(String(body["pageUrl"]));
    expect(sentUrl.searchParams.get("orderId")).toBe("SYN-1001");
    expect(sentUrl.searchParams.has("utm_source")).toBe(false);
    expect(sentUrl.searchParams.has("token")).toBe(false);
  } finally {
    await harness.cleanup();
  }
});

test("a backfill stops at once when the member switches accounts, sending nothing under the new connection", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await visit(harness, LIST_URL);
    const pagesBefore = harness.context.pages().length;
    expect(
      await syncFrom(options, LIST_URL, [
        FIRST_ORDER,
        SECOND_ORDER,
        THIRD_ORDER,
      ]),
    ).toMatchObject({ ok: true, started: 3 });
    await expect
      .poll(() => harness.mock.clips.length, { timeout: 30_000 })
      .toBe(1);
    // Another account's code is pasted while the batch pauses between pages.
    await options.evaluate(async () => {
      const { connection } = await chrome.storage.local.get("connection");
      await chrome.storage.local.set({
        connection: {
          ...(connection as Record<string, unknown>),
          token: `cct_${"U".repeat(43)}`,
        },
      });
    });
    await expect
      .poll(async () => (await backfillState(harness)) ?? null, {
        timeout: 20_000,
      })
      .toBeNull();
    await quiet(6_000);
    // Only the page read before the switch was sent, under its own key.
    expect(harness.mock.clips).toHaveLength(1);
    expect(harness.mock.clips[0]).toMatchObject({
      trigger: "manual",
      orderId: FIRST_ORDER,
    });
    expect(await backfillState(harness)).toBeUndefined();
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
    // Its background tab is closed.
    await expect.poll(() => harness.context.pages().length).toBe(pagesBefore);
  } finally {
    await harness.cleanup();
  }
});

test("a backfill page that changes order or moves while its pictures stage sends nothing", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    // While a line photo uploads, the first page swaps in another order in
    // place and the second moves to another order's path.
    await harness.context.route(
      "https://cdn.shop.example/**",
      async (route) => {
        if (route.request().serviceWorker())
          await harness.worker.evaluate(
            async ({ first, second, elsewhere, otherHtml }) => {
              const { backfill } = await chrome.storage.session.get("backfill");
              const tabId = (backfill as { workerTabId?: number } | undefined)
                ?.workerTabId;
              if (tabId === undefined) return;
              const { url } = await chrome.tabs.get(tabId);
              const path = url ? new URL(url).pathname : "";
              if (path === first)
                await chrome.scripting.executeScript({
                  target: { tabId },
                  func: (html: string) => {
                    const parsed = new DOMParser().parseFromString(
                      html,
                      "text/html",
                    );
                    document.title = parsed.title;
                    document.body.replaceWith(parsed.body);
                  },
                  args: [otherHtml],
                });
              if (path === second) {
                await chrome.scripting.executeScript({
                  target: { tabId },
                  func: (to: string) => history.pushState(null, "", to),
                  args: [elsewhere],
                });
                for (let waited = 0; waited < 2_000; waited += 50) {
                  if ((await chrome.tabs.get(tabId)).url?.endsWith(elsewhere))
                    break;
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
              }
            },
            {
              first: new URL(orderUrl(FIRST_ORDER)).pathname,
              second: new URL(orderUrl(SECOND_ORDER)).pathname,
              elsewhere: new URL(orderUrl(THIRD_ORDER)).pathname,
              otherHtml: await orderPage(THIRD_ORDER),
            },
          );
        return route.fulfill({ contentType: "image/png", body: PNG });
      },
    );
    const options = await connect(harness);
    await visit(harness, LIST_URL);
    expect(
      await syncFrom(options, LIST_URL, [FIRST_ORDER, SECOND_ORDER]),
    ).toMatchObject({ ok: true, started: 2 });
    await expect
      .poll(async () => await backfillState(harness), { timeout: 45_000 })
      .toMatchObject({ running: false, done: 2, failed: 2, succeeded: 0 });
    // Pictures were staged, but no clip went out for either page.
    expect(harness.mock.callsTo("media-upload").length).toBeGreaterThan(0);
    expect(harness.mock.clips).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("an order task for AB123 never accepts a page showing AB-123", async () => {
  const harness = await launch("consented");
  try {
    const hyphenated = `${ACCOUNT}/orders/8172986007799`;
    await harness.serve(hyphenated, await orderPage("AB-123"));
    harness.mock.setConfig((config) => {
      config.approvedDomains = ["shop.example"];
      config.settings.backgroundOrderFetch = true;
    });
    await connect(harness);
    harness.mock.tasks.push(orderTask(61, hyphenated, "AB123"));
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 30_000 })
      .toBe(1);
    expect(harness.mock.reports[0]).toEqual({
      id: taskId(61),
      body: { outcome: "failed", reason: "identity_mismatch", detail: "page" },
    });
    expect(harness.mock.clips).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("background tasks run only on an approved store with their mode on", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.settings.backgroundOrderFetch = true;
    });
    await connect(harness);
    // Cubby issued it, but the member never approved the store.
    harness.mock.tasks.push(
      orderTask(71, orderUrl(SECOND_ORDER), SECOND_ORDER),
    );
    const opened: string[] = [];
    harness.context.on("page", (page) => opened.push(page.url()));
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => harness.mock.reports.length).toBe(1);
    expect(harness.mock.reports[0]).toEqual({
      id: taskId(71),
      body: { outcome: "skipped", reason: "other", detail: "not_approved" },
    });
    expect(opened).toHaveLength(0);
    expect(harness.mock.clips).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("a receipt held for review with no Purchase offers Review in Cubby, never Save order", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.contexts.set(ORDER_URL, {
      orderStatus: "held",
      purchase: null,
    });
    const options = await connect(harness);
    const order = await visit(harness, ORDER_URL);
    await popupFor(options, order);
    await expect(options.locator("#memory")).toContainText("Held for review");
    await expect(
      options.getByRole("link", { name: "Review in Cubby ↗" }),
    ).toHaveAttribute("href", `${harness.mock.origin}/work?tab=engineering`);
    await expect(options.locator("#clipper")).toBeHidden();
    await expect(
      options.getByRole("button", { name: "Save order" }),
    ).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("Remember approves exactly the scope its label shows", async () => {
  const harness = await launch("consented");
  try {
    const listing = "https://store.shop.example/products/synthetic-kettle";
    await harness.serve(listing, productPage());
    harness.mock.setConfig((config) => {
      config.settings.livePopupMemory = false;
    });
    const options = await connect(harness);
    const product = await visit(harness, listing);
    // Without Cubby's answer, only the page's own host is offered.
    await popupFor(options, product);
    await options
      .getByLabel("Remember store.shop.example for future captures")
      .check();
    await options.getByRole("button", { name: "Save product" }).click();
    await expect(options.locator("#clip-result")).toContainText(
      "Saved product",
    );
    expect(clipBody(harness)).toMatchObject({
      approveDomain: true,
      approveDomainScope: "store.shop.example",
    });

    // With live memory, Cubby's suggested scope is shown and sent.
    harness.mock.setConfig((config) => {
      config.settings.livePopupMemory = true;
    });
    await popupFor(options, product);
    await options
      .getByLabel("Remember shop.example for future captures")
      .check();
    await options.getByRole("button", { name: "Save product" }).click();
    await expect.poll(() => harness.mock.callsTo("clip").length).toBe(2);
    expect(clipBody(harness, 1)).toMatchObject({
      approveDomain: true,
      approveDomainScope: "shop.example",
    });
  } finally {
    await harness.cleanup();
  }
});

/** Minimal valid solid-color RGBA PNG with arbitrary dimensions for layout tests. */
function makePng(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    let crc = 0xffffffff;
    for (let i = 4; i < 8 + data.length; i++)
      crc = crcTable[(crc ^ out[i]!) & 0xff]! ^ (crc >>> 8);
    out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) {
    row[1 + x * 4] = 80;
    row[1 + x * 4 + 1] = 140;
    row[1 + x * 4 + 2] = 100;
    row[1 + x * 4 + 3] = 255;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("product image selection prefers the hero photo over banners, logos and ads and stages one cover", async () => {
  const harness = await launch("consented");
  try {
    const heroUrl = `${SHOP}/img/kettle-hero.png`;
    const bannerAdUrl = `${SHOP}/img/other-brand-banner.png`;
    const logoUrl = `${SHOP}/img/store-logo.png`;
    const svgUrl = `${SHOP}/img/assistant.svg`;
    const relatedUrl = `${SHOP}/img/related-item.png`;
    const heroPng = makePng(600, 600);
    const bannerPng = makePng(1600, 820);
    const logoPng = makePng(2000, 220);
    const relatedPng = makePng(480, 480);
    const svgBody = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800"><rect width="800" height="800" fill="#222"/></svg>`;

    const fetched: string[] = [];
    await harness.context.route(`${SHOP}/img/**`, async (route) => {
      const url = route.request().url();
      fetched.push(url);
      if (url === heroUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          body: heroPng,
        });
      if (url === bannerAdUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          body: bannerPng,
        });
      if (url === logoUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          body: logoPng,
        });
      if (url === relatedUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/png",
          body: relatedPng,
        });
      if (url === svgUrl)
        return route.fulfill({
          status: 200,
          contentType: "image/svg+xml",
          body: svgBody,
        });
      return route.fulfill({ status: 404 });
    });

    await harness.serve(
      PRODUCT_URL,
      productPage(
        "",
        `
        <div id="recent-strip">
          <h2>Recently viewed</h2>
        </div>
        <div id="delivery-badge">
          <img src="${logoUrl}" alt="Example Market" style="width:124px;height:13px;" />
        </div>
        <div id="assistant-icon">
          <img src="${svgUrl}" alt="Shop Assistant" style="width:24px;height:24px;" />
        </div>
        <main data-ad="false">
          <div class="product-carousel">
            <a href="https://cdn.example/kettle-hero-full.jpg">
              <img src="${heroUrl}" alt="Synthetic Kettle stainless steel pour-over" style="width:500px;height:500px;" />
            </a>
          </div>
        </main>
        <section>
          <h2>Sponsored products related to this item</h2>
          <a href="/products/other-mug">
            <img src="${relatedUrl}" alt="Synthetic Kettle companion mug" style="width:200px;height:200px;" />
          </a>
        </section>
        <div style="margin-top:3600px;">
          <a href="/products/other-brand-promo">
            <img src="${bannerAdUrl}" alt="Other Brand Snacks" style="width:387px;height:202px;" />
          </a>
        </div>
        `,
      ),
    );

    const options = await connect(harness);
    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    await options.getByRole("button", { name: "Save product" }).click();
    await expect(options.locator("#clip-result")).toContainText(
      "Saved product",
    );

    const body = clipBody(harness);
    const candidates = (body["candidateImageUrls"] ?? []) as string[];
    expect(candidates[0]).toBe(heroUrl);
    expect(candidates).not.toContain(logoUrl);
    expect(candidates).not.toContain(svgUrl);
    expect(candidates).not.toContain(relatedUrl);
    expect(body["stagedMediaKeys"]).toHaveLength(1);
    expect(
      fetched.filter((url) => url === heroUrl).length,
    ).toBeGreaterThanOrEqual(1);
  } finally {
    await harness.cleanup();
  }
});

test("listing URLs without structured metadata detect as products cleanly and known recipes show Cubby memory", async () => {
  const harness = await launch("consented");
  try {
    const dpUrl = `${SHOP}/dp/B0SYNTEST1`;
    await harness.serve(
      dpUrl,
      `<!doctype html><html><head><title>Synthetic Mug</title></head><body>
      <main><h1>Synthetic Mug</h1><p>$14.50</p><button type="button">Add to Cart</button></main>
      </body></html>`,
    );
    const articleUrl = `${SHOP}/p/budget-guide`;
    await harness.serve(
      articleUrl,
      `<!doctype html><html><head><title>Budget Guide</title></head><body>
      <main><h1>Budget Guide</h1><p>This recipe costs about $20 for four servings.</p></main>
      </body></html>`,
    );
    const recipeUrl = `${SHOP}/recipes/synthetic-cookies`;
    await harness.serve(
      recipeUrl,
      `<!doctype html><html><head><title>Synthetic Cookies</title>
      <meta property="og:image" content="${SHOP}/img/cookies.png" />
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Recipe","name":"Synthetic Cookies","recipeIngredient":["1 cup flour"],"recipeInstructions":["Bake"]}</script>
      </head><body><h1>Synthetic Cookies</h1></body></html>`,
    );
    harness.mock.contexts.set(recipeUrl, {
      recipe: {
        shortcode: "RCP-SYN42",
        title: "Synthetic Cookies",
        cookCount: 2,
        lastCookedAt: "2026-11-10",
        hasCover: false,
      },
    });

    const options = await connect(harness);
    const dpTab = await visit(harness, dpUrl);
    await popupFor(options, dpTab);
    await expect(options.locator("#clip-kind")).toHaveText("Product");
    // Unrelated hosts never mint global ASINs client-side.
    const dpContext = harness.mock
      .callsTo("context")
      .find((call) => (call.body as { url?: string }).url === dpUrl);
    expect(
      (dpContext?.body as { identifiers?: unknown[] })?.identifiers ?? [],
    ).toEqual([]);

    // Articles under /p/ mentioning a price stay Page, never Product.
    const articleTab = await visit(harness, articleUrl);
    await popupFor(options, articleTab);
    await expect(options.locator("#clip-kind")).toHaveText("Page");

    // Multi-buybox product pages (one-time + subscribe + buy now + comparison
    // card) still detect as Product, while foreign-card collection grids stay Page.
    const multiBuyUrl = `${SHOP}/dp/B0SYNTEST2`;
    await harness.serve(
      multiBuyUrl,
      `<!doctype html><html><head><title>Synthetic Popcorn</title></head><body>
      <main><h1>Synthetic Popcorn</h1>
      <div class="buybox">
        <button type="button">Add to Cart</button>
        <button type="button">Buy Now</button>
        <button type="button">Add to Cart</button>
      </div>
      <ul>
        <li><a href="${SHOP}/dp/B0OTHER1">Other Snack</a><button type="button">Add to Cart</button></li>
        <li><a href="${SHOP}/dp/B0OTHER2">Another Snack</a><button type="button">Add to Cart</button></li>
      </ul></main></body></html>`,
    );
    const multiBuyTab = await visit(harness, multiBuyUrl);
    await popupFor(options, multiBuyTab);
    await expect(options.locator("#clip-kind")).toHaveText("Product");

    const gridUrl = `${SHOP}/products/snacks`;
    await harness.serve(
      gridUrl,
      `<!doctype html><html><head><title>Snacks</title></head><body>
      <main><h1>Snacks</h1><div class="grid">
        <div><a href="${SHOP}/products/item-1">Item 1</a><button type="button">Add to Cart</button></div>
        <div><a href="${SHOP}/products/item-2">Item 2</a><button type="button">Add to Cart</button></div>
        <div><a href="${SHOP}/products/item-3">Item 3</a><button type="button">Add to Cart</button></div>
      </div></main></body></html>`,
    );
    const gridTab = await visit(harness, gridUrl);
    await popupFor(options, gridTab);
    await expect(options.locator("#clip-kind")).toHaveText("Page");

    const unlinkedGridUrl = `${SHOP}/products/unlinked-snacks`;
    await harness.serve(
      unlinkedGridUrl,
      `<!doctype html><html><head><title>Snacks</title></head><body>
      <main><h1>Snacks</h1><div class="grid">
        <div><h3>Item 1</h3><button type="button">Add to Cart</button></div>
        <div><h3>Item 2</h3><button type="button">Add to Cart</button></div>
        <div><h3>Item 3</h3><button type="button">Buy Now</button></div>
      </div></main></body></html>`,
    );
    const unlinkedGridTab = await visit(harness, unlinkedGridUrl);
    await popupFor(options, unlinkedGridTab);
    await expect(options.locator("#clip-kind")).toHaveText("Page");

    // 404 error pages are refused instead of creating bogus Products.
    const notFoundUrl = `${SHOP}/missing-page`;
    await harness.serve(
      notFoundUrl,
      `<!doctype html><html><head><title>404</title></head><body><h1>404 Not Found</h1></body></html>`,
    );
    const notFoundTab = await visit(harness, notFoundUrl);
    await popupFor(options, notFoundTab);
    const clipsBefore404 = harness.mock.clips.length;
    await options.locator("#clip-save").click();
    await expect(options.locator("#clip-result")).toContainText(
      /error or 404/i,
    );
    expect(harness.mock.clips.length).toBe(clipsBefore404);

    // destination: "auto" refuses generic non-product homepages without posting.
    const homeUrl = `${SHOP}/`;
    await harness.serve(
      homeUrl,
      `<!doctype html><html><head><title>Synthetic Marketplace</title></head><body><h1>Welcome to Synthetic Marketplace</h1></body></html>`,
    );
    await visit(harness, homeUrl);
    const autoHome = await clipFrom(options, homeUrl, "auto");
    expect(autoHome).toMatchObject({
      ok: false,
      message: expect.stringMatching(/doesn’t look like/i),
    });
    expect(harness.mock.clips.length).toBe(clipsBefore404);

    // Known recipes show Cubby memory, cook count, and offer Add cover photo when missing.
    const recipeTab = await visit(harness, recipeUrl);
    await popupFor(options, recipeTab);
    await expect(options.locator("#memory")).toContainText("In Cubby");
    await expect(options.locator("#memory")).toContainText("RCP-SYN42");
    await expect(options.locator("#memory")).toContainText("Synthetic Cookies");
    await expect(options.locator("#memory")).toContainText("Cooked 2×");
    await expect(
      options.getByRole("button", { name: "Add cover photo" }),
    ).toBeVisible();
    await expect(options.locator("#clipper")).toBeHidden();

    // Collapsed debug inspector opens on demand and displays parsed metadata + text.
    const debugDrawer = options.locator("#debug-drawer");
    await expect(debugDrawer).toBeVisible();
    await expect(debugDrawer).not.toHaveAttribute("open", "");
    await debugDrawer.locator("summary").click();
    await expect(options.locator("#debug-meta")).toContainText("recipe");
    await expect(options.locator("#debug-meta")).toContainText("RCP-SYN42");
    await expect(options.locator("#debug-evidence")).toContainText(
      "Synthetic Cookies",
    );
  } finally {
    await harness.cleanup();
  }
});

test("Cubby-origin bridge pairs in one click, rejects cross-origin codes, and answers ping", async () => {
  const harness = await launch("consented");
  try {
    const cubbyPage = await harness.context.newPage();
    await cubbyPage.goto(harness.mock.origin + "/settings", {
      waitUntil: "domcontentloaded",
    });
    await expect
      .poll(() =>
        cubbyPage.evaluate(
          () => document.documentElement.dataset["cubbyCaptureVersion"] ?? null,
        ),
      )
      .toBe("0.14.0");

    const bridgeCall = (
      command: string,
      payload: Record<string, unknown> = {},
    ) =>
      cubbyPage.evaluate(
        ({ cmd, data }) =>
          new Promise<Record<string, unknown>>((resolve) => {
            const requestId = `req-${Date.now()}-${Math.random()}`;
            const onMessage = (event: MessageEvent) => {
              const msg = event.data as Record<string, unknown> | null;
              if (
                event.source === window &&
                msg?.["channel"] === "cubby-capture-bridge" &&
                msg?.["direction"] === "ext-to-web" &&
                msg?.["requestId"] === requestId
              ) {
                window.removeEventListener("message", onMessage);
                resolve(msg);
              }
            };
            window.addEventListener("message", onMessage);
            window.postMessage(
              {
                channel: "cubby-capture-bridge",
                direction: "web-to-ext",
                requestId,
                command: cmd,
                payload: data,
              },
              window.location.origin,
            );
          }),
        { cmd: command, data: payload },
      );

    const before = await bridgeCall("ping");
    expect(before).toMatchObject({
      ok: true,
      data: { installed: true, version: "0.14.0", connected: false },
    });

    // A syntactically valid connection code minted for another allowed origin
    // is rejected by the bridge's same-origin guard.
    const wrongOriginCode = `cubbycap1.${Buffer.from("http://127.0.0.1:9").toString("base64url")}.cct_${"Z".repeat(43)}`;
    const rejected = await bridgeCall("connect", {
      connectionCode: wrongOriginCode,
    });
    expect(rejected).toMatchObject({
      ok: false,
      error: "Connection code origin does not match this Cubby page.",
    });

    // A same-origin code pairs immediately with zero manual copy/paste.
    const connected = await bridgeCall("connect", {
      connectionCode: harness.mock.connectionCode,
    });
    expect(connected).toMatchObject({
      ok: true,
      data: { connected: true, version: "0.14.0" },
    });

    const after = await bridgeCall("ping");
    expect(after).toMatchObject({
      ok: true,
      data: { installed: true, connected: true, origin: harness.mock.origin },
    });

    // Malformed vendorAccountId is rejected rather than running unrestricted.
    const badAccount = await bridgeCall("runTasks", {
      vendorAccountId: "NOT-VALID",
    });
    expect(badAccount).toMatchObject({
      ok: false,
      error: "Invalid vendor account id.",
    });

    // Local-only inspection commands are refused from web pages.
    const webInspect = await bridgeCall("inspectUrl", {
      url: "https://shop.example/item",
    });
    expect(webInspect).toMatchObject({
      ok: false,
      error: "Not permitted from web pages.",
    });
  } finally {
    await harness.cleanup();
  }
});
