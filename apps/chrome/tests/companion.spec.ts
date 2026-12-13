import { retailerIntakeExternalKey } from "@cubby/schemas/retailer-intake";
import { expect, test, type Page } from "@playwright/test";

import {
  connect,
  fireAlarm,
  FIRST_ORDER,
  HISTORY_URL,
  launch,
  ORDER_URL,
  PNG,
  popupFor,
  quiet,
  SECOND_ORDER,
  storedActivity,
  visit,
  type Harness,
} from "./harness.ts";
import { amazonAccount, policy } from "./mock-cubby.ts";

/**
 * The 0.8.0 companion: config sync, live Cubby memory, the universal clipper,
 * cover picks, missing-orders sync, the background runner and the deny list.
 * Every page is a synthetic fixture and Cubby is the local mock.
 */
const SHOP = "https://shop.example";
const PRODUCT_URL = `${SHOP}/products/synthetic-kettle`;
const RECIPE_URL = "https://recipes.example/recipe/synthetic-soup";
const BANK_URL = "https://www.chase.com/account/order-confirmation";
const THANKS_URL = `${SHOP}/checkout/thank-you`;
const PDF_URL = `${SHOP}/files/synthetic-manual.pdf`;
const TASK_ORDER = "00000000-0000-4000-8000-00000000000a";
const TASK_PRODUCT = "00000000-0000-4000-8000-00000000000b";
const TASK_SIGNIN = "00000000-0000-4000-8000-00000000000c";
const TASK_STALE = "00000000-0000-4000-8000-00000000000d";
const HANDOFF = "00000000-0000-4000-8000-0000000000e1";

const productPage = `<!doctype html><html><head>
<title>Synthetic Kettle – Example Shop</title>
<meta property="og:type" content="product" />
<meta property="og:title" content="Synthetic Kettle" />
<meta property="og:image" content="${SHOP}/img/kettle.png" />
<meta name="csrf-token" content="csrf-SECRET-value" />
<link rel="canonical" href="${PRODUCT_URL}?utm_source=mail&session=SECRET" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Synthetic Kettle","sku":"SYN-KTL-1","gtin13":"0000000000017","image":"${SHOP}/img/kettle.png"}</script>
<script>window.secretToken = "SECRET-inline-script";</script>
</head><body>
<h1>Synthetic Kettle</h1>
<p>Price $17.99 · Contact help@example.com</p>
<img src="${SHOP}/img/kettle.png" width="240" height="240" alt="Kettle" />
<form><input name="email" value="SECRET-input" /><input type="password" value="SECRET-password" hidden /><textarea>SECRET-textarea</textarea></form>
<a href="/products/synthetic-lid?ref=SECRET">Matching lid</a>
</body></html>`;

const recipePage = `<!doctype html><html><head>
<title>Synthetic Soup</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Recipe","name":"Synthetic Soup","recipeIngredient":["1 cup water","1 tsp salt"]}</script>
</head><body>
<article class="wprm-recipe-container" data-tracking="SECRET-attr">
<h2>Synthetic Soup</h2><ul><li>1 cup water</li><li>1 tsp salt</li></ul>
<ol><li>Boil the water.</li><li>Add salt.</li></ol>
<input value="SECRET-servings" />
</article>
</body></html>`;

const thanksPage = `<!doctype html><html><head><title>Thank you for your order</title></head>
<body><h1>Order #SYN-1001 confirmed</h1></body></html>`;

async function serveFixtures(harness: Harness) {
  await harness.serve(PRODUCT_URL, productPage);
  await harness.serve(`${SHOP}/img/kettle.png`, PNG, "image/png");
  await harness.serve(RECIPE_URL, recipePage);
  await harness.serve(THANKS_URL, thanksPage);
  await harness.serve(BANK_URL, thanksPage);
  await harness.serve("https://blocked.example/order-confirmation", thanksPage);
  await harness.serve(
    PDF_URL,
    Buffer.from("%PDF-1.4\n%synthetic\n"),
    "application/pdf",
  );
}

const badgeText = (harness: Harness, page: Page) =>
  harness.worker.evaluate(async (url) => {
    const [tab] = (await chrome.tabs.query({})).filter(
      (candidate) => candidate.url === url,
    );
    return chrome.action.getBadgeText({ tabId: tab!.id! });
  }, page.url());

