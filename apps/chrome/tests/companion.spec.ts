import { expect, test, type Page } from "@playwright/test";

import {
  connect,
  FIRST_ORDER,
  launch,
  LIST_URL,
  ORDER_URL,
  PNG,
  popupFor,
  quiet,
  storedActivity,
  visit,
  type Harness,
} from "./harness.ts";
import { shopAccount, type Call, type MockContext } from "./mock-cubby.ts";

/**
 * The 0.15.0 companion on any store: config sync, live Cubby memory (exact +
 * Jev fuzzy match with explicit Link vs Save as new), direct Pi investigation
 * launch + live Run strip, the universal clipper, and the deny list.
 */
const SHOP = "https://shop.example";
const PRODUCT_URL = `${SHOP}/products/synthetic-kettle`;
const RECIPE_URL = "https://recipes.example/recipe/synthetic-soup";
const AUTH_URL = "https://login.shop.example/account/order-confirmation";
const THANKS_URL = `${SHOP}/checkout/thank-you`;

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
  await harness.serve(AUTH_URL, thanksPage);
  await harness.serve("https://blocked.example/order-confirmation", thanksPage);
}

const badgeText = (harness: Harness, page: Page) =>
  harness.worker.evaluate(async (url) => {
    const [tab] = (await chrome.tabs.query({})).filter(
      (candidate) => candidate.url === url,
    );
    return chrome.action.getBadgeText({ tabId: tab!.id! });
  }, page.url());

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
      extensionVersion: "2.72.0",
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
    expect(fromPage).not.toContain("installationId");
    expect(fromPage).not.toContain(harness.mock.sessionCookieValue);
  } finally {
    await harness.cleanup();
  }
});

test("order page in Cubby shows gaps and launches Pi investigation with a live Run strip", async () => {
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
    await expect(memory).toContainText("Example Shop");
    await expect(memory).toContainText("$40.10");
    await expect(memory).toContainText("Quality checks");
    await expect(memory).toContainText("50% complete");
    await expect(memory).toContainText("Itemized");
    await expect(memory.locator(".memory-gaps")).toHaveText([
      "3 purchase quality gaps",
      "2 items need Product links · 1 missing photo",
    ]);
    await expect(
      memory.getByRole("link", { name: "Open in Cubby ↗" }),
    ).toHaveAttribute("href", `${harness.mock.origin}/PUR-SYN42`);
    await expect(memory.getByRole("link", { name: "App" })).toHaveAttribute(
      "href",
      "cubby://entity/PUR-SYN42",
    );
    await expect(options.locator("#clipper")).toBeHidden();
    expect(harness.mock.callsTo("context").at(-1)!.body).toMatchObject({
      url: ORDER_URL,
      orderId: FIRST_ORDER,
      orderLocatorUrl: ORDER_URL,
      title: `Order #${FIRST_ORDER} - Shop Example - Account`,
    });

    await memory.getByRole("button", { name: "Repair with Pi" }).click();
    await expect.poll(() => harness.mock.investigations.length).toBe(1);
    expect(harness.mock.investigations[0]).toMatchObject({
      targetKind: "purchase",
      shortcode: "PUR-SYN42",
      url: ORDER_URL,
      mode: "repair",
    });
    const runStrip = options.locator("#active-run");
    await expect(runStrip).toBeVisible();
    await expect(runStrip).toContainText("Reading store page");
    await expect(
      runStrip.getByRole("button", { name: "Open Side Panel" }),
    ).toBeHidden();
    await expect(runStrip.getByRole("link", { name: "Cubby ↗" })).toBeVisible();

    await runStrip.getByRole("button", { name: "Dismiss" }).click();
    await expect(options.locator("#active-run-section")).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("the order card offers Itemize, Review, and Investigate; Save order when Cubby has no Purchase", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const memory = options.locator("#memory");
    const order = await visit(harness, ORDER_URL);
    const href = `${harness.mock.origin}/PUR-SYN42`;

    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        stage: "captured",
        itemized: false,
        recommendedAction: "itemize",
        openGapCount: 2,
        openGaps: ["purchase_itemization", "settlement_reference"],
        unlinkedItemCount: 0,
        missingCoverCount: 0,
      }),
      orderStatus: "unitemized",
    });
    await popupFor(options, order);
    await expect(memory.locator(".memory-gaps")).toHaveText([
      "2 purchase quality gaps: Missing item details, No settlement evidence",
    ]);
    await expect(memory.locator(".memory-line-gaps")).toHaveCount(0);
    await expect(
      memory.getByRole("link", { name: "Open in Cubby ↗" }),
    ).toHaveAttribute("href", href);
    await expect(memory.getByRole("link", { name: "App" })).toHaveAttribute(
      "href",
      "cubby://entity/PUR-SYN42",
    );
    await memory.getByRole("button", { name: "Itemize order" }).click();
    await expect
      .poll(
        () =>
          harness.mock.clips.filter((clip) => clip.intent === "itemize").length,
      )
      .toBe(1);
    const itemized = harness.mock.clips.find(
      (clip) => clip.intent === "itemize",
    );
    expect(itemized).toMatchObject({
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
    await expect(memory).toContainText("Receipt held for review");
    await expect(
      memory.getByRole("link", { name: "Review receipt in Cubby ↗" }),
    ).toHaveAttribute("href", `${harness.mock.origin}/work?tab=engineering`);
    await expect(
      memory.getByRole("link", { name: "Open in Cubby ↗" }),
    ).toHaveAttribute("href", href);

    // No Purchase yet: the clipper saves the order.
    harness.mock.contexts.delete(ORDER_URL);
    await popupFor(options, order);
    await expect(memory).toBeHidden();
    await expect(options.locator("#clip-kind")).toHaveText("Order");
    await options.getByRole("button", { name: "Save order" }).click();
    await expect
      .poll(
        () =>
          harness.mock.clips.filter(
            (clip) => clip.trigger === "manual" && clip.intent === "save",
          ).length,
      )
      .toBe(1);
    const manualSave = harness.mock.clips.find(
      (clip) => clip.trigger === "manual" && clip.intent === "save",
    );
    expect(manualSave).toMatchObject({
      destination: "order",
      intent: "save",
      orderId: FIRST_ORDER,
    });
    expect(manualSave!.targetPurchaseId).toBeUndefined();
  } finally {
    await harness.cleanup();
  }
});

