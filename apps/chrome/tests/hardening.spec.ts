import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { expect, test, type Page } from "@playwright/test";

import {
  connect,
  fireAlarm,
  FIRST_ORDER,
  historyCard,
  HISTORY_URL,
  launch,
  PNG,
  popupFor,
  quiet,
  SECOND_ORDER,
  visit,
  type Harness,
} from "./harness.ts";
import { amazonAccount, policy } from "./mock-cubby.ts";

/**
 * Guardrails of the 0.8.0 companion: where a background tab may land, what a
 * worker fetch may follow, the rolling daily cap, missing-orders recovery,
 * per-account background overrides, and what a page bundle never carries.
 * Every page is a synthetic fixture and Cubby is the local mock.
 */
const SHOP = "https://shop.example";
const BLOCKED = "https://blocked.example";
const PRODUCT_URL = `${SHOP}/products/synthetic-kettle`;
const PDF_URL = `${SHOP}/files/synthetic-manual.pdf`;
const AMAZON = "https://www.amazon.com";
const orderUrl = (id: string) =>
  `${AMAZON}/gp/your-account/order-details?orderID=${id}`;
const claim = () => new Date(Date.now() + 120_000).toISOString();
const taskId = (n: number) =>
  `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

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

test("a background tab that lands on a denied, unrelated or different item is closed unread", async () => {
  test.setTimeout(120_000);
  const harness = await launch("consented");
  try {
    const moved = `${SHOP}/products/moved`;
    const wrongAsin = `${AMAZON}/dp/B000000001`;
    // The same ASIN under a slug and a ref suffix is the same product.
    const asinLanding = `${AMAZON}/Synthetic-Kettle/dp/B000000002/ref=sr_1_1`;
    const lostOrder = orderUrl("111-0000000-0000007");
    await redirect(harness, moved, `${BLOCKED}/products/moved`);
    await harness.serve(`${BLOCKED}/products/moved`, productPage());
    await redirect(harness, wrongAsin, `${AMAZON}/dp/B000000999`);
    await harness.serve(`${AMAZON}/dp/B000000999`, productPage());
    await harness.serve(asinLanding, productPage());
    await redirect(harness, lostOrder, `${AMAZON}/`);
    await harness.serve(`${AMAZON}/`, productPage());
    harness.mock.setConfig((config) => {
      config.settings.backgroundOrderFetch = true;
      config.settings.backgroundProductEnrichment = true;
    });
    await connect(harness);
    const task = (n: number, kind: string, url: string) => ({
      id: taskId(n),
      kind: kind as "order_detail" | "product_enrichment",
      url,
      targetShortcode: kind === "order_detail" ? "PUR-SYN43" : "PRD-SYN27",
      vendorAccountId: url.startsWith(AMAZON)
        ? amazonAccount.vendorAccountId
        : null,
      claimExpiresAt: claim(),
    });
    harness.mock.tasks.push(
      task(1, "product_enrichment", moved),
      task(2, "product_enrichment", wrongAsin),
      task(3, "order_detail", lostOrder),
      task(4, "product_enrichment", asinLanding),
    );
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 30_000 })
      .toBe(3);
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 30_000 })
      .toBe(4);
    expect(harness.mock.reports).toEqual([
      { id: taskId(1), body: { outcome: "skipped", reason: "denied_domain" } },
      {
        id: taskId(2),
        body: { outcome: "failed", reason: "not_found", detail: "redirected" },
      },
      {
        id: taskId(3),
        body: {
          outcome: "failed",
          reason: "layout_changed",
          detail: "redirected",
        },
      },
      { id: taskId(4), body: { outcome: "completed" } },
    ]);
    // Only the product that kept its ASIN was read and sent.
    expect(harness.mock.callsTo("clip")).toHaveLength(1);
    expect(clipBody(harness)).toMatchObject({
      destination: "product",
      targetProductId: "PRD-SYN27",
      pageUrl: asinLanding,
    });
    expect(harness.mock.requests).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("worker image fetches drop redirects to denied sites, and Cubby never sees signed image queries", async () => {
  // A plain-http host the worker can actually reach (the test resolver
  // leaves 127.0.0.1 alone), so the redirect is followed and the response
  // arrives; only the check on its final URL keeps it out.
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
        `<meta property="og:image" content="${SHOP}/img/kettle.png?sig=SIGNED-SECRET-1#frag" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Synthetic Kettle","image":"${SHOP}/img/moved.png"}</script>`,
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
      `${SHOP}/img/kettle.png`,
      `${SHOP}/img/moved.png`,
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
    // The redirect was followed and answered, and still nothing was kept.
    expect(deniedHits).toBeGreaterThan(0);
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
    harness.mock.tasks.push({
      id: taskId(21),
      kind: "product_enrichment",
      url: PRODUCT_URL,
      targetShortcode: "PRD-SYN27",
      vendorAccountId: null,
      claimExpiresAt: claim(),
    });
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

