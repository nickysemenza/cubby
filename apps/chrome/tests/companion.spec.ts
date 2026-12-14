import { expect, test, type Page } from "@playwright/test";

import {
  ACCOUNT,
  connect,
  fireAlarm,
  FIRST_ORDER,
  launch,
  LIST_URL,
  ORDER_URL,
  orderPage,
  orderUrl,
  pendPdfDownload,
  PNG,
  popupFor,
  quiet,
  SECOND_ORDER,
  storedActivity,
  THIRD_ORDER,
  visit,
  type Harness,
} from "./harness.ts";
import { policy, shopAccount, type MockContext } from "./mock-cubby.ts";

/**
 * The 0.9.0 companion on any store: config sync, live Cubby memory with the
 * order's gaps, the universal clipper, cover picks, order-list sync and
 * enrichment, the background runner and the deny list. Every page is a
 * synthetic fixture and Cubby is the local mock.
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
const TASK_HELD = "00000000-0000-4000-8000-00000000000e";
const TASK_WRONG = "00000000-0000-4000-8000-00000000000f";
const HANDOFF = "00000000-0000-4000-8000-0000000000e1";

const productPage = `<!doctype html><html><head>
<title>Synthetic Kettle – Example Shop</title>
<meta property="og:type" content="product" />
<meta property="og:title" content="Synthetic Kettle" />
<meta property="og:image" content="${SHOP}/img/kettle.png" />
<meta name="csrf-token" content="csrf-SECRET-value" />
<link rel="canonical" href="${PRODUCT_URL}?utm_source=mail&session=SECRET" />
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Synthetic Kettle","sku":"SYN-KTL-1","gtin13":"0000000000017","isbn":"9780000000002","image":"${SHOP}/img/kettle.png"}</script>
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

/** A Purchase Cubby holds for the synthetic order, with its gaps. */
const purchase = (
  overrides: Partial<NonNullable<MockContext["purchase"]>> = {},
): NonNullable<MockContext["purchase"]> => ({
  shortcode: "PUR-SYN42",
  title: "Example Shop",
  date: null,
  amount: 40.1,
  stage: "itemized",
  completenessScore: 0.5,
  openGapCount: 3,
  openGaps: [],
  itemized: true,
  unlinkedItemCount: 2,
  missingCoverCount: 1,
  hasHeldEvidence: false,
  recommendedAction: "enrich",
  ...overrides,
});

test("config syncs with ETag, reports a heartbeat, and keeps the key out of page scripts", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await expect
      .poll(() => harness.mock.callsTo("heartbeat").length)
      .toBeGreaterThan(0);
    expect(harness.mock.callsTo("heartbeat")[0]!.body).toEqual({
      extensionVersion: "0.9.2",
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

test("a Shopify-style order page in Cubby shows its gaps, and Enrich order sends each line with its own photo", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase(),
      orderStatus: "needs_enrichment",
    });
    const options = await connect(harness);
    const order = await visit(harness, ORDER_URL);
    await popupFor(options, order);
    const memory = options.locator("#memory");
    await expect(memory).toContainText("PUR-SYN42");
    await expect(memory).toContainText(
      "Example Shop · $40.10 · 50% complete · Itemized",
    );
    await expect(memory.locator(".memory-gaps")).toHaveText(
      "2 items need Product links · 1 missing photo",
    );
    await expect(options.locator("#clipper")).toBeHidden();
    // The popup names the order by its printed number; the opaque path is
    // only a locator.
    expect(harness.mock.callsTo("context").at(-1)!.body).toEqual({
      url: ORDER_URL,
      orderId: FIRST_ORDER,
      orderLocatorUrl: ORDER_URL,
      title: `Order #${FIRST_ORDER} - Shop Example - Account`,
    });

    await memory.getByRole("button", { name: "Enrich order" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(1);
    const [clip] = harness.mock.clips;
    expect(clip).toMatchObject({
      destination: "order",
      intent: "enrich",
      targetPurchaseId: "PUR-SYN42",
      orderId: FIRST_ORDER,
      orderLocatorUrl: ORDER_URL,
    });
    // A manual popup click sends `trigger: "manual"` explicitly.
    expect(clip!.trigger).toBe("manual");
    const lines = clip!.lineEvidence ?? [];
    expect(lines.map((line) => line.title)).toEqual([
      "Synthetic Mug",
      "Synthetic Tea Tin",
    ]);
    // One upload request staged both line photos, each on its own line.
    expect(harness.mock.callsTo("media-upload")).toHaveLength(1);
    expect(
      (harness.mock.callsTo("media-upload")[0]!.body as { files: unknown[] })
        .files,
    ).toHaveLength(2);
    const keys = lines.map((line) => line.stagedMediaKey);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys)
      expect(harness.mock.uploads.get(key!)).toMatchObject({
        contentType: expect.stringMatching(/^image\/(?:webp|jpeg|png)$/u),
      });

    await expect(options.locator("#memory-result")).toHaveText(
      "2 products enriched · 2 photos added",
    );
    await expect
      .poll(async () => (await storedActivity(harness))[0])
      .toMatchObject({
        key: `order:account.shop.example:${FIRST_ORDER}`,
        entityShortcode: "PUR-SYN42",
        enrichment: "2 products enriched · 2 photos added",
      });
    await expect(options.locator(".order-enrichment").first()).toHaveText(
      "2 products enriched · 2 photos added",
    );
  } finally {
    await harness.cleanup();
  }
});