test("config syncs with ETag, reports a heartbeat, and keeps the key out of page scripts", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await expect
      .poll(() => harness.mock.callsTo("heartbeat").length)
      .toBeGreaterThan(0);
    expect(harness.mock.callsTo("heartbeat")[0]!.body).toEqual({
      extensionVersion: "0.8.0",
      grantedOrigins: expect.arrayContaining(["https://*/*"]),
    });
    expect(harness.mock.configResponses[0]).toBe(200);
    await options.reload();
    await expect.poll(() => harness.mock.configResponses.at(-1)).toBe(304);
    harness.mock.setConfig((config) => {
      config.grant.deviceLabel = "Renamed Chrome";
    });
    await options.reload();
    await expect(options.locator("#account")).toHaveText(
      "Renamed Chrome · Example Member",
    );
    expect(harness.mock.configResponses.at(-1)).toBe(200);

    // A script running in a page cannot read the stored capture key.
    await serveFixtures(harness);
    await visit(harness, PRODUCT_URL);
    const fromPage = await harness.worker.evaluate(async (url) => {
      const [tab] = (await chrome.tabs.query({})).filter(
        (candidate) => candidate.url === url,
      );
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: tab!.id! },
        func: async () => {
          try {
            const stored = await chrome.storage.local.get("connection");
            return JSON.stringify(stored);
          } catch (error) {
            return "blocked: " + String(error);
          }
        },
      });
      return result?.result;
    }, PRODUCT_URL);
    expect(fromPage).toMatch(/^blocked: /u);
    expect(fromPage).not.toContain(harness.mock.token);
  } finally {
    await harness.cleanup();
  }
});

test("the popup shows live Cubby memory for a known order and a known product", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    harness.mock.contexts.set(
      "https://www.amazon.com/gp/your-account/order-details",
      {
        purchase: {
          shortcode: "PUR-SYN42",
          title: "Amazon",
          date: null,
          amount: 26.47,
          stage: "settled",
          completenessScore: 1,
          openGapCount: 0,
          openGaps: [],
        },
      },
    );
    harness.mock.contexts.set(PRODUCT_URL, {
      product: {
        shortcode: "PRD-SYN27",
        name: "Synthetic Kettle",
        purchaseCount: 2,
        lastPurchasedAt: "2026-01-15",
        lastPrice: 17.99,
        hasCover: true,
      },
      recentProducts: [{ shortcode: "PRD-SYN27", name: "Synthetic Kettle" }],
    });
    const options = await connect(harness);
    const order = await visit(harness, ORDER_URL);
    await popupFor(options, order);
    const memory = options.locator("#memory");
    await expect(memory).toContainText("PUR-SYN42");
    await expect(memory).toContainText(
      "Amazon · $26.47 · 100% complete · Settled",
    );
    await expect(
      memory.getByRole("link", { name: "Open in Cubby ↗" }),
    ).toHaveAttribute("href", `${harness.mock.origin}/PUR-SYN42`);
    await expect(memory.getByRole("link", { name: "App" })).toHaveAttribute(
      "href",
      "cubby://entity/PUR-SYN42",
    );
    expect(harness.mock.callsTo("context").at(-1)!.body).toMatchObject({
      url: `https://www.amazon.com/gp/your-account/order-details?orderID=${FIRST_ORDER}`,
      orderId: FIRST_ORDER,
    });

    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    await expect(memory).toContainText("PRD-SYN27");
    await expect(memory).toContainText(
      "Synthetic Kettle · Bought 2× · last $17.99",
    );
    await expect(
      memory.getByRole("button", { name: "Update cover" }),
    ).toBeVisible();
    await expect(options.locator("#clipper")).toBeHidden();
    expect(harness.mock.callsTo("context").at(-1)!.body).toMatchObject({
      identifiers: expect.arrayContaining([
        { kind: "sku", value: "SYN-KTL-1" },
        { kind: "ean", value: "0000000000017" },
      ]),
    });
  } finally {
    await harness.cleanup();
  }
});