test("an account that turns background fetch on runs order tasks while the member default is off", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.settings.backgroundOrderFetch = false;
      config.vendorAccounts[0]!.backgroundFetch = policy(true);
    });
    await connect(harness);
    harness.mock.tasks.push({
      id: taskId(31),
      kind: "order_detail",
      url: orderUrl(SECOND_ORDER),
      targetShortcode: "PUR-SYN43",
      vendorAccountId: amazonAccount.vendorAccountId,
      claimExpiresAt: claim(),
    });
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 30_000 })
      .toBe(1);
    expect(harness.mock.callsTo("tasks/next").at(-1)!.body).toEqual({
      kinds: ["order_detail"],
    });
    expect(harness.mock.reports[0]).toEqual({
      id: taskId(31),
      body: { outcome: "completed" },
    });
    expect(harness.mock.requests.map((order) => order.orderId)).toEqual([
      SECOND_ORDER,
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("a missing-orders sync counts failures, survives a worker restart, and keeps Retry", async () => {
  const harness = await launch("consented");
  try {
    // The second order's page reads as no receipt at all.
    await harness.serve(
      orderUrl(SECOND_ORDER),
      "<!doctype html><title>Order details</title><p>Nothing here.</p>",
    );
    const options = await connect(harness);
    const list = await visit(harness, HISTORY_URL);
    await popupFor(options, list);
    await expect(options.locator("#backfill-status")).toHaveText(
      "2 of 2 orders on this page aren’t in Cubby yet.",
    );
    await options
      .getByRole("button", { name: "Sync 2 missing orders" })
      .click();
    await expect(options.locator("#backfill-status")).toHaveText(
      "Synced 1 of 2 orders. 1 couldn’t be read.",
      { timeout: 30_000 },
    );
    await popupFor(options, list);
    await expect(
      options.getByRole("button", { name: "Retry 1 missing order" }),
    ).toBeVisible();
    const progress = await harness.worker.evaluate(
      async () => (await chrome.storage.session.get("backfill"))["backfill"],
    );
    expect(progress).toMatchObject({
      total: 2,
      done: 2,
      succeeded: 1,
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
            workerTabId: find(orphanUrl),
            total: 2,
            done: 1,
            succeeded: 1,
            failed: 0,
            running: true,
          },
        });
      },
      { orphanUrl: orphan.url(), listUrl: HISTORY_URL },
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
    const orderPage = `${SHOP}/orders/SYN-1001`;
    await harness.serve(
      orderPage,
      `<!doctype html><html><head><title>Order SYN-1001</title>
<meta property="og:description" content="Sent to SECRET@example.com" />
<meta property="og:url" content="${orderPage}?session=SECRET-session#SECRET-frag" />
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
    await visit(harness, orderPage);
    expect(await clipFrom(options, orderPage, "order")).toMatchObject({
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
      "og:description": "Sent to [email]",
      "og:url": orderPage,
    });
    expect(JSON.stringify(body)).not.toContain("SECRET");
  } finally {
    await harness.cleanup();
  }
});

test("a PDF page sends the PDF's own bytes, and refuses when they cannot be copied", async () => {
  const harness = await launch("consented");
  try {
    let refuse = false;
    await harness.context.route(PDF_URL, (route) =>
      refuse && route.request().serviceWorker()
        ? route.fulfill({ status: 403, body: "" })
        : route.fulfill({
            contentType: "application/pdf",
            body: Buffer.from("%PDF-1.4\n%synthetic\n"),
          }),
    );
    const options = await connect(harness);
    await visit(harness, PDF_URL);
    expect(await clipFrom(options, PDF_URL, "document")).toMatchObject({
      ok: true,
    });
    expect(harness.mock.callsTo("media-upload")[0]!.body).toEqual({
      files: [
        {
          contentType: "application/pdf",
          byteLength: expect.any(Number),
          filename: "synthetic-manual.pdf",
        },
      ],
    });
    const [key] = clipBody(harness)["stagedMediaKeys"] as string[];
    expect(harness.mock.uploads.get(key!)).toMatchObject({
      contentType: "application/pdf",
    });

    refuse = true;
    expect(await clipFrom(options, PDF_URL, "document")).toEqual({
      ok: false,
      message: "Couldn’t copy this PDF. Download it, then send it to Cubby.",
    });
    expect(harness.mock.callsTo("clip")).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("a cover pick never crops a tab the member left, and never sends a URL-only cover", async () => {
  const harness = await launch("consented", { activeTab: true });
  try {
    await harness.serve(
      PRODUCT_URL,
      productPage(
        "",
        `<img src="${SHOP}/img/kettle.png" width="240" height="240" alt="Kettle" />`,
      ),
    );
    // The CDN refuses the worker, so only a crop could copy the image.
    await harness.context.route(`${SHOP}/img/kettle.png`, (route) =>
      route.request().serviceWorker()
        ? route.fulfill({ status: 403, body: "" })
        : route.fulfill({ contentType: "image/png", body: PNG }),
    );
    harness.mock.contexts.set(PRODUCT_URL, {
      product: {
        shortcode: "PRD-SYN27",
        name: "Synthetic Kettle",
        purchaseCount: 1,
        lastPurchasedAt: null,
        lastPrice: null,
        hasCover: false,
      },
    });
    const options = await connect(harness);
    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    await options.getByRole("button", { name: "Add cover" }).click();
    await expect(options.locator("#cover-candidates button")).toHaveCount(1);
    // The member stays on the popup's tab: the product page is not in front.
    await options.bringToFront();
    await options
      .locator("#cover-candidates button")
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(options.locator("#connect-error")).toHaveText(
      "Couldn’t copy that image. Keep the page in front and try again.",
    );
    expect(
      await harness.worker.evaluate(
        async () =>
          (await chrome.storage.session.get("pendingCover"))["pendingCover"],
      ),
    ).toBeUndefined();
    await expect(options.locator("#cover")).toBeHidden();
    expect(harness.mock.callsTo("media-upload")).toHaveLength(0);
    expect(harness.mock.callsTo("clip")).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("a task page that navigates to another ASIN while it is read sends nothing", async () => {
  test.setTimeout(120_000);
  const harness = await launch("consented");
  try {
    const asin = (n: number) => `B00000000${n}`;
    const imageFetches: string[] = [];
    for (const n of [2, 3, 4])
      await harness.serve(
        `${AMAZON}/dp/${asin(n)}`,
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
      config.settings.backgroundProductEnrichment = true;
    });
    await connect(harness);
    // The page moves to another ASIN in the same document (as a storefront
    // script would): item 2 right after it is read, item 3 just before.
    await harness.worker.evaluate(() => {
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
        if (url?.includes("B000000003")) await moveTo(tabId, "/dp/B000000993");
        const result = await original(injection);
        if (url?.includes("B000000002")) await moveTo(tabId, "/dp/B000000992");
        return result;
      }) as typeof scripting.executeScript;
    });
    harness.mock.tasks.push(
      ...[2, 3, 4].map((n) => ({
        id: taskId(40 + n),
        kind: "product_enrichment" as const,
        url: `${AMAZON}/dp/${asin(n)}`,
        targetShortcode: "PRD-SYN27",
        vendorAccountId: amazonAccount.vendorAccountId,
        claimExpiresAt: claim(),
      })),
    );
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 45_000 })
      .toBe(3);
    expect(harness.mock.reports).toEqual([
      {
        id: taskId(42),
        body: { outcome: "failed", reason: "not_found", detail: "navigated" },
      },
      {
        id: taskId(43),
        body: { outcome: "failed", reason: "not_found", detail: "navigated" },
      },
      { id: taskId(44), body: { outcome: "completed" } },
    ]);
    // Only the page that stayed put staged its picture and was clipped.
    expect(imageFetches).toEqual([`${SHOP}/img/item-4.png`]);
    expect(harness.mock.callsTo("media-upload")).toHaveLength(1);
    expect(harness.mock.callsTo("clip")).toHaveLength(1);
    expect(clipBody(harness)).toMatchObject({
      pageUrl: `${AMAZON}/dp/${asin(4)}`,
    });
  } finally {
    await harness.cleanup();
  }
});

test("a card receipt keeps its payment method and total while loyalty, private objects, query strings and hidden link text stay out", async () => {
  const harness = await launch("consented");
  try {
    const orderPage = `${SHOP}/orders/SYN-2002`;
    const workerImages: string[] = [];
    await harness.context.route(/^https:\/\/shop\.example\/img\//u, (route) => {
      if (route.request().serviceWorker())
        workerImages.push(route.request().url());
      return route.fulfill({ contentType: "image/png", body: PNG });
    });
    await harness.serve(
      orderPage,
      `<!doctype html><html><head><title>Order SYN-2002</title>
<meta property="og:url" content="${orderPage}?id=SECRET-og-id&session=SECRET-session#SECRET-frag" />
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
 "url":"${orderPage}?session=SECRET-session#SECRET-frag"}</script>
</head><body>
<h1>Order SYN-2002</h1>
<p>Total $26.47</p>
<a href="/products/synthetic-kettle">Synthetic Kettle<span hidden> SECRET-hidden-link</span><span aria-hidden="true"> SECRET-aria-link</span><input value="SECRET-input-link" /></a>
</body></html>`,
    );
    const options = await connect(harness);
    await visit(harness, orderPage);
    expect(await clipFrom(options, orderPage, "order")).toMatchObject({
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
        url: orderPage,
      },
    ]);
    expect(body["openGraph"]).toMatchObject({
      "og:url": orderPage,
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

test("a signed PDF link is looked up, clipped and sent from downloads without its query", async () => {
  const harness = await launch("consented");
  try {
    const query = "?X-Amz-Signature=SIGNED-sig&id=SIGNED-id&token=SIGNED-token";
    const signedPdf = `${PDF_URL}${query}#page=2`;
    const workerFetches: string[] = [];
    await harness.context.route(
      /^https:\/\/shop\.example\/files\/synthetic-manual\.pdf/u,
      (route) => {
        if (route.request().serviceWorker())
          workerFetches.push(route.request().url());
        return route.fulfill({
          contentType: "application/pdf",
          body: Buffer.from("%PDF-1.4\n%synthetic\n"),
        });
      },
    );
    harness.mock.contexts.set(PDF_URL, {
      recentProducts: [{ shortcode: "PRD-SYN27", name: "Synthetic Kettle" }],
    });
    const options = await connect(harness);
    const pdf = await visit(harness, signedPdf);
    await popupFor(options, pdf);
    await expect(options.locator("#clip-kind")).toHaveText("PDF");
    await expect
      .poll(() => harness.mock.callsTo("context").map((call) => call.body))
      .toContainEqual({ url: PDF_URL, title: "synthetic-manual.pdf" });
    await options
      .locator("#clip-picker")
      .getByLabel("Synthetic Kettle")
      .check();
    await options.getByRole("button", { name: "Attach PDF" }).click();
    await expect(options.locator("#clip-result")).toContainText(
      "Saved document",
    );
    expect(clipBody(harness)).toMatchObject({
      destination: "document",
      targetProductId: "PRD-SYN27",
      pageUrl: PDF_URL,
      title: "synthetic-manual.pdf",
    });
    expect(clipBody(harness)["stagedMediaKeys"]).toHaveLength(1);

    // A downloaded PDF from a signed link.
    await harness.worker.evaluate(async (url) => {
      await chrome.storage.local.set({
        pendingDownload: {
          id: 9,
          filename: "synthetic-manual.pdf",
          url,
          at: new Date().toISOString(),
        },
      });
    }, `${PDF_URL}${query}`);
    await options.reload();
    await options.getByRole("button", { name: "Send to Cubby" }).click();
    await expect.poll(() => harness.mock.callsTo("clip").length).toBe(2);
    expect(clipBody(harness, 1)).toMatchObject({
      destination: "document",
      pageUrl: PDF_URL,
      stagedMediaKeys: [expect.any(String)],
    });
    // The bytes came from the signed links; Cubby never saw their queries.
    expect(workerFetches).toEqual([`${PDF_URL}${query}`, `${PDF_URL}${query}`]);
    expect(JSON.stringify(harness.mock.calls)).not.toContain("SIGNED");
  } finally {
    await harness.cleanup();
  }
});