test("purchase memory shows quality gaps separately from line/photo gaps and never shows 100% when gaps exist", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const memory = options.locator("#memory");
    const order = await visit(harness, ORDER_URL);
    const href = `${harness.mock.origin}/PUR-SYN42`;

    // View-recommended purchase with open quality gaps: shows the reported score,
    // names known checks with overflow count, and preserves view + App links.
    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        stage: "itemized",
        completenessScore: 0.75,
        openGapCount: 4,
        openGaps: [
          "purchase_date",
          "order_id",
          "settlement_reference",
          "stated_total",
        ],
        itemized: true,
        unlinkedItemCount: 0,
        missingCoverCount: 0,
        recommendedAction: "view",
      }),
      orderStatus: "complete",
    });
    await popupFor(options, order);
    await expect(memory).toContainText("Quality checks");
    await expect(memory).toContainText("75% complete");
    await expect(memory).not.toContainText("100% complete");
    await expect(memory.locator(".meter-fill-warn")).toHaveCount(1);
    await expect(memory.locator(".meter-fill-pos")).toHaveCount(0);
    await expect(memory.locator(".memory-gaps")).toHaveText([
      "4 purchase quality gaps: Missing date, Missing order ID, No settlement evidence, +1 more",
    ]);
    await expect(memory.locator(".memory-line-gaps")).toHaveCount(0);
    await expect(
      memory.getByRole("link", { name: "Open in Cubby ↗" }),
    ).toHaveAttribute("href", href);
    await expect(memory.getByRole("link", { name: "App" })).toHaveAttribute(
      "href",
      "cubby://entity/PUR-SYN42",
    );
    await expect(
      memory.getByRole("button", { name: "Check with Pi" }),
    ).toBeVisible();

    // Unknown check falls back to readable text, line/photo gaps stay separate,
    // and near-100% scores do not round up to 100% while gaps exist.
    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        stage: "itemized",
        completenessScore: 0.996,
        openGapCount: 1,
        openGaps: ["future_receipt_check"],
        itemized: true,
        unlinkedItemCount: 1,
        missingCoverCount: 0,
        recommendedAction: "enrich",
      }),
      orderStatus: "needs_enrichment",
    });
    await popupFor(options, order);
    await expect(memory.locator(".meter")).toHaveCount(0);
    await expect(memory).not.toContainText("100% complete");
    await expect(memory.locator(".memory-gaps")).toHaveText([
      "1 purchase quality gap: Future receipt check",
      "1 item needs a Product link",
    ]);

    // Line/photo gap alone also prevents showing 100% complete.
    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        stage: "itemized",
        completenessScore: 1,
        openGapCount: 0,
        openGaps: [],
        itemized: true,
        unlinkedItemCount: 1,
        missingCoverCount: 0,
        recommendedAction: "enrich",
      }),
      orderStatus: "needs_enrichment",
    });
    await popupFor(options, order);
    await expect(memory.locator(".meter")).toHaveCount(0);
    await expect(memory).not.toContainText("100% complete");
    await expect(memory.locator(".memory-quality-gaps")).toHaveCount(0);
    await expect(memory.locator(".memory-line-gaps")).toHaveText(
      "1 item needs a Product link",
    );

    // Zero gaps shows 100% complete under Quality checks without implying paid.
    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        stage: "itemized",
        completenessScore: 1,
        openGapCount: 0,
        openGaps: [],
        itemized: true,
        unlinkedItemCount: 0,
        missingCoverCount: 0,
        recommendedAction: "view",
      }),
      orderStatus: "complete",
    });
    await popupFor(options, order);
    await expect(memory).toContainText("Quality checks");
    await expect(memory).toContainText("100% complete");
    await expect(memory).toContainText("Itemized");
    await expect(memory).not.toContainText("Settled");
    await expect(memory.locator(".memory-gaps")).toHaveCount(0);
    await expect(memory.locator(".meter-fill-pos")).toHaveCount(1);
    await expect(
      memory.getByRole("link", { name: "Open in Cubby ↗" }),
    ).toHaveAttribute("href", href);
    await expect(memory.getByRole("link", { name: "App" })).toHaveAttribute(
      "href",
      "cubby://entity/PUR-SYN42",
    );
  } finally {
    await harness.cleanup();
  }
});

