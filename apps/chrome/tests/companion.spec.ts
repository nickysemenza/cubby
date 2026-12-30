import { expect, test } from "@playwright/test";

import {
  badgeText,
  connect,
  FIRST_ORDER,
  launch,
  LIST_URL,
  openSettings,
  ORDER_URL,
  PNG,
  popupFor,
  quiet,
  storedActivity,
  type Harness,
  visit,
} from "./harness.ts";
import { shopAccount, type Call, type MockContext } from "./mock-cubby.ts";

/**
 * The companion on any store: config sync, one answer about the open page,
 * filling in an order, saving a page, and the deny list.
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
}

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

test("an order missing details says so once and one click fills it in", async () => {
  const harness = await launch("consented");
  try {
    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase(),
      orderStatus: "needs_enrichment",
    });
    const options = await connect(harness);
    const order = await visit(harness, ORDER_URL);
    await popupFor(options, order);
    const answer = options.locator("#answer");
    await expect(answer.getByRole("heading")).toHaveText(
      "This order is missing details",
    );
    await expect(options.locator("#answer-detail")).toHaveText("Example Shop");
    await expect(options.locator("#answer-facts li")).toHaveText([
      "$40.10",
      "2 items to match",
    ]);
    await expect(
      answer.getByRole("link", { name: "Open in Cubby" }),
    ).toHaveAttribute("href", `${harness.mock.origin}/PUR-SYN42`);
    await expect(answer.getByRole("button")).toHaveCount(1);
    await expect(options.locator("#more")).toBeHidden();
    expect(harness.mock.callsTo("context").at(-1)!.body).toMatchObject({
      url: ORDER_URL,
      orderId: FIRST_ORDER,
      orderLocatorUrl: ORDER_URL,
      title: `Order #${FIRST_ORDER} - Shop Example - Account`,
    });

    await answer.getByRole("button", { name: "Fill in this order" }).click();
    await expect.poll(() => harness.mock.investigations.length).toBe(1);
    expect(harness.mock.investigations[0]).toMatchObject({
      targetKind: "purchase",
      shortcode: "PUR-SYN42",
      url: ORDER_URL,
      mode: "repair",
      reconciliation: { mode: "fill_gaps" },
    });
    await expect(answer.getByRole("heading")).toHaveText(
      "Cubby is working on this",
    );
    await expect(
      answer.getByRole("button", { name: "Fill in this order" }),
    ).toHaveCount(0);
  } finally {
    await harness.cleanup();
  }
});

test("the answer follows what Cubby knows: complete, held for review, or not saved", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const answer = options.locator("#answer");
    const order = await visit(harness, ORDER_URL);
    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        stage: "settled",
        openGapCount: 0,
        unlinkedItemCount: 0,
        missingCoverCount: 0,
        recommendedAction: "view",
      }),
      orderStatus: "complete",
    });
    await popupFor(options, order);
    await expect(answer.getByRole("heading")).toHaveText(
      "This order is complete",
    );
    await expect(answer).toContainText("Payment matches");
    // Cubby handled it, so there is nothing to press.
    await expect(answer.getByRole("button")).toHaveCount(0);
    await expect(answer.getByRole("link")).toHaveCount(1);

    harness.mock.contexts.set(ORDER_URL, {
      purchase: purchase({
        recommendedAction: "review",
        hasHeldEvidence: true,
      }),
      orderStatus: "held",
    });
    await popupFor(options, order);
    await expect(
      answer.getByRole("link", { name: "Review in Cubby" }),
    ).toHaveAttribute("href", `${harness.mock.origin}/${purchase().shortcode}`);

    // No Purchase yet: one click saves the order.
    harness.mock.contexts.delete(ORDER_URL);
    await popupFor(options, order);
    await options.getByRole("button", { name: "Save order" }).click();
    const manualSaves = () =>
      harness.mock.clips.filter((clip) => clip.trigger === "manual");
    await expect.poll(() => manualSaves().length).toBe(1);
    expect(manualSaves()[0]).toMatchObject({
      destination: "order",
      intent: "save",
      orderId: FIRST_ORDER,
    });
    expect(manualSaves()[0]!.targetPurchaseId).toBeUndefined();
  } finally {
    await harness.cleanup();
  }
});

const SIMILAR_KETTLE: MockContext["fuzzyProduct"] = {
  shortcode: "PRD-SYN88",
  name: "Synthetic Matte Kettle",
  purchaseCount: 1,
  lastPurchasedAt: "2026-01-10",
  hasCover: false,
  confidence: 0.91,
};

test("a known product says so, and a possible match needs an explicit choice", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    harness.mock.contexts.set(PRODUCT_URL, {
      wishlistParties: [
        { shortcode: "LPY-SYN2", name: "Alex Example" },
        { shortcode: "LPY-SYN3", name: "Sam Example" },
      ],
      product: {
        shortcode: "PRD-SYN27",
        name: "Synthetic Kettle",
        purchaseCount: 2,
        lastPurchasedAt: "2026-01-15",
        hasCover: true,
      },
    });
    const options = await connect(harness);
    const product = await visit(harness, PRODUCT_URL);
    await popupFor(options, product);
    const answer = options.locator("#answer");
    await expect(answer).toContainText("This product is in Cubby");
    await expect(answer).toContainText("Synthetic Kettle");
    await expect(options.locator("#answer-facts li")).toHaveText([
      "Bought 2 times",
      "Last on Jan 15, 2026",
    ]);
    await expect(answer.getByRole("button")).toHaveCount(0);
    expect(harness.mock.callsTo("context").at(-1)!.body).toMatchObject({
      url: PRODUCT_URL,
      canonicalUrl: PRODUCT_URL,
      identifiers: expect.arrayContaining([
        { kind: "sku", value: "SYN-KTL-1" },
        { kind: "ean", value: "0000000000017" },
        { kind: "isbn", value: "9780000000002" },
      ]),
    });

    await options.getByText("More ways to save").click();
    await options.locator("#wishlist-party").selectOption("Sam Example");
    await options.getByRole("button", { name: "Save to wishlist" }).click();
    await expect
      .poll(() => harness.mock.callsTo("quick-action").map((c) => c.body))
      .toEqual([
        {
          action: "save_product_to_wishlist",
          productShortcode: "PRD-SYN27",
          ledgerPartyId: "LPY-SYN3",
        },
      ]);
    expect(harness.mock.clips).toHaveLength(0);

    // A known product with a photo but no price takes the page's price alone.
    harness.mock.contexts.set(PRODUCT_URL, {
      product: {
        shortcode: "PRD-SYN27",
        name: "Synthetic Kettle",
        purchaseCount: 0,
        lastPurchasedAt: null,
        hasCover: true,
        lacksPrice: true,
      },
    });
    await popupFor(options, product);
    await answer.getByRole("button", { name: "Add price" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(1);
    expect(harness.mock.clips[0]).toMatchObject({
      targetProductId: "PRD-SYN27",
      intent: "enrich",
      // This page's JSON-LD names no price.
      pagePrice: { kind: "none" },
    });
    expect(harness.mock.clips[0]!.stagedMediaKeys).toBeUndefined();
    harness.mock.clips.length = 0;

    // A known product with a photo and price but no seller on this site's price adds the store alone.
    harness.mock.contexts.set(PRODUCT_URL, {
      product: {
        shortcode: "PRD-SYN27",
        name: "Synthetic Kettle",
        purchaseCount: 0,
        lastPurchasedAt: null,
        hasCover: true,
        lacksPrice: false,
        lacksSeller: true,
      },
    });
    await popupFor(options, product);
    harness.mock.clipAnswers.push({
      preview: {
        summary:
          "Synthetic Kettle · No store added: Cubby couldn’t tell which store this is",
      },
    });
    await answer.getByRole("button", { name: "Add store" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(1);
    expect(harness.mock.clips[0]!.targetProductId).toBe("PRD-SYN27");
    expect(harness.mock.clips[0]!.stagedMediaKeys).toBeUndefined();
    await expect(options.locator("#answer-note")).toContainText(
      "No store added: Cubby couldn’t tell which store this is",
    );
    // Once healed, refreshed context clears lacksSeller and the button disappears.
    harness.mock.contexts.set(PRODUCT_URL, {
      product: {
        shortcode: "PRD-SYN27",
        name: "Synthetic Kettle",
        purchaseCount: 0,
        lastPurchasedAt: null,
        hasCover: true,
        lacksPrice: false,
        lacksSeller: false,
      },
    });
    await answer.getByRole("button", { name: "Add store" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(2);
    await expect(answer.getByRole("button", { name: "Add store" })).toHaveCount(
      0,
    );
    harness.mock.clips.length = 0;

    // A possible match asks instead of guessing.
    harness.mock.contexts.set(PRODUCT_URL, {
      product: null,
      fuzzyProduct: SIMILAR_KETTLE,
    });
    await popupFor(options, product);
    await expect(answer).toContainText("Is this a product you already have?");
    await expect(answer).toContainText("Synthetic Matte Kettle");

    // Clicking "Save as new" does NOT auto-bind targetProductId.
    await answer.getByRole("button", { name: "Save as new product" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(1);
    expect(harness.mock.clips[0]!.targetProductId).toBeUndefined();

    // Clicking "Link this page" chooses the Product, for its price too.
    await popupFor(options, product);
    await answer.getByRole("button", { name: "Link this page" }).click();
    await expect.poll(() => harness.mock.clips.length).toBe(2);
    expect(harness.mock.clips[1]).toMatchObject({
      targetProductId: "PRD-SYN88",
      intent: "enrich",
    });
  } finally {
    await harness.cleanup();
  }
});

test("a product clip carries the page's own price, judged on its whole markup", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const offer = (id: number, price: string) => ({
      "@type": "Offer",
      sku: `SYN-${id}`,
      url: `${PRODUCT_URL}?option=${id}&token=SECRET`,
      price,
      priceCurrency: "USD",
    });
    const kettle = (offers: unknown, sku = "SYN-111") =>
      `<script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org",
        "@type": "Product",
        name: "Synthetic Kettle",
        sku,
        offers,
      })}</script>`;
    const both = [offer(111, "19.00"), offer(222, "39.00")];
    const two = kettle(both);
    // The clip's own address loses `option`, which only the page can compare.
    for (const [address, markup, pagePrice] of [
      ["?token=SECRET", two, { kind: "one", usd: 19 }],
      // The store renders the variant its address selects, or an earlier one.
      [
        "?option=222&token=SECRET",
        kettle(both, "SYN-222"),
        { kind: "one", usd: 39 },
      ],
      ["?option=222&old&token=SECRET", two, { kind: "unclear" }],
      ["?option=333&token=SECRET", two, { kind: "unclear" }],
      ["?broken", two + kettle([]).replace("}<", "<"), { kind: "unclear" }],
      [
        "?many",
        kettle(Array.from({ length: 201 }, () => offer(1, "19.00"))),
        { kind: "unclear" },
      ],
    ] as const) {
      const url = PRODUCT_URL + address;
      await harness.serve(
        url,
        `<!doctype html><title>Synthetic Kettle</title>${markup}<main><h1>Synthetic Kettle</h1><p>$39.00</p></main>`,
      );
      harness.mock.clips.length = 0;
      const page = await visit(harness, url);
      await popupFor(options, page);
      await options
        .locator("#answer")
        .getByRole("button", { name: "Save product" })
        .click();
      await expect.poll(() => harness.mock.clips.length).toBe(1);
      expect(harness.mock.clips[0]!.pagePrice).toEqual(pagePrice);
      expect(JSON.stringify(harness.mock.clips[0])).not.toContain("SECRET");
      await page.close();
    }
  } finally {
    await harness.cleanup();
  }
});

test("a new page answers before the look for similar items, and an early save waits for it", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    const options = await connect(harness);
    const product = await visit(harness, PRODUCT_URL);
    const answer = options.locator("#answer");
    const { similar, contexts, clips } = harness.mock;
    contexts.set(PRODUCT_URL, { fuzzyProduct: SIMILAR_KETTLE });
    let finish = () => {};
    similar.until = new Promise((resolve) => (finish = resolve));

    await popupFor(options, product);
    await expect(answer).toContainText("Not in Cubby yet");
    const looking = options
      .locator("#progress")
      .getByText("Looking for similar items");
    await expect(looking).toBeVisible();
    await answer.getByRole("button", { name: "Save product" }).click();
    await expect(looking).toBeVisible();
    finish();
    await expect(answer).toContainText("Is this a product you already have?");
    await expect(answer).toContainText("Not saved yet.");
    expect(clips).toHaveLength(0);

    // A look that fails never blocks the save, and the member is told.
    similar.check = "failed";
    contexts.delete(PRODUCT_URL);
    await popupFor(options, product);
    await answer.getByRole("button", { name: "Save product" }).click();
    await expect(answer).toContainText("Similar items weren’t checked.");
    expect(clips).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("a slow check or save shows its real steps, and names the one that failed", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    const options = await connect(harness);
    const recipe = await visit(harness, RECIPE_URL);
    const { held } = harness.mock;
    const steps = options.locator("#progress li");
    const answer = options.locator("#answer");
    const hold = (path: string, fails = false) => {
      let release = () => {};
      const until = new Promise<void>((resolve) => (release = resolve));
      held.set(path, { until, ...(fails ? { fails: 503 } : {}) });
      return () => {
        release();
        held.delete(path);
      };
    };

    // Slow storage lets the look for similar items end before the answer is
    // drawn, the one order in which its row could take its space with it.
    await options.addInitScript(() => {
      const { local } = chrome.storage;
      const get = local.get.bind(local);
      local.get = async (keys: string) => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return get(keys);
      };
    });
    const answerContext = hold("context");
    await popupFor(options, recipe);
    await expect(steps).toHaveText([
      "Reading the page, done",
      "Looking it up in Cubby",
    ]);
    await expect(options.locator("#progress-status")).toHaveText(
      "Looking it up in Cubby",
    );
    const before = await answer.boundingBox();
    answerContext();
    const save = answer.getByRole("button", { name: "Save recipe" });
    await expect(save).toBeVisible();
    const after = await answer.boundingBox();
    expect(Math.abs(after!.height - before!.height)).toBeLessThan(8);
    await expect(options.locator("#progress")).toBeHidden();

    const answerClip = hold("clip", true);
    await save.click();
    await expect(steps.last()).toHaveText("Saving to Cubby");
    await expect(steps.first()).toHaveText("Reading the page, done");
    answerClip();
    await expect(options.locator("#answer-note")).toContainText(
      "“Saving to Cubby” didn’t finish.",
    );
    await expect(options.locator("#progress")).toBeHidden();
  } finally {
    await harness.cleanup();
  }
});

test("a page still loading is waited for before it is answered", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    let finish = () => {};
    const image = new Promise<void>((resolve) => (finish = resolve));
    await harness.context.route("**/late.png", async (route) => {
      await image;
      await route.abort();
    });
    await harness.context.route("https://shop.example/slow", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<title>Synthetic Soup</title><p>Soup</p><img src='/late.png'>",
      }),
    );
    const page = await harness.context.newPage();
    await page.goto("https://shop.example/slow", { waitUntil: "commit" });
    await popupFor(options, page);
    await expect(
      options.locator("#progress").getByText("Waiting for the page to load"),
    ).toBeVisible();
    expect(harness.mock.callsTo("context")).toHaveLength(0);
    finish();
    await expect(options.locator("#answer")).toContainText("Not in Cubby yet");
  } finally {
    await harness.cleanup();
  }
});