test("a recipe saves in one click, with no form values, scripts or tokens", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    const options = await connect(harness);
    const recipe = await visit(harness, RECIPE_URL);
    await popupFor(options, recipe);
    await expect(options.locator("#clip-kind")).toHaveText("Recipe");
    await options.getByRole("button", { name: "Save recipe" }).click();
    await expect(options.locator("#clip-result")).toContainText(
      "Saved recipe to Cubby.",
    );
    await expect(
      options
        .locator("#clip-result")
        .getByRole("link", { name: "Open in Cubby ↗" }),
    ).toHaveAttribute("href", `${harness.mock.origin}/RCP-SYN22`);
    const [clip] = harness.mock.callsTo("clip");
    const body = clip!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      destination: "recipe",
      pageUrl: RECIPE_URL,
      title: "Synthetic Soup",
      jsonLd: [expect.objectContaining({ "@type": "Recipe" })],
    });
    expect(String(body["recipeHtml"])).toContain("Boil the water.");
    expect(JSON.stringify(body)).not.toContain("SECRET");
    expect(await storedActivity(harness)).toEqual([
      expect.objectContaining({
        entityShortcode: "RCP-SYN22",
        outcome: "saved",
      }),
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("an unseen product asks for its destination and can remember the store", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    harness.mock.contexts.set(PRODUCT_URL, {
      recentProjects: [
        { shortcode: "PRJ-SYN23", name: "Kitchen refresh" },
        { shortcode: "PRJ-SYN24", name: "Garden beds" },
      ],
    });
    const options = await connect(harness);
    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    await expect(options.locator("#clip-kind")).toHaveText("Product");
    await expect(options.locator("#clip-title")).toHaveText("Synthetic Kettle");
    await options.getByLabel("Attach to Project").check();
    const save = options.getByRole("button", { name: "Save product" });
    await expect(save).toBeDisabled();
    await options.getByLabel("Search destinations").fill("kitchen");
    await expect(options.locator("#clip-picker li")).toHaveCount(1);
    await options.getByLabel("Kitchen refresh").check();
    await options.getByLabel("Variant or note").fill("Matte black");
    await options
      .getByLabel("Remember shop.example for future captures")
      .check();
    await save.click();
    await expect(options.locator("#clip-result")).toContainText(
      "Saved product",
    );
    const body = harness.mock.callsTo("clip")[0]!.body as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      destination: "product",
      targetProjectId: "PRJ-SYN23",
      approveDomain: true,
      canonicalUrl: PRODUCT_URL,
      candidateImageUrls: [`${SHOP}/img/kettle.png`],
      openGraph: expect.objectContaining({ "og:type": "product" }),
      links: [{ href: `${SHOP}/products/synthetic-lid`, text: "Matching lid" }],
    });
    expect(String(body["compactText"])).toMatch(/^Member note: Matte black\n/u);
    expect(String(body["compactText"])).toContain("[email]");
    expect(JSON.stringify(body)).not.toContain("SECRET");
    // A picture is staged when the worker can fetch it; the URL always goes.
    const staged = (body["stagedMediaKeys"] ?? []) as string[];
    for (const key of staged)
      expect(harness.mock.uploads.get(key)?.bytes).toBeGreaterThan(0);
  } finally {
    await harness.cleanup();
  }
});

test("a PDF page attaches to the Product, Purchase or Project picked", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    harness.mock.contexts.set(PDF_URL, {
      recentProducts: [{ shortcode: "PRD-SYN27", name: "Synthetic Kettle" }],
      recentProjects: [{ shortcode: "PRJ-SYN23", name: "Kitchen refresh" }],
    });
    const options = await connect(harness);
    const pdf = await visit(harness, PDF_URL);
    await popupFor(options, pdf);
    await expect(options.locator("#clip-kind")).toHaveText("PDF");
    const attach = options.getByRole("button", { name: "Attach PDF" });
    await expect(attach).toBeDisabled();
    await options
      .locator("#clip-picker")
      .getByLabel("Synthetic Kettle")
      .check();
    await attach.click();
    await expect(options.locator("#clip-result")).toContainText(
      "Saved document",
    );
    expect(harness.mock.callsTo("clip")[0]!.body).toMatchObject({
      destination: "document",
      targetProductId: "PRD-SYN27",
      pageUrl: PDF_URL,
    });
  } finally {
    await harness.cleanup();
  }
});