test("the popup shows live Cubby memory for a known product and fuzzy match requires explicit choice", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    harness.mock.contexts.set(PRODUCT_URL, {
      product: {
        shortcode: "PRD-SYN27",
        name: "Synthetic Kettle",
        productKind: "durable",
        packageForm: null,
        purchaseCount: 2,
        lastPurchasedAt: "2026-01-15",
        lastPrice: 17.99,
        lastPriceCurrency: "USD",
        lastUnitPrice: 17.99,
        lastUnitQuantity: 1,
        lastPurchaseShortcode: null,
        stockCount: 2,
        stockUnit: "each",
        stockUpdatedAt: "2026-12-01",
        stockStale: false,
        primaryLocation: "Pantry",
        otherLocationCount: 0,
        stockLocations: [{ locationName: "Pantry", count: 2, unit: "each" }],
        maintenanceHistory: [],
        projectTools: [],
        hasCover: true,
      },
    });
    const options = await connect(harness);
    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    const memory = options.locator("#memory");
    await expect(memory).toContainText("PRD-SYN27");
    await expect(memory).toContainText("Synthetic Kettle");
    await expect(memory).toContainText("Bought 2×");
    await expect(memory).toContainText("$17.99");
    await expect(memory).toContainText("Pantry (2)");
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

    // Fuzzy Jev match: shows "Looks like [Name]" + explicit Link vs Save as new.
    harness.mock.contexts.set(PRODUCT_URL, {
      product: null,
      fuzzyProduct: {
        shortcode: "PRD-SYN88",
        name: "Synthetic Matte Kettle",
        productKind: "durable",
        packageForm: null,
        purchaseCount: 1,
        lastPurchasedAt: "2026-01-10",
        lastPrice: 18.5,
        lastPriceCurrency: "USD",
        lastUnitPrice: 18.5,
        lastUnitQuantity: 1,
        lastPurchaseShortcode: null,
        stockCount: 1,
        stockUnit: "each",
        stockUpdatedAt: "2026-12-01",
        stockStale: false,
        primaryLocation: "Kitchen",
        otherLocationCount: 0,
        stockLocations: [{ locationName: "Kitchen", count: 1, unit: "each" }],
        maintenanceHistory: [],
        projectTools: [],
        hasCover: false,
        confidence: 0.91,
      },
      similarProducts: [
        {
          shortcode: "PRD-SYN89",
          name: "Synthetic Pour-Over Kettle",
          purchaseCount: 0,
          lastPrice: null,
          hasCover: true,
        },
      ],
    });
    await popupFor(options, product);
    await expect(memory).toContainText("Possible match");
    await expect(memory).toContainText("Looks like Synthetic Matte Kettle");
    await expect(options.locator("#similar")).toContainText(
      "Synthetic Pour-Over Kettle",
    );

    // Clicking "Save as new" does NOT auto-bind targetProductId.
    await memory.getByRole("button", { name: "Save as new" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(1);
    expect(harness.mock.clips[0]!.targetProductId).toBeUndefined();

    // Clicking "Link & enrich existing" binds targetProductId explicitly.
    await popupFor(options, product);
    await memory
      .getByRole("button", { name: "Link & enrich existing" })
      .click();
    await expect.poll(() => harness.mock.clips.length).toBe(2);
    expect(harness.mock.clips[1]!.targetProductId).toBe("PRD-SYN88");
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

test("an unseen product attaches to a Project with a note and an order list launches store investigation", async () => {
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
      canonicalUrl: PRODUCT_URL,
    });
    expect(body["candidateImageUrls"]).toBeUndefined();
    expect(body["openGraph"]).toBeUndefined();
    expect(body["links"]).toBeUndefined();
    expect(String(body["compactText"])).toMatch(/^Member note: Matte black\n/u);
    expect(JSON.stringify(body)).not.toContain("SECRET");
    const staged = (body["stagedMediaKeys"] ?? []) as string[];
    for (const key of staged)
      expect(harness.mock.uploads.get(key)?.bytes).toBeGreaterThan(0);

    // Visiting a store order list offers direct Pi vendor_account investigation.
    const listPage = await visit(harness, LIST_URL);
    await popupFor(options, listPage);
    await options.locator("#settings > summary").click();
    await options
      .getByRole("button", { name: "Enable checks for this account" })
      .click();
    await expect(options.locator("#order-history-message")).toContainText(
      "You can still use Ask Pi",
    );
    expect(harness.mock.investigations).toHaveLength(0);
    await options
      .getByRole("button", {
        name: "Review order history",
      })
      .click();
    await expect.poll(() => harness.mock.investigations.length).toBe(1);
    expect(harness.mock.investigations[0]).toMatchObject({
      targetKind: "vendor_account",
      shortcode: shopAccount.vendorAccountId,
      url: LIST_URL,
    });
  } finally {
    await harness.cleanup();
  }
});