test("Cubby fetches a saved recipe's photo, and the browser sends its own only when Cubby can't", async () => {
  const harness = await launch("consented");
  try {
    const source = "https://recipes.example/soup.png?token=synthetic";
    await harness.serve(source, PNG, "image/png");
    const options = await connect(harness);
    const answer = options.locator("#answer");
    const note = options.locator("#answer-note");
    const progress = options.locator("#progress");
    const clips = () => harness.mock.callsTo("clip").map(({ body }) => body);
    const uploads = () => harness.mock.callsTo("media-upload").length;
    /** Saves a recipe, up to where Cubby is asked for its photo. */
    const saveSoup = async (path: string, fails?: number) => {
      const pageUrl = `https://recipes.example/recipe/${path}`;
      const photo = `<meta property="og:image" content="${source}" />`;
      await harness.serve(
        pageUrl,
        recipePage.replace("</head>", `${photo}</head>`),
      );
      let release = () => {};
      const until = new Promise<void>((resolve) => (release = resolve));
      harness.mock.held.set("cover", { until, ...(fails ? { fails } : {}) });
      await popupFor(options, await visit(harness, pageUrl));
      await answer.getByRole("button", { name: "Save recipe" }).click();
      await expect(note).toContainText("Saved recipe to Cubby.");
      await expect(progress).toHaveText("Saving photos");
      return release;
    };

    // Saved with the photo's address alone, so Cubby needs no browser for it.
    const coverUrls = ["https://recipes.example/soup.png"];
    (await saveSoup("fetched"))();
    await expect(progress).toBeHidden();
    await expect(note).not.toContainText("photo");
    expect(clips()[0]).toMatchObject({ destination: "recipe", coverUrls });
    expect(clips()[0]).not.toHaveProperty("pagePrice");
    // Asking for the photo sends the page's text no second time.
    expect(clips()[1]).toEqual({
      destination: "recipe",
      pageUrl: "https://recipes.example/recipe/fetched",
      title: "Synthetic Soup",
      targetRecipeId: "RCP-SYN22",
      coverUrls,
    });
    expect(clips()).toHaveLength(2);
    expect(uploads()).toBe(0);

    // A failure that says nothing about the site leaves the photo to Cubby.
    (await saveSoup("busy", 503))();
    await expect(note).toContainText("Cubby is still getting the photo.");
    expect(uploads()).toBe(0);

    (await saveSoup("refused", 409))();
    await expect(progress).toBeHidden();
    await expect(note).not.toContainText("photo");
    expect(uploads()).toBe(1);
    expect(clips().at(-1)).toMatchObject({
      targetRecipeId: "RCP-SYN22",
      stagedMediaKeys: [expect.any(String)],
    });
    expect(clips().at(-1)).not.toHaveProperty("coverUrls");

    const release = await saveSoup("neither", 409);
    harness.mock.held.set("media-upload", {
      until: Promise.resolve(),
      fails: 503,
    });
    release();
    await expect(note).toHaveText(
      /^Saved recipe to Cubby\..* The photo wasn’t saved\.$/u,
    );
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
    const save = options.getByRole("button", { name: "Save recipe" });
    await expect(save).toBeVisible();
    // Only settings say that this browser saved nothing so far.
    const latest = options.locator("#latest-activity");
    await expect(latest).toBeHidden();
    await openSettings(options);
    await expect(options.locator("#captures-empty")).toBeVisible();
    await options.getByRole("button", { name: "Back to page" }).click();
    await save.click();
    await expect(options.locator("#answer-note")).toContainText(
      "Saved recipe to Cubby.",
    );
    await expect(
      options.getByRole("link", { name: "Open in Cubby" }),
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
    // The answer says so here, and the footer on every other page.
    await expect(latest).toBeHidden();
    await popupFor(options, await visit(harness, "about:blank"));
    await expect(latest).toHaveText("Last: Saved · Synthetic Soup");
  } finally {
    await harness.cleanup();
  }
});

test("an unseen page saves to a project or a task in two clicks, with a note", async () => {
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
    await expect(options.locator("#answer")).toContainText("Not in Cubby yet");
    await options.getByText("More ways to save").click();
    await options.getByLabel("Variant or note").fill("Matte black");
    await options.getByRole("button", { name: "Kitchen refresh" }).click();
    await expect(options.locator("#answer-note")).toContainText(
      "Saved this page.",
    );
    const saved = {
      action: "save_page_to_project",
      url: PRODUCT_URL,
      title: "Synthetic Kettle",
      note: "Matte black",
    };
    expect(harness.mock.callsTo("quick-action").at(-1)!.body).toEqual({
      ...saved,
      target: { kind: "project", shortcode: "PRJ-SYN23" },
    });
    await options.getByLabel("Save to a project or task").fill("shelves");
    await options.getByRole("button", { name: "Hang the shelves" }).click();
    await expect
      .poll(() => harness.mock.callsTo("quick-action").at(-1)!.body)
      .toEqual({ ...saved, target: { kind: "task", shortcode: "TSK-SYN25" } });

    // Without a project, the note goes ahead of the page text.
    await options.getByRole("button", { name: "Save product" }).click();
    await expect(options.locator("#answer-note")).toContainText(
      "Saved product",
    );
    const body = harness.mock.callsTo("clip")[0]!.body as Record<
      string,
      unknown
    >;
    expect(body).toMatchObject({
      destination: "product",
      canonicalUrl: PRODUCT_URL,
    });
    expect(body["candidateImageUrls"]).toBeUndefined();
    expect(body["openGraph"]).toBeUndefined();
    expect(body["links"]).toBeUndefined();
    expect(String(body["compactText"])).toMatch(/^Member note: Matte black\n/u);
    expect(JSON.stringify(body)).not.toContain("SECRET");
    const staged = body["stagedMediaKeys"] as string[];
    expect(staged).toHaveLength(1);
    for (const key of staged)
      expect(harness.mock.uploads.get(key)?.bytes).toBeGreaterThan(0);
  } finally {
    await harness.cleanup();
  }
});