test("a downloaded PDF waits in the popup and sends its bytes to Cubby on one click", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    const options = await connect(harness);
    // Chrome for Testing cancels downloads of routed responses, so this
    // starts from the state the downloads listener records for a finished
    // PDF from a readable site.
    await harness.worker.evaluate(async (url) => {
      await chrome.storage.local.set({
        pendingDownload: {
          id: 7,
          filename: "synthetic-manual.pdf",
          url,
          at: new Date().toISOString(),
        },
      });
      await chrome.action.setBadgeText({ text: "PDF" });
    }, PDF_URL);
    await options.reload();
    await expect(options.locator("#download-name")).toHaveText(
      "Send synthetic-manual.pdf to Cubby?",
    );
    await options.getByRole("button", { name: "Send to Cubby" }).click();
    await expect.poll(() => harness.mock.callsTo("clip").length).toBe(1);
    const body = harness.mock.callsTo("clip")[0]!.body as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      destination: "document",
      title: "synthetic-manual.pdf",
      pageUrl: PDF_URL,
    });
    const [key] = body["stagedMediaKeys"] as string[];
    expect(harness.mock.uploads.get(key!)).toMatchObject({
      contentType: "application/pdf",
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
    await expect(options.locator("#download")).toBeHidden();
    expect(
      await harness.worker.evaluate(() => chrome.action.getBadgeText({})),
    ).toBe("");
  } finally {
    await harness.cleanup();
  }
});

test("a cover pick previews the image and falls back to a visible-tab crop", async () => {
  // Opening the popup grants activeTab, which screenshots need; automation
  // cannot click the toolbar, so this build holds the equivalent grant.
  const harness = await launch("consented", { activeTab: true });
  try {
    await serveFixtures(harness);
    // The CDN refuses the worker's own request, as a hotlink-protected CDN
    // would; the page itself still shows the image.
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
      recentProducts: [{ shortcode: "PRD-SYN27", name: "Synthetic Kettle" }],
    });
    const options = await connect(harness);
    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    await options.getByRole("button", { name: "Add cover" }).click();
    await expect(options.locator("#cover-candidates button")).toHaveCount(1);
    // The crop captures the visible tab, so the product page stays in front.
    await product.bringToFront();
    await options
      .locator("#cover-candidates button")
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect
      .poll(() =>
        harness.worker.evaluate(async () => {
          const { pendingCover } =
            await chrome.storage.session.get("pendingCover");
          return (pendingCover as { via?: string } | undefined)?.via;
        }),
      )
      .toBe("crop");
    await options.bringToFront();
    await expect(options.locator("#cover")).toBeVisible();
    await expect(options.locator(".cover-thumb")).toHaveAttribute(
      "src",
      /^data:image\/jpeg;base64,/u,
    );
    await options
      .locator("#cover-picker")
      .getByLabel("Synthetic Kettle")
      .check();
    await options.getByRole("button", { name: "Set cover" }).click();
    await expect.poll(() => harness.mock.callsTo("clip").length).toBe(1);
    const body = harness.mock.callsTo("clip")[0]!.body as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      destination: "product_cover",
      targetProductId: "PRD-SYN27",
      candidateImageUrls: [`${SHOP}/img/kettle.png`],
    });
    const [key] = body["stagedMediaKeys"] as string[];
    expect(harness.mock.uploads.get(key!)).toMatchObject({
      contentType: expect.stringMatching(/^image\/(?:webp|jpeg)$/u),
    });
    await expect(options.locator("#cover")).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("Your Orders syncs only the orders Cubby lacks and keeps no order list", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    // Cubby already has the first order.
    harness.mock.orders.set(
      retailerIntakeExternalKey("amazon", FIRST_ORDER),
      {} as never,
    );
    const list = await visit(harness, HISTORY_URL);
    await quiet();
    expect(harness.mock.callsTo("missing-orders")).toHaveLength(0);
    await popupFor(options, list);
    await expect(options.locator("#backfill-status")).toHaveText(
      "1 of 2 orders on this page aren’t in Cubby yet.",
    );
    expect(harness.mock.callsTo("missing-orders")[0]!.body).toEqual({
      vendorDomain: "amazon.com",
      orderIds: [FIRST_ORDER, SECOND_ORDER],
    });
    const opened: string[] = [];
    harness.context.on("page", (page) => opened.push(page.url()));
    await options.getByRole("button", { name: "Sync 1 missing order" }).click();
    await expect.poll(() => harness.mock.requests.length).toBe(1);
    expect(harness.mock.requests[0]!.orderId).toBe(SECOND_ORDER);
    await expect(options.locator("#backfill-status")).toHaveText(
      "Synced 1 of 1 orders.",
    );
    // One quiet tab, closed afterwards.
    expect(opened).toHaveLength(1);
    await expect
      .poll(() =>
        harness.context
          .pages()
          .filter((page) => page.url().includes(SECOND_ORDER)),
      )
      .toHaveLength(0);
    const stored = await harness.worker.evaluate(async () =>
      JSON.stringify([
        await chrome.storage.local.get(null as unknown as string[]),
        await chrome.storage.session.get(null as unknown as string[]),
      ]),
    );
    expect(stored).not.toContain(FIRST_ORDER);
  } finally {
    await harness.cleanup();
  }
});