test("the order card offers what Cubby recommends, and Save order when Cubby has no Purchase", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const memory = options.locator("#memory");
    const order = await visit(harness, ORDER_URL);
    const href = `${harness.mock.origin}/PUR-SYN42`;

    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        itemized: false,
        recommendedAction: "itemize",
        unlinkedItemCount: 0,
        missingCoverCount: 0,
      }),
      orderStatus: "unitemized",
    });
    await popupFor(options, order);
    await expect(memory.locator(".memory-gaps")).toHaveCount(0);
    await memory.getByRole("button", { name: "Itemize order" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(1);
    expect(harness.mock.clips[0]).toMatchObject({
      intent: "itemize",
      targetPurchaseId: "PUR-SYN42",
    });

    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        recommendedAction: "review",
        hasHeldEvidence: true,
      }),
      orderStatus: "held",
    });
    await popupFor(options, order);
    await expect(
      memory.getByRole("link", { name: "Review in Cubby ↗" }),
    ).toHaveAttribute("href", href);
    await expect(memory.getByRole("button")).toHaveCount(0);

    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        recommendedAction: "view",
        unlinkedItemCount: 0,
        missingCoverCount: 0,
        completenessScore: 1,
        stage: "settled",
      }),
      orderStatus: "complete",
    });
    await popupFor(options, order);
    await expect(
      memory.getByRole("link", { name: "View in Cubby ↗" }),
    ).toHaveAttribute("href", href);
    await expect(memory.getByRole("link", { name: "App" })).toHaveAttribute(
      "href",
      "cubby://entity/PUR-SYN42",
    );
    await memory.getByRole("button", { name: "Refresh" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(2);
    expect(harness.mock.clips[1]).toMatchObject({
      intent: "save",
      targetPurchaseId: "PUR-SYN42",
    });

    // No Purchase yet: the clipper saves the order.
    harness.mock.contexts.delete(ORDER_URL);
    await popupFor(options, order);
    await expect(memory).toBeHidden();
    await expect(options.locator("#clip-kind")).toHaveText("Order");
    await options.getByRole("button", { name: "Save order" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(3);
    expect(harness.mock.clips[2]).toMatchObject({
      destination: "order",
      intent: "save",
      orderId: FIRST_ORDER,
    });
    expect(harness.mock.clips[2]!.targetPurchaseId).toBeUndefined();
  } finally {
    await harness.cleanup();
  }
});

test("the popup shows live Cubby memory for a known product with its identifiers", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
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
    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    const memory = options.locator("#memory");
    await expect(memory).toContainText("PRD-SYN27");
    await expect(memory).toContainText(
      "Synthetic Kettle · Bought 2× · last $17.99",
    );
    await expect(
      memory.getByRole("button", { name: "Update cover" }),
    ).toBeVisible();
    await expect(options.locator("#clipper")).toBeHidden();
    expect(harness.mock.callsTo("context").at(-1)!.body).toMatchObject({
      url: PRODUCT_URL,
      canonicalUrl: PRODUCT_URL,
      identifiers: expect.arrayContaining([
        { kind: "sku", value: "SYN-KTL-1" },
        { kind: "ean", value: "0000000000017" },
        { kind: "isbn", value: "9780000000002" },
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

test("an unseen product asks for its destination and remembers the store Cubby suggests", async () => {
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
    // Cubby's suggested scope, not a guess from the host name.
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
      // The exact scope the label showed.
      approveDomainScope: "shop.example",
      canonicalUrl: PRODUCT_URL,
      candidateImageUrls: [`${SHOP}/img/kettle.png`],
      openGraph: expect.objectContaining({ "og:type": "product" }),
      links: [{ href: `${SHOP}/products/synthetic-lid`, text: "Matching lid" }],
    });
    expect(String(body["compactText"])).toMatch(/^Member note: Matte black\n/u);
    expect(String(body["compactText"])).toContain("[email]");
    expect(JSON.stringify(body)).not.toContain("SECRET");
    const staged = (body["stagedMediaKeys"] ?? []) as string[];
    for (const key of staged)
      expect(harness.mock.uploads.get(key)?.bytes).toBeGreaterThan(0);

    // Once the store is approved, the popup stops offering to remember it.
    harness.mock.setConfig((config) => {
      config.approvedDomains = ["shop.example"];
      config.settings.approvedDomains = ["shop.example"];
    });
    harness.mock.contexts.delete(PRODUCT_URL);
    await popupFor(options, product);
    await expect(options.locator("#clip-kind")).toHaveText("Product");
    await expect(options.locator("#remember-row")).toBeHidden();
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
    await pendPdfDownload(harness, PDF_URL);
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

test("an order list syncs the orders Cubby lacks, enriches the ones it has, and keeps no order list", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    // Cubby has the first order but without Product links; the second is
    // missing and the third has only a total.
    harness.mock.orders.set(FIRST_ORDER, {
      status: "needs_enrichment",
      purchaseShortcode: "PUR-SYN42",
      unlinkedItemCount: 2,
      missingCoverCount: 1,
    });
    harness.mock.orders.set(THIRD_ORDER, {
      status: "unitemized",
      purchaseShortcode: "PUR-SYN43",
    });
    const list = await visit(harness, LIST_URL);
    await quiet();
    // Nothing is read on load while quiet backfill is off.
    expect(harness.mock.callsTo("missing-orders")).toHaveLength(0);
    await popupFor(options, list);
    await expect(options.locator("#backfill-status")).toHaveText(
      "1 of 3 orders on this page isn’t in Cubby yet. 1 order needs item details. 1 order needs Product links or photos.",
    );
    // Only the printed numbers: never detail paths, the card that names two
    // orders, or the card with no detail link.
    expect(harness.mock.callsTo("missing-orders")[0]!.body).toEqual({
      url: LIST_URL,
      hostname: "account.shop.example",
      orderIds: [FIRST_ORDER, SECOND_ORDER, THIRD_ORDER],
    });
    const opened: string[] = [];
    harness.context.on("page", (page) => opened.push(page.url()));
    await options
      .getByRole("button", { name: "Sync 2 missing orders" })
      .click();
    await expect
      .poll(() => harness.mock.clips.length, { timeout: 30_000 })
      .toBe(2);
    expect(
      harness.mock.clips.map((clip) => [
        clip.orderId,
        clip.intent,
        clip.trigger,
      ]),
    ).toEqual([
      // The member clicked Sync: a manual clip, never a quiet backfill.
      [SECOND_ORDER, "save", "manual"],
      [THIRD_ORDER, "itemize", "manual"],
    ]);
    await expect(options.locator("#backfill-status")).toHaveText(
      "Synced 2 of 2 orders.",
    );
    // One quiet tab for the whole sync, closed after.
    expect(opened).toHaveLength(1);
    await expect
      .poll(
        () =>
          harness.context
            .pages()
            .filter((page) => page.url().startsWith(`${ACCOUNT}/orders/8`))
            .length,
      )
      .toBe(0);

    await options
      .getByRole("button", { name: "Enrich 1 existing order" })
      .click();
    await expect
      .poll(() => harness.mock.clips.length, { timeout: 30_000 })
      .toBe(3);
    expect(harness.mock.clips[2]).toMatchObject({
      orderId: FIRST_ORDER,
      intent: "enrich",
      trigger: "manual",
      orderLocatorUrl: ORDER_URL,
    });
    await expect(options.locator("#backfill-status")).toHaveText(
      "Enriched 1 of 1 orders.",
    );

    const stored = await harness.worker.evaluate(async () =>
      JSON.stringify([
        await chrome.storage.local.get(null as unknown as string[]),
        await chrome.storage.session.get(null as unknown as string[]),
      ]),
    );
    // Activity names orders; the list's detail paths are never kept.
    expect(stored).not.toContain("9000001234567");
    expect(stored).not.toContain("/orders/8");
  } finally {
    await harness.cleanup();
  }
});

test("quiet backfill syncs an approved store's order list on load when Cubby enables it", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    harness.mock.setConfig((config) => {
      config.approvedDomains = ["shop.example"];
      config.settings.approvedDomains = ["shop.example"];
      config.vendorAccounts[0]!.quietBackfill = policy(true);
      // Passive capture off, so only the backfill sends orders.
      config.vendorAccounts[0]!.passiveCapture = policy(false);
    });
    await connect(harness);
    await visit(harness, LIST_URL);
    await expect
      .poll(() => harness.mock.clips.length, { timeout: 45_000 })
      .toBe(3);
    expect(
      harness.mock.clips.map((clip) => [clip.orderId, clip.trigger]),
    ).toEqual([
      [FIRST_ORDER, "backfill"],
      [SECOND_ORDER, "backfill"],
      [THIRD_ORDER, "backfill"],
    ]);
  } finally {
    await harness.cleanup();
  }
});

test("the background runner reads tasks on any store, checks the host and order, and recovers after a worker restart", async () => {
  test.setTimeout(120_000);
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    const signIn = `${ACCOUNT}/account/login?return_to=synthetic`;
    const gated = `${ACCOUNT}/orders/8172986007799`;
    await harness.context.route(gated, (route) =>
      route.fulfill({ status: 302, headers: { location: signIn } }),
    );
    await harness.context.route(signIn, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<title>Sign in</title><form><input type='password'></form>",
      }),
    );
    harness.mock.setConfig((config) => {
      // Background work runs only on a store approved for capture.
      config.approvedDomains = ["shop.example"];
      config.settings.backgroundOrderFetch = true;
      config.settings.backgroundProductEnrichment = true;
    });
    await connect(harness);
    const claim = new Date(Date.now() + 120_000).toISOString();
    const orderTask = (
      id: string,
      url: string,
      expectedOrderId: string,
      targetShortcode: string,
    ) => ({
      id,
      kind: "order_detail" as const,
      url,
      expectedHost: "account.shop.example",
      expectedOrderId,
      targetShortcode,
      vendorAccountId: shopAccount.vendorAccountId,
      claimExpiresAt: claim,
    });
    harness.mock.tasks.push(
      orderTask(TASK_ORDER, orderUrl(SECOND_ORDER), SECOND_ORDER, "PUR-SYN43"),
      {
        id: TASK_PRODUCT,
        kind: "product_enrichment",
        url: PRODUCT_URL,
        expectedHost: "shop.example",
        expectedOrderId: null,
        targetShortcode: "PRD-SYN27",
        vendorAccountId: null,
        claimExpiresAt: claim,
      },
      orderTask(TASK_SIGNIN, gated, "103599", "PUR-SYN44"),
      // Cubby files this receipt for review: parked, never completed.
      orderTask(TASK_HELD, orderUrl(THIRD_ORDER), THIRD_ORDER, "PUR-SYN45"),
      // The page shows another order than the one Cubby expects.
      orderTask(TASK_WRONG, orderUrl(FIRST_ORDER), "103598", "PUR-SYN46"),
    );
    // The fourth clip (the held task's) is filed for review.
    harness.mock.clipAnswers.push({}, {}, { stage: "needs_review" });
    const opened: string[] = [];
    harness.context.on("page", (page) => opened.push(page.url()));
    const existing = new Set(harness.context.pages());
    // Three tasks a wake at most.
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 60_000 })
      .toBe(3);
    await fireAlarm(harness, "cubby-tasks");
    await expect
      .poll(() => harness.mock.reports.length, { timeout: 60_000 })
      .toBe(5);
    // Granted origins travel on the heartbeat, never on a claim.
    expect(harness.mock.callsTo("tasks/next")[0]!.body).toEqual({
      kinds: ["order_detail", "product_enrichment"],
    });
    expect(harness.mock.reports).toEqual([
      { id: TASK_ORDER, body: { outcome: "completed" } },
      { id: TASK_PRODUCT, body: { outcome: "completed" } },
      {
        id: TASK_SIGNIN,
        body: { outcome: "needs_human", reason: "login_required" },
      },
      { id: TASK_HELD, body: { outcome: "failed", reason: "held_for_review" } },
      {
        id: TASK_WRONG,
        body: {
          outcome: "failed",
          reason: "identity_mismatch",
          detail: "page",
        },
      },
    ]);
    // A held receipt parks its task: Cubby answers cooldown, not eligible,
    // and the runner moves on to the next task without retrying it.
    expect(harness.mock.reportAnswers[3]).toEqual({
      accepted: true,
      stillEligible: false,
      status: "cooldown",
      heldForReview: true,
    });
    // Every task reads through the one clip path, tagged with its task.
    expect(
      harness.mock.clips.map((clip) => [
        clip.destination,
        clip.trigger,
        clip.taskId,
        clip.targetPurchaseId ?? clip.targetProductId,
      ]),
    ).toEqual([
      ["order", "background", TASK_ORDER, "PUR-SYN43"],
      ["product", "background", TASK_PRODUCT, "PRD-SYN27"],
      ["order", "background", TASK_HELD, "PUR-SYN45"],
    ]);
    expect(harness.mock.clips[0]).toMatchObject({
      orderId: SECOND_ORDER,
      orderLocatorUrl: orderUrl(SECOND_ORDER),
    });
    // What a task read goes to Cubby before the report.
    const clipAt = harness.mock.calls.findIndex((call) =>
      call.path.endsWith("/clip"),
    );
    const reportAt = harness.mock.calls.findIndex((call) =>
      call.path.endsWith(`/tasks/${TASK_ORDER}/report`),
    );
    expect(clipAt).toBeLessThan(reportAt);
    // At most one background tab at a time, each closed when done.
    expect(opened).toHaveLength(5);
    await expect
      .poll(
        () =>
          harness.context.pages().filter((page) => !existing.has(page)).length,
      )
      .toBe(0);
    expect(
      (await storedActivity(harness)).find(
        (record) => record.key === "task:" + TASK_SIGNIN,
      ),
    ).toMatchObject({ outcome: "needs_human" });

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
    // A wake that finds the runner still busy skips, so wake until one runs.
    await expect
      .poll(async () => {
        if (!orphan.isClosed()) await fireAlarm(harness, "cubby-tasks");
        return orphan.isClosed();
      })
      .toBe(true);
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