test("quiet backfill stops at the rolling daily cap and counts each page it opens", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.vendorAccounts[0]!.quietBackfill = policy(true);
      config.settings.backgroundDailyCap = 2;
    });
    await connect(harness);
    // One background tab already opened in the last day.
    await harness.worker.evaluate(() =>
      chrome.storage.local.set({ runnerClaims: [Date.now() - 3_600_000] }),
    );
    await visit(harness, HISTORY_URL);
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
        total: 2,
        done: 1,
        succeeded: 1,
      });
    await quiet();
    expect(harness.mock.requests.map((order) => order.orderId)).toEqual([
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

test("a finished sync stays with its own Your Orders page, so the next page offers Sync", async () => {
  const harness = await launch("consented");
  try {
    const THIRD = "111-0000000-0000003";
    const FOURTH = "111-0000000-0000004";
    const nextPage = `${HISTORY_URL}?startIndex=10`;
    await harness.serve(
      /\/gp\/css\/order-history\?startIndex=10$/u,
      historyCard(THIRD) + historyCard(FOURTH),
    );
    const options = await connect(harness);
    const list = await visit(harness, HISTORY_URL);
    await popupFor(options, list);
    await options
      .getByRole("button", { name: "Sync 2 missing orders" })
      .click();
    await expect(options.locator("#backfill-status")).toHaveText(
      "Synced 2 of 2 orders.",
      { timeout: 30_000 },
    );
    expect(
      await harness.worker.evaluate(
        async () => (await chrome.storage.session.get("backfill"))["backfill"],
      ),
    ).toMatchObject({ listUrl: HISTORY_URL, running: false });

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
    await list.goto(HISTORY_URL);
    await popupFor(options, list);
    await expect(options.locator("#backfill-status")).toHaveText(
      "Synced 2 of 2 orders.",
    );
  } finally {
    await harness.cleanup();
  }
});