test("quiet backfill syncs a Your Orders page on load when Cubby enables it", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.vendorAccounts[0]!.quietBackfill = policy(true);
    });
    await connect(harness);
    await visit(harness, HISTORY_URL);
    await expect
      .poll(() => harness.mock.requests.length, { timeout: 30_000 })
      .toBe(2);
    expect(harness.mock.requests.map((order) => order.orderId)).toEqual([
      FIRST_ORDER,
      SECOND_ORDER,
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("the background runner completes tasks in one quiet tab, stops at sign-in, and recovers after a worker restart", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    const signIn =
      "https://www.amazon.com/ap/signin?openid.return_to=synthetic";
    await harness.context.route(
      `https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000009`,
      (route) => route.fulfill({ status: 302, headers: { location: signIn } }),
    );
    await harness.context.route(signIn, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<title>Amazon Sign-In</title><form name='signIn'><input type='password'></form>",
      }),
    );
    harness.mock.setConfig((config) => {
      config.settings.backgroundOrderFetch = true;
      config.settings.backgroundProductEnrichment = true;
    });
    await connect(harness);
    const claim = new Date(Date.now() + 120_000).toISOString();
    harness.mock.tasks.push(
      {
        id: TASK_ORDER,
        kind: "order_detail",
        url: `https://www.amazon.com/gp/your-account/order-details?orderID=${SECOND_ORDER}`,
        targetShortcode: "PUR-SYN43",
        vendorAccountId: amazonAccount.vendorAccountId,
        claimExpiresAt: claim,
      },
      {
        id: TASK_PRODUCT,
        kind: "product_enrichment",
        url: PRODUCT_URL,
        targetShortcode: "PRD-SYN27",
        vendorAccountId: null,
        claimExpiresAt: claim,
      },
      {
        id: TASK_SIGNIN,
        kind: "order_detail",
        url: "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000009",
        targetShortcode: "PUR-SYN44",
        vendorAccountId: amazonAccount.vendorAccountId,
        claimExpiresAt: claim,
      },
    );
    const opened: string[] = [];
    harness.context.on("page", (page) => opened.push(page.url()));
    const existing = new Set(harness.context.pages());
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 30_000 })
      .toBe(3);
    // Granted origins travel on the heartbeat, never on a claim.
    expect(harness.mock.callsTo("tasks/next")[0]!.body).toEqual({
      kinds: ["order_detail", "product_enrichment"],
    });
    const [order, product, signin] = harness.mock.reports;
    expect(order).toEqual({ id: TASK_ORDER, body: { outcome: "completed" } });
    expect(harness.mock.requests.map((sent) => sent.orderId)).toEqual([
      SECOND_ORDER,
    ]);
    // What a task read goes to its own endpoint before the report.
    expect(harness.mock.callsTo("clip")).toHaveLength(1);
    expect(harness.mock.callsTo("clip")[0]!.body).toMatchObject({
      destination: "product",
      targetProductId: "PRD-SYN27",
      title: "Synthetic Kettle",
    });
    expect(product).toEqual({
      id: TASK_PRODUCT,
      body: { outcome: "completed" },
    });
    const clipAt = harness.mock.calls.findIndex((call) =>
      call.path.endsWith("/clip"),
    );
    const reportAt = harness.mock.calls.findIndex((call) =>
      call.path.endsWith(`/tasks/${TASK_PRODUCT}/report`),
    );
    expect(clipAt).toBeLessThan(reportAt);
    expect(signin).toEqual({
      id: TASK_SIGNIN,
      body: { outcome: "needs_human", reason: "login_required" },
    });
    // At most one background tab at a time, each closed when done.
    expect(opened).toHaveLength(3);
    await expect
      .poll(
        () =>
          harness.context.pages().filter((page) => !existing.has(page)).length,
      )
      .toBe(0);
    expect((await storedActivity(harness))[0]).toMatchObject({
      key: "task:" + TASK_SIGNIN,
      outcome: "needs_human",
    });

    // A worker that stopped mid-task left its tab: the next wake closes it
    // and reports the task skipped.
    const orphan = await visit(harness, PRODUCT_URL);
    await harness.worker.evaluate(
      async ({ url, taskId }) => {
        const [tab] = (await chrome.tabs.query({})).filter(
          (candidate) => candidate.url === url,
        );
        await chrome.storage.session.set({
          runner: { tabId: tab!.id, taskId, startedAt: Date.now() },
        });
      },
      { url: PRODUCT_URL, taskId: TASK_STALE },
    );
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => orphan.isClosed()).toBe(true);
    await expect
      .poll(() => harness.mock.reports.at(-1))
      .toEqual({
        id: TASK_STALE,
        body: {
          outcome: "skipped",
          reason: "other",
          detail: "worker_restarted",
        },
      });
  } finally {
    await harness.cleanup();
  }
});