test("a task whose page lands on another host fails as an identity mismatch, unread", async () => {
  const harness = await launch("consented");
  try {
    const elsewhere = "https://other.example/orders/1";
    await harness.context.route(`${ACCOUNT}/orders/8172986007788`, (route) =>
      route.fulfill({ status: 302, headers: { location: elsewhere } }),
    );
    await harness.serve(elsewhere, await orderPage(FIRST_ORDER));
    harness.mock.setConfig((config) => {
      // Background work runs only on a store approved for capture.
      config.approvedDomains = ["shop.example"];
      config.settings.backgroundOrderFetch = true;
    });
    await connect(harness);
    harness.mock.tasks.push({
      id: TASK_WRONG,
      kind: "order_detail",
      url: `${ACCOUNT}/orders/8172986007788`,
      expectedHost: "account.shop.example",
      expectedOrderId: FIRST_ORDER,
      targetShortcode: "PUR-SYN46",
      vendorAccountId: shopAccount.vendorAccountId,
      claimExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    await fireAlarm(harness, "cubby-tasks");
    await expect.poll(() => harness.mock.reports.length).toBe(1);
    expect(harness.mock.reports[0]).toEqual({
      id: TASK_WRONG,
      body: {
        outcome: "failed",
        reason: "identity_mismatch",
        detail: "redirected",
      },
    });
    expect(harness.mock.clips).toHaveLength(0);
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
          resumeUrl: ORDER_URL,
          createdAt: "2026-01-15T00:00:00.000Z",
          notifiedAt: null,
        },
      ];
    });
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
    await (await opened).waitForURL(ORDER_URL);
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
      expect(clip).toMatchObject({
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