test("a plain page and a bank page both offer a project or task", async () => {
  const harness = await launch("consented");
  try {
    const plain = "https://fixtures.example/reading-list";
    const bank = "https://fixtures.example/cardmember/recent";
    await harness.serve(
      bank,
      "<title>Recent charges</title><h1>Recent charges</h1>",
    );
    await harness.serve(
      plain,
      "<title>Synthetic list</title><h1>Synthetic list</h1>",
    );
    const options = await connect(harness);
    await popupFor(options, await visit(harness, plain));
    await expect(options.getByText("Save this page")).toBeVisible();
    // Open already, so finding a project is the first step.
    await options.getByLabel("Save to a project or task").fill("shelves");
    await options.getByRole("button", { name: "Hang the shelves" }).click();
    await expect(options.locator("#answer-note")).toContainText(
      "Saved this page.",
    );
    await popupFor(options, await visit(harness, bank));
    await expect(options.locator("#answer-title")).toHaveText(
      "Not in Cubby yet",
    );
    await expect(options.getByText("Save this page")).toBeVisible();
  } finally {
    await harness.cleanup();
  }
});

test("an order list starts one check of that store account", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const listPage = await visit(harness, LIST_URL);
    await popupFor(options, listPage);
    await options.getByRole("button", { name: "Check these orders" }).click();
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
    await options.getByText("More ways to save").click();
    const wishlist = options.getByRole("combobox", { name: "Wishlist" });
    await expect(wishlist).toHaveValue("LPY-SYN2");
    await wishlist.selectOption("Jamie");
    await options.getByLabel("Variant or note").fill("Sage green, medium");
    await options
      .getByLabel("Wishlist tags, separated by commas")
      .fill("outerwear, gift idea");
    await options.getByRole("button", { name: "Save to wishlist" }).click();
    await expect(options.locator("#answer-note")).toContainText(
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
      skipImages: true,
      productResearch: true,
      researchHandoff: true,
    },
  });
  return true;
}

test("sign-in pages stay unread, and the checkout badge stays local", async () => {
  const harness = await launch("consented");
  try {
    await serveFixtures(harness);
    const options = await connect(harness);
    const before = harness.mock.calls.length;

    // A checkout confirmation page lights the badge locally with zero network.
    const thanks = await visit(harness, THANKS_URL);
    await expect.poll(() => badgeText(harness, thanks)).toBe("+");

    // The same page on a sign-in host does nothing.
    const auth = await visit(harness, AUTH_URL);
    await quiet();
    expect(await badgeText(harness, auth)).toBe("");
    expect(
      harness.mock.calls
        .slice(before)
        .filter(
          (call) => !pageIndependent(call) && !call.path.endsWith("/config"),
        ),
    ).toEqual([]);

    const sent = harness.mock.calls.length;
    await popupFor(options, auth);
    await expect(options.locator("#answer-title")).toHaveText(
      "Cubby doesn’t read this page",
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
    }, auth.url());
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
  } finally {
    await harness.cleanup();
  }
});