test("sign-in handoffs open in front and resume in Cubby", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.activeHandoffs = [
        {
          id: HANDOFF,
          vendorAccountId: "VACCT-SHP22",
          vendorName: "Example Shop",
          accountLabel: null,
          targetKind: "order_detail",
          reason: "login_required",
          resumeUrl: `${SHOP}/orders/SYN-1001`,
          createdAt: "2026-01-15T00:00:00.000Z",
          notifiedAt: null,
        },
      ];
    });
    await harness.serve(`${SHOP}/orders/SYN-1001`, "<title>Order</title>");
    const options = await connect(harness);
    await expect(options.locator("#handoffs")).toContainText(
      "Sign in to Example Shop to resume",
    );
    await expect(options.locator("#handoffs")).toContainText(
      "Sign in to finish reading an order.",
    );
    // The same Settings section the Mac app opens.
    await expect(options.locator("#manage")).toHaveAttribute(
      "href",
      `${harness.mock.origin}/settings#browser-companion`,
    );
    const opened = harness.context.waitForEvent("page");
    await options.getByRole("button", { name: "Open to sign in" }).click();
    await (await opened).waitForURL(`${SHOP}/orders/SYN-1001`);
    await expect
      .poll(() => harness.mock.callsTo(`handoffs/${HANDOFF}/resume`).length)
      .toBe(1);
    await expect(options.locator("#handoffs")).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("the deny list keeps bank, mail and denied pages unread, and the checkout badge stays local", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    const options = await connect(harness);
    const before = harness.mock.calls.length;

    // A checkout confirmation on an unseen store lights the badge, locally.
    const thanks = await visit(harness, THANKS_URL);
    await expect.poll(() => badgeText(harness, thanks)).toBe("+");

    // The same page on a bank, or on a domain Cubby denies, does nothing.
    const bank = await visit(harness, BANK_URL);
    const blocked = await visit(
      harness,
      "https://blocked.example/order-confirmation",
    );
    await quiet();
    expect(await badgeText(harness, bank)).toBe("");
    expect(await badgeText(harness, blocked)).toBe("");
    expect(
      harness.mock.calls
        .slice(before)
        .filter((call) => !call.path.endsWith("/config")),
    ).toEqual([]);

    for (const page of [bank, blocked]) {
      const sent = harness.mock.calls.length;
      await popupFor(options, page);
      await expect(options.locator("#result")).toHaveText(
        "Cubby doesn’t read this page.",
      );
      const clip = await options.evaluate(async (url) => {
        const [tab] = (await chrome.tabs.query({})).filter(
          (candidate) => candidate.url === url,
        );
        return chrome.runtime.sendMessage({
          type: "clip",
          tabId: tab!.id,
          destination: "auto",
        });
      }, page.url());
      expect(clip).toEqual({
        ok: false,
        message: "Cubby doesn’t read this page.",
      });
      expect(
        harness.mock.calls
          .slice(sent)
          .filter((call) => !/\/(?:config|heartbeat)$/u.test(call.path)),
      ).toEqual([]);
    }
  } finally {
    await harness.cleanup();
  }
});