test("an unseen product saves to a chosen member wishlist with a note", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    harness.mock.contexts.set(PRODUCT_URL, {
      recentProjects: [],
      wishlistParties: [
        { shortcode: "LPY-SYN2", name: "Alex" },
        { shortcode: "LPY-SYN3", name: "Jamie" },
        { shortcode: "LPY-SYN4", name: "Household" },
      ],
      currentPartyId: "LPY-SYN2",
    });
    const options = await connect(harness);
    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    await expect(options.locator("#clip-kind")).toHaveText("Product");
    await options.getByLabel("Save to Wishlist").check();
    const save = options.getByRole("button", { name: "Save to wishlist" });
    await expect(save).toBeEnabled();
    await options.getByLabel("Jamie").check();
    await options.getByLabel("Variant or note").fill("Sage green, medium");
    await options
      .getByLabel("Tags (comma-separated)")
      .fill("outerwear, gift idea");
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
      wishlistPartyId: "LPY-SYN3",
      wishlistNote: "Sage green, medium",
      wishlistTags: ["outerwear", "gift idea"],
      canonicalUrl: PRODUCT_URL,
    });
  } finally {
    await harness.cleanup();
  }
});

// Config refresh also wakes the command pump. No page or profile data
// may ride along on its capability announcement.
function pageIndependent(call: Call) {
  if (call.path !== "/api/capture/commands/next") return false;
  expect(call).toEqual({
    path: "/api/capture/commands/next",
    method: "POST",
    body: {
      evidence: { version: 1, action: "claim" },
      parcelLinks: true,
      parcelPaths: true,
      parcelReview: true,
      profilePause: true,
      receiptCharges: true,
    },
  });
  return true;
}

test("the deny list keeps auth and denied pages unread, and the checkout badge stays local", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    const options = await connect(harness);
    const before = harness.mock.calls.length;

    // A checkout confirmation page lights the badge locally with zero network.
    const thanks = await visit(harness, THANKS_URL);
    await expect.poll(() => badgeText(harness, thanks)).toBe("+");

    // The same page on a sign-in host, or on a domain Cubby denies, does nothing.
    const auth = await visit(harness, AUTH_URL);
    const blocked = await visit(
      harness,
      "https://blocked.example/order-confirmation",
    );
    await quiet();
    expect(await badgeText(harness, auth)).toBe("");
    expect(await badgeText(harness, blocked)).toBe("");
    expect(
      harness.mock.calls
        .slice(before)
        .filter(
          (call) => !pageIndependent(call) && !call.path.endsWith("/config"),
        ),
    ).toEqual([]);

    for (const page of [auth, blocked]) {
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
          .filter(
            (call) =>
              !pageIndependent(call) &&
              !/\/(?:config|heartbeat)$/u.test(call.path),
          ),
      ).toEqual([]);
    }
  } finally {
    await harness.cleanup();
  }
});
