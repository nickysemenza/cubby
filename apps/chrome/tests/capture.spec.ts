import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import type { BrowserRunStatusOut } from "@cubby/schemas/browser-companion";
import {
  knownIndexHash,
  normalizeKnownUrl,
} from "@cubby/schemas/values/browser-domains";
import { expect, test } from "@playwright/test";

import { compactPageBundle } from "../src/compact-bundle.ts";
import { hasBlockingUpdateView } from "../src/updater.ts";

import {
  ACCOUNT,
  badgeText,
  connect,
  dist,
  fireAlarm,
  FIRST_ORDER,
  launch,
  LIST_URL,
  openOptions,
  orderPage,
  ORDER_URL,
  ORDERS,
  passiveClips,
  popupFor,
  quiet,
  root,
  SECOND_ORDER,
  storedActivity,
  visit,
  openSettings,
} from "./harness.ts";
import { purchaseShortcodeFor } from "./mock-cubby.ts";

/**
 * Passive order capture on any HTTPS store, offline knownIndex
 * badges, and the switches that stop capture. Every page is synthetic.
 */

test("the manifest asks for the companion's permissions and capture stays generic", async () => {
  const manifest = JSON.parse(
    await readFile(join(root, "manifest.json"), "utf8"),
  ) as Record<string, unknown>;
  expect(manifest["version"]).toBe("2.72.0");
  expect(typeof manifest["key"]).toBe("string");
  expect(manifest["name"]).toBe("Cubby Capture");
  expect(manifest["permissions"]).toEqual([
    "storage",
    "scripting",
    "activeTab",
    "alarms",
    "tabGroups",
    "contextMenus",
    "nativeMessaging",
    "sidePanel",
  ]);
  // Optional, so neither an install nor an update warns about it.
  expect(manifest["optional_permissions"]).toEqual(["notifications"]);
  expect(manifest["host_permissions"]).toEqual(["https://*/*"]);
  expect(manifest["content_scripts"]).toBeUndefined();
  expect(manifest["optional_host_permissions"]).toBeUndefined();
  expect(manifest["content_security_policy"]).toEqual({
    extension_pages:
      "script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'",
  });
  const packageJson = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ) as { version: string };
  expect(packageJson.version).toBe("2.72.0");
  // One generic pipeline: no retailer readers, registries or validators.
  const files = await readdir(dist);
  for (const gone of [
    "extract-amazon.js",
    "grocery.js",
    "fresh.js",
    "receipt-engine.js",
    "retailers.js",
    "capture.js",
    "retailer-registry.js",
    "receipt-validator.js",
  ])
    expect(files).not.toContain(gone);
  for (const file of files.filter((name) => name.endsWith(".js"))) {
    const source = await readFile(join(dist, file), "utf8");
    expect(source, file).not.toMatch(/whole ?foods|capture\/retailer/iu);
    // Two lists in browser-domains name it: `amazonaws.com` as a shared hosting
    // platform, and the only hosts whose addresses hold an ASIN.
    const code =
      file === "browser-domains.js"
        ? source.replace(/var ASIN_DOMAINS = \[[^\]]*\];/u, "")
        : source;
    expect(code, file).not.toMatch(/amazon(?!aws\.com)/iu);
    // Types only: no shared module is loaded at run time.
    expect(source, file).not.toMatch(/\bfrom\s*["']@cubby\//u);
  }
});

test("without Chrome host access, a connected extension reads no store page and offers the grant", async () => {
  const harness = await launch("restricted");
  try {
    const options = await connect(harness);
    await expect(options.locator("#access")).toContainText(
      "Chrome needs site access so Cubby can read pages and fill in orders.",
    );
    await expect(
      options.getByRole("button", { name: "Allow on all sites" }),
    ).toBeVisible();
    expect(
      await harness.worker.evaluate(() =>
        chrome.permissions.contains({ origins: [`https://shop.example/*`] }),
      ),
    ).toBe(false);
    await visit(harness, ORDER_URL);
    await visit(harness, LIST_URL);
    await quiet();
    expect(harness.mock.clips).toHaveLength(0);
    expect(await storedActivity(harness)).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("any store's order page is sent once with its order number, locator, fingerprint and lines; a revisit is deduplicated and an in-page route change is captured", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    await connect(harness);

    const page = await visit(harness, ORDER_URL);
    await expect.poll(() => passiveClips(harness).length).toBe(1);
    const [clip] = passiveClips(harness);
    expect(clip).toMatchObject({
      destination: "order",
      intent: "save",
      trigger: "passive",
      pageUrl: ORDER_URL,
      title: `Order #${FIRST_ORDER} - Shop Example - Account`,
      orderId: FIRST_ORDER,
      // The opaque path is a locator, never mistaken for the order number.
      orderLocatorUrl: ORDER_URL,
      receiptFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(clip!).not.toHaveProperty("lineEvidence");
    expect(clip!.evidenceDoc).toBeDefined();
    expect(clip!.evidenceDoc!.links.map((link) => link.href)).toEqual([
      `${ACCOUNT}/products/synthetic-mug?variant=40001`,
      `${ACCOUNT}/products/synthetic-tea`,
    ]);
    expect(clip!.evidenceDoc!.images).toEqual([
      expect.objectContaining({
        url: "https://cdn.shop.example/files/mug.png",
        stagedMediaKey: expect.stringMatching(/^IMG-/u),
      }),
      expect.objectContaining({
        url: "https://cdn.shop.example/files/tea.png",
        stagedMediaKey: expect.stringMatching(/^IMG-/u),
      }),
    ]);
    expect(
      clip!.evidenceDoc!.blocks.some(
        (block) =>
          block.text.includes("Synthetic Mug") &&
          block.text.includes("SYN-MUG-L"),
      ),
    ).toBe(true);
    const sent = JSON.stringify(clip);
    for (const leaked of ["SECRET", "SIGNED", "utm_source"])
      expect(sent).not.toContain(leaked);
    // The receipt text keeps its tracking number, but it is never mistaken
    // for the order number.
    expect(clip!.orderId).not.toMatch(/^1Z|^\d{20,}$/u);
    // Each line's own thumbnail was staged from its full URL.
    for (const img of clip!.evidenceDoc!.images)
      expect(
        harness.mock.uploads.get(img.stagedMediaKey!)?.bytes,
      ).toBeGreaterThan(0);
    await expect
      .poll(async () => (await storedActivity(harness))[0])
      .toMatchObject({
        key: `order:account.shop.example:${FIRST_ORDER}`,
        orderId: FIRST_ORDER,
        stage: "itemized",
        entityShortcode: purchaseShortcodeFor(FIRST_ORDER),
      });

    // Revisiting the unchanged order sends nothing again.
    await visit(harness, ORDER_URL);
    await quiet();
    expect(passiveClips(harness)).toHaveLength(1);

    // The account app moves to another order without a page load.
    const next = await orderPage(SECOND_ORDER);
    await page.bringToFront();
    await page.evaluate(
      ({ html, path }) => {
        history.pushState(null, "", path);
        const parsed = new DOMParser().parseFromString(html, "text/html");
        document.title = parsed.title;
        document.body.replaceWith(parsed.body);
      },
      { html: next, path: `/orders/${ORDERS[SECOND_ORDER]}` },
    );
    await expect.poll(() => passiveClips(harness).length).toBe(2);
    expect(passiveClips(harness)[1]).toMatchObject({
      orderId: SECOND_ORDER,
      orderLocatorUrl: `${ACCOUNT}/orders/${ORDERS[SECOND_ORDER]}`,
      pageUrl: `${ACCOUNT}/orders/${ORDERS[SECOND_ORDER]}`,
    });
    expect(passiveClips(harness)[1]!.receiptFingerprint).not.toBe(
      clip!.receiptFingerprint,
    );

    // An order list, a cart and a sign-in challenge are never sent.
    await harness.serve(
      `${ACCOUNT}/cart`,
      `<title>Cart</title><h1>Your cart</h1><table><tr class="line-item"><td><a href="/products/synthetic-mug">Synthetic Mug</a></td><td>$24.00</td></tr></table><p>Order summary</p><p>Total $24.00</p><input autocomplete="cc-number" />`,
    );
    await harness.serve(
      `${ACCOUNT}/challenge`,
      `<title>Verify you are human</title><h1>Order #${FIRST_ORDER}</h1><p>Total $40.10</p><input type="password" />`,
    );
    await visit(harness, LIST_URL);
    await visit(harness, `${ACCOUNT}/cart`);
    await visit(harness, `${ACCOUNT}/challenge`);
    await quiet();
    expect(passiveClips(harness)).toHaveLength(2);
    expect(harness.mock.callsTo("missing-orders")).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("only visible search suggestions count as records on a receipt", async () => {
  const harness = await launch("consented");
  try {
    await connect(harness);
    const receipt = await orderPage(FIRST_ORDER);
    const suggestions = '<div role="option">Suggestion</div>'.repeat(6);
    for (const hidden of [false, true]) {
      const url = `${ACCOUNT}/orders/${hidden ? "8172986007799" : "8172986007798"}`;
      await harness.serve(
        url,
        receipt.replace(
          "<body>",
          `<body><form role="search"><div role="listbox" ${hidden ? "hidden" : ""}>${suggestions}</div></form>`,
        ),
      );
      await visit(harness, url);
      if (!hidden) {
        await quiet();
        expect(passiveClips(harness)).toHaveLength(0);
      }
    }
    await expect.poll(() => passiveClips(harness).length).toBe(1);
  } finally {
    await harness.cleanup();
  }
});

test("a page naming two different orders is never captured passively", async () => {
  const harness = await launch("consented");
  try {
    await connect(harness);
    const conflicting = `${ACCOUNT}/orders/8172986007799`;
    await harness.serve(
      conflicting,
      (await orderPage(FIRST_ORDER)).replace(
        "<p>Confirmed January 15, 2026</p>",
        "<p>Replaces Order #103999</p>",
      ),
    );
    await visit(harness, conflicting);
    await quiet();
    expect(harness.mock.clips).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("revocation in Cubby stops collection", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await visit(harness, ORDER_URL);
    await expect.poll(() => harness.mock.clips.length).toBe(1);

    harness.mock.revoke();
    await visit(harness, orderUrlFor(SECOND_ORDER));
    await expect(options.locator("#connection-status")).toContainText(
      "Disabled: This capture key was revoked.",
    );
    expect(harness.mock.clips).toHaveLength(1);
    // Stopped for good: later visits send nothing until a new code.
    const calls = harness.mock.calls.length;
    await visit(harness, orderUrlFor("501236"));
    await quiet();
    expect(harness.mock.calls).toHaveLength(calls);
  } finally {
    await harness.cleanup();
  }
});

const orderUrlFor = (orderId: string) => `${ACCOUNT}/orders/${ORDERS[orderId]}`;

test("the local pause or disconnecting stops collection", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.getByLabel("Pause this browser").check();
    await expect(options.locator("#connection-status")).toHaveText(
      "Connected · Paused",
    );
    const before = harness.mock.calls.length;
    const page = await visit(harness, ORDER_URL);
    await quiet();
    // Paused means nothing at all is sent for pages.
    expect(
      harness.mock.calls
        .slice(before)
        .filter((call) => !/\/(?:config|heartbeat)$/u.test(call.path)),
    ).toEqual([]);
    await popupFor(options, page);
    await expect(options.locator("#answer")).toContainText(
      "Nothing on this browser is read or sent.",
    );
    await options.getByRole("button", { name: "Resume Cubby" }).click();
    // Un-pausing reads the order page already open.
    await expect.poll(() => passiveClips(harness).length).toBe(1);

    await openSettings(options);
    // Another account signs in as the member clicks: this click isn't for it.
    const revokes: string[] = [];
    options.on("request", (request) => {
      if (request.method() === "DELETE") revokes.push(request.url());
    });
    await options.evaluate(async () => {
      const { config } = (await chrome.storage.local.get("config")) as {
        config: { config: { grant: { id: string } } };
      };
      const { grant } = config.config;
      const shown = grant.id;
      grant.id = crypto.randomUUID();
      // Click before Settings can redraw for the new account.
      void chrome.storage.local.set({ config });
      document.getElementById("disconnect")!.click();
      await new Promise((resolve) => setTimeout(resolve, 500));
      grant.id = shown;
      await chrome.storage.local.set({ config });
    });
    await expect(options.locator("#connect-error")).toHaveText(
      "Signed-in Cubby account changed; sync before disabling.",
    );
    expect(revokes).toEqual([]);
    await options.getByRole("button", { name: "Disable this browser" }).click();
    await expect(options.locator("#connection-status")).toHaveText(
      /Disabled:/u,
    );
    expect(harness.mock.revokedBy).toBe("extension");
    expect(
      await harness.worker.evaluate(() =>
        chrome.storage.local.get(["config", "activity"]),
      ),
    ).toEqual({});
    await visit(harness, orderUrlFor(SECOND_ORDER));
    await quiet();
    expect(harness.mock.clips).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("an order list never opens background tabs or calls the server passively", async () => {
  const harness = await launch("consented");
  try {
    await connect(harness);
    const opened: string[] = [];
    harness.context.on("page", (page) => opened.push(page.url()));
    await visit(harness, LIST_URL);
    await quiet(3_000);
    expect(harness.mock.clips).toHaveLength(0);
    expect(harness.mock.callsTo("missing-orders")).toHaveLength(0);
    // Only the page this test opened itself.
    expect(opened).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("knownIndex lights up a green checkmark badge offline with zero network calls", async () => {
  const harness = await launch("consented");
  try {
    const knownUrl = "https://catalog.example/products/known-mug";
    const hash = await knownIndexHash(`url:${normalizeKnownUrl(knownUrl)!}`);
    harness.mock.setConfig((config) => {
      config.knownIndex = { hashes: [hash] };
    });
    await harness.serve(
      `${knownUrl}*`,
      `<!doctype html><title>Known Mug</title><h1>Known Mug</h1><p>$24.00</p>`,
    );
    await connect(harness);
    // The last call of a new connection, sent once its heartbeat is answered.
    await expect
      .poll(() => harness.mock.callsTo("commands/next").length)
      .toBe(1);
    const callsBefore = harness.mock.calls.length;
    await visit(harness, `${knownUrl}?utm_source=newsletter&ref=home`);
    await expect
      .poll(async () =>
        harness.worker.evaluate(async () => {
          const tabs = await chrome.tabs.query({});
          const tab = tabs.find((candidate) =>
            candidate.url?.startsWith(
              "https://catalog.example/products/known-mug",
            ),
          );
          return tab?.id !== undefined
            ? chrome.action.getBadgeText({ tabId: tab.id })
            : "";
        }),
      )
      .toBe("✓");
    await quiet();
    // Zero network requests to Cubby for browsing a known product page!
    expect(harness.mock.calls.length).toBe(callsBefore);
  } finally {
    await harness.cleanup();
  }
});

test("an index of the same size with other pages in it refreshes the open page's badge", async () => {
  const harness = await launch("consented");
  try {
    const page = "https://catalog.example/products/new-mug";
    const setKnown = async (url: string) => {
      const hash = await knownIndexHash(`url:${normalizeKnownUrl(url)!}`);
      harness.mock.setConfig((config) => {
        config.knownIndex = { hashes: [hash] };
      });
    };
    await setKnown("https://catalog.example/products/old-mug");
    await harness.serve(page, "<!doctype html><title>Mug</title><p>Mug</p>");
    await connect(harness);
    const tab = await visit(harness, page);
    await quiet();
    expect(await badgeText(harness, tab)).toBe("");

    await setKnown(page);
    await fireAlarm(harness, "cubby-config");
    await expect.poll(() => badgeText(harness, tab)).toBe("✓");
  } finally {
    await harness.cleanup();
  }
});

test("an origin for a Cubby this build was not configured for is refused", async () => {
  const harness = await launch("consented");
  try {
    const options = await openOptions(harness);
    await openSettings(options);
    await options.locator("#dev-origin-input").fill("https://cubby.example");
    await options.getByRole("button", { name: "Use server" }).click();
    await expect(options.locator("#connect-error")).toHaveText(
      "This build can’t use that server.",
    );
    expect(
      await harness.worker.evaluate(() =>
        chrome.storage.local.get("connection"),
      ),
    ).toEqual({});
  } finally {
    await harness.cleanup();
  }
});

test("a saved connection for an excluded origin never sends requests", async () => {
  const harness = await launch("consented");
  try {
    const blockedRequests: string[] = [];
    await harness.context.route("https://cubby.example/**", (route) => {
      blockedRequests.push(route.request().url());
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ status: "active" }),
      });
    });
    await harness.worker.evaluate(async () => {
      await chrome.storage.local.set({
        connection: {
          origin: "https://cubby.example",
          installationId: "00000000-0000-4000-8000-000000000099",
          refusedAt: null,
          refusal: null,
        },
      });
    });
    const options = await openOptions(harness);
    await expect(options.locator("#connection-status")).toHaveText(
      "Select a Cubby server",
    );
    await visit(harness, ORDER_URL);
    await quiet();
    expect(blockedRequests).toHaveLength(0);
    expect(harness.mock.calls).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("captures structured evidenceDoc across mixed expanded and collapsed shipments and hydrating SPAs", async () => {
  const harness = await launch("consented");
  try {
    await connect(harness);
    const spaUrl = `${ACCOUNT}/orders/spa-hydrated-701234`;
    await harness.context.route(spaUrl, (route) =>
      route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<!doctype html><html><head><title>Order page</title></head><body>
          <main id="app"><p>Loading order...</p></main>
          <script>
            setTimeout(() => {
              document.getElementById("app").innerHTML = \`
                <h1>Order #SYN-701234</h1>
                <p>Order Total: $35.00</p>
                <div class="shipment-expanded">
                  <div class="order-item">
                    <a href="/products/kettle-10042?variant=black&context=grid">Synthetic Kettle</a>
                    <span>$20.00</span>
                  </div>
                </div>
                <div class="shipment-collapsed" style="display:none">
                  <div class="order-item">
                    <a href="/products/mug?variant=blue">Synthetic Mug</a>
                    <span>$15.00</span>
                  </div>
                </div>
                <div id="account-info" style="display:none">
                  Account ref PRIVATE_SENTINEL
                </div>
                <ul style="display:none">
                  <li>Account ref HIDDEN_LI_SECRET</li>
                </ul>
                <button aria-expanded="false" aria-controls="shipment-note-panel">
                  Show shipment notes
                </button>
                <div id="shipment-note-panel" style="display:none">
                  <p>Disclosed shipment note</p>
                </div>
                <div style="display:none">
                  <h2>Customers also bought</h2>
                  <div class="order-item">
                    <a href="/products/hidden-promo">Hidden Promo Item</a>
                    <span>$49.00</span>
                  </div>
                </div>
                <div style="display:none">
                  <h2>Customers also bought</h2>
                  <a href="/products/flat-promo">Flat Hidden Promo</a>
                  <span>$55.00</span>
                </div>
                <section>
                  <h2>Customers also bought</h2>
                  <div class="order-item">
                    <a href="/products/promo">Promo Recommendation</a>
                    <span>$99.00</span>
                  </div>
                </section>
              \`;
            }, 900);
          </script>
        </body></html>`,
      }),
    );

    const page = await visit(harness, spaUrl);
    await expect
      .poll(() => passiveClips(harness).length, { timeout: 10_000 })
      .toBe(1);
    const [clip] = passiveClips(harness);
    const kettleHref = `${ACCOUNT}/products/kettle-10042?variant=black`;
    const mugHref = `${ACCOUNT}/products/mug?variant=blue`;
    expect(clip!.orderId).toBe("SYN-701234");
    expect(clip!).not.toHaveProperty("lineEvidence");
    expect(clip!.evidenceDoc).toBeDefined();
    const kettleLink = clip!.evidenceDoc!.links.find(
      (link) => link.href === kettleHref,
    );
    expect(kettleLink).toMatchObject({
      href: kettleHref,
      text: "Synthetic Kettle",
      groupId: expect.stringMatching(/^g\d+$/u),
    });
    const kettleBlocks = clip!.evidenceDoc!.blocks.filter((block) =>
      block.text.includes("Synthetic Kettle"),
    );
    expect(kettleBlocks).toHaveLength(1);
    expect(kettleBlocks[0]).toMatchObject({
      groupId: kettleLink!.groupId,
      linkIds: [kettleLink!.id],
    });
    expect(
      clip!
        .evidenceDoc!.blocks.filter((block) =>
          block.linkIds?.includes(kettleLink!.id),
        )
        .map((block) => block.id),
    ).toEqual([kettleBlocks[0]!.id]);
    const mugBlock = clip!.evidenceDoc!.blocks.find(
      (block) =>
        block.text.includes("Synthetic Mug") && block.collapsed === true,
    );
    expect(mugBlock).toBeDefined();
    expect(mugBlock!.groupId).toBeDefined();
    expect(mugBlock!.groupId).not.toBe(kettleLink!.groupId);
    expect(mugBlock!.linkIds).not.toContain(kettleLink!.id);
    expect(clip!.evidenceDoc!.links.map((link) => link.href)).toEqual([
      kettleHref,
      mugHref,
    ]);
    for (const link of clip!.evidenceDoc!.links) {
      expect(link.href).not.toContain("context=");
      expect(link.href).not.toContain("grid");
    }
    expect(
      clip!.evidenceDoc!.blocks.some(
        (block) =>
          block.text.includes("Disclosed shipment note") &&
          block.collapsed === true,
      ),
    ).toBe(true);
    expect(
      clip!.evidenceDoc!.blocks.some(
        (block) =>
          block.text.includes("Promo Recommendation") ||
          block.text.includes("Hidden Promo Item") ||
          block.text.includes("Flat Hidden Promo") ||
          block.text.includes("PRIVATE_SENTINEL") ||
          block.text.includes("HIDDEN_LI_SECRET"),
      ),
    ).toBe(false);

    // Navigation still rejects links that drop non-tracking query parameters.
    const bundle = await page.evaluate(compactPageBundle, {
      text: 24_000,
      recipeHtml: 0,
      mode: "evidence" as const,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
    expect(bundle.links.map((link) => link.href)).not.toContain(kettleHref);
    expect(
      bundle.links.some((link) => link.href.includes("/products/kettle-10042")),
    ).toBe(false);
    for (const link of bundle.links) {
      expect(link.href).not.toContain("context=");
    }
  } finally {
    await harness.cleanup();
  }
});

test("evidenceDoc prevents query-only link conflation and preserves intact item-card groups", async ({
  page,
}) => {
  const url = `${ACCOUNT}/orders/SYN-884210`;
  await page.route(url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html><html><head><title>Order #SYN-884210</title></head><body>
        <main>
          <h1>Order #SYN-884210</h1>
          <p>Placed December 15, 2026</p>
          <div class="order-item" id="stable">
            <a href="/gp/product/SYN0001234?storefrontMode=fresh&view=compact&ref_=ord_hz">Synthetic Roasting Pan</a>
            <span>$30.25</span>
          </div>
          <div class="order-item" id="query-a">
            <a href="/products/item?id=123">Query Item One</a>
            <span>$10.00</span>
          </div>
          <div class="order-item" id="query-b">
            <a href="/products/item?id=456">Query Item Two</a>
            <span>$12.00</span>
          </div>
          <div class="order-item" id="itemid">
            <a href="/p/1000123?itemId=555">Path Plus ItemId</a>
            <span>$14.00</span>
          </div>
          <div class="order-item" id="spaced-variant">
            <a href="/products/cup-10042?variant=red%20large">Spaced Variant Cup</a>
            <span>$16.00</span>
          </div>
          <div class="order-item" id="slug-only">
            <a href="/products/kettle?variant=black&context=grid">Slug Only Kettle</a>
            <span>$18.00</span>
          </div>
          <div class="order-item" id="collide-a">
            <a href="/p/9000123?slot=alpha">Colliding A</a>
            <span>$19.00</span>
          </div>
          <div class="order-item" id="flank-bravo">
            <a href="/p/stainless_steel_water_bottle_32oz">Bravo Water Bottle</a>
            <span>$20.00</span>
          </div>
          <div class="order-item" id="collide-a2">
            <a href="/p/9000123?slot=alpha">Colliding A2</a>
            <span>$19.50</span>
          </div>
          <div class="order-item" id="collide-b">
            <a href="/p/9000123?slot=beta">Colliding B</a>
            <span>$21.00</span>
          </div>
          <div class="order-item" id="flank-delta">
            <a href="/product/organicstrawberries1lb.html">Delta Strawberries</a>
            <span>$6.50</span>
          </div>
          <div class="order-item" id="clean-collide-a">
            <a href="/p/8000123">Clean Collide A</a>
            <span>$11.00</span>
          </div>
          <div class="order-item" id="clean-collide-b">
            <a href="/p/8000123?slot=beta">Clean Collide B</a>
            <span>$11.50</span>
          </div>
          <div class="tracking-card">
            <a href="/products/french-press?ref=order_image">
              <img src="https://cdn.shop.example/press.jpg" width="80" height="80" alt="French Press" />
            </a>
            <a href="/products/french-press?ref=order_title">Synthetic French Press</a>
            <span>$38.00</span>
          </div>
          <div class="order-item" id="attr-list">
            <a href="/products/linen-shirt-20045">Synthetic Linen Shirt</a>
            <ul><li>Color: Blue</li><li>Size: Medium</li></ul>
            <span>$32.00</span>
          </div>
          <form id="reorder-form">
            <div class="order-item" id="form-card">
              <a href="/products/board-30099">Dry Erase Message Board</a>
              <span>$24.00</span>
            </div>
          </form>
          <div class="order-item" id="img-a">
            <img src="https://cdn.shop.example/thumb.jpg?color=red" width="80" height="80" alt="Red Mug" />
            <span>Red Mug $9.00</span>
          </div>
          <div class="order-item" id="img-b">
            <img src="https://cdn.shop.example/thumb.jpg?color=blue" width="80" height="80" alt="Blue Mug" />
            <span>Blue Mug $9.50</span>
          </div>
        </main>
      </body></html>`,
    }),
  );
  await page.goto(url);
  const bundle = await page.evaluate(compactPageBundle, {
    text: 24_000,
    recipeHtml: 0,
    mode: "evidence" as const,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(bundle.hasItemRow).toBe(true);
  const links = bundle.evidenceDoc?.links ?? [];
  const hrefs = links.map((link) => link.href);
  // Stable-path product link with non-identity query metadata is recovered.
  expect(hrefs).toContain(`${ACCOUNT}/gp/product/SYN0001234`);
  // Attribute-list card, form-wrapped card, "Dry Erase Message Board",
  // underscore/.html product slugs, and tracking-param multi-anchor card keep links.
  expect(hrefs).toContain(`${ACCOUNT}/products/linen-shirt-20045`);
  expect(hrefs).toContain(`${ACCOUNT}/products/board-30099`);
  expect(hrefs).toContain(`${ACCOUNT}/p/stainless_steel_water_bottle_32oz`);
  expect(hrefs).toContain(`${ACCOUNT}/product/organicstrawberries1lb.html`);
  expect(hrefs).toContain(`${ACCOUNT}/products/french-press`);
  // Monotonic link IDs: flanking cards around a removed collision never duplicate IDs.
  const linkIds = links.map((link) => link.id);
  expect(new Set(linkIds).size).toBe(linkIds.length);
  const bravoLink = links.find((l) =>
    l.href.endsWith("/p/stainless_steel_water_bottle_32oz"),
  );
  const deltaLink = links.find((l) =>
    l.href.endsWith("/product/organicstrawberries1lb.html"),
  );
  expect(bravoLink!.id).not.toBe(deltaLink!.id);
  const bravoBlock = (bundle.evidenceDoc?.blocks ?? []).find((b) =>
    b.text.includes("Bravo Water Bottle"),
  );
  const deltaBlock = (bundle.evidenceDoc?.blocks ?? []).find((b) =>
    b.text.includes("Delta Strawberries"),
  );
  expect(bravoBlock?.linkIds).toEqual([bravoLink!.id]);
  expect(deltaBlock?.linkIds).toEqual([deltaLink!.id]);
  // Query-only, path+itemId, spaced variant, generic slug+extra param,
  // 3-group collisions, and clean+lossy collisions are ALL rejected.
  for (const rejected of [
    "/products/item",
    "/p/1000123",
    "/products/cup-10042",
    "/products/kettle",
    "/p/9000123",
    "/p/8000123",
  ]) {
    expect(hrefs.some((href) => href.includes(rejected))).toBe(false);
  }
  // Tracking params (?ref=order_image vs ?ref=order_title) stay one intact card.
  const pressBlocks = (bundle.evidenceDoc?.blocks ?? []).filter((block) =>
    block.text.includes("Synthetic French Press"),
  );
  expect(pressBlocks).toHaveLength(1);
  expect(pressBlocks[0]?.groupId).toBeDefined();
  expect(pressBlocks[0]?.imageIds?.length).toBe(1);
  expect(pressBlocks[0]?.linkIds?.length).toBe(1);
  // Attribute-list card stays one priced group instead of fragmenting into <li> children.
  const shirtBlocks = (bundle.evidenceDoc?.blocks ?? []).filter((block) =>
    block.text.includes("Synthetic Linen Shirt"),
  );
  expect(shirtBlocks).toHaveLength(1);
  expect(shirtBlocks[0]?.text).toContain("Color: Blue");
  expect(shirtBlocks[0]?.linkIds?.length).toBe(1);
  // Query-differentiated thumbnails keep distinct image entries and sources.
  expect(bundle.evidenceDoc?.images).toHaveLength(3);
  expect(Object.values(bundle.evidenceImageSources ?? {}).sort()).toEqual([
    "https://cdn.shop.example/press.jpg",
    "https://cdn.shop.example/thumb.jpg?color=blue",
    "https://cdn.shop.example/thumb.jpg?color=red",
  ]);

  // Probe mode still reports hasItemRow without a printed total, while address-only lists do not.
  const probe = await page.evaluate(compactPageBundle, {
    text: 0,
    recipeHtml: 0,
    mode: "probe" as const,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(probe.hasItemRow).toBe(true);

  await page.evaluate(() => {
    document.querySelector("main")!.innerHTML = `
      <h1>Order #SYN-884210</h1>
      <ul><li>123 Main St</li><li>Arrives Tuesday</li></ul>
    `;
  });
  const addressProbe = await page.evaluate(compactPageBundle, {
    text: 0,
    recipeHtml: 0,
    mode: "probe" as const,
    jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
  });
  expect(addressProbe.hasItemRow).toBe(false);
});

test("the sole toolbar popup can reload itself without ignoring another view", () => {
  const url = "chrome-extension://fixture/options.html";
  const popup = { contextType: "POPUP", documentId: "popup", documentUrl: url };
  const panel = {
    contextType: "SIDE_PANEL",
    documentId: "panel",
    documentUrl: url + "?surface=sidepanel",
  };
  expect(hasBlockingUpdateView([], undefined)).toBe(false);
  expect(hasBlockingUpdateView([popup])).toBe(true);
  expect(hasBlockingUpdateView([popup], { url })).toBe(false);
  expect(
    hasBlockingUpdateView([popup], { url, tab: { id: 2, active: true } }),
  ).toBe(true);
  expect(hasBlockingUpdateView([popup], { url, documentId: "other" })).toBe(
    true,
  );
  expect(hasBlockingUpdateView([popup], { url: panel.documentUrl })).toBe(true);
  expect(hasBlockingUpdateView([panel], { url: panel.documentUrl })).toBe(true);
  expect(hasBlockingUpdateView([panel], { documentId: "panel" })).toBe(false);
  expect(hasBlockingUpdateView([popup, panel], { url })).toBe(true);
  expect(hasBlockingUpdateView([popup, popup], { url })).toBe(true);
});

test("passive pending Pi order clip is not marked known or saved, deduplicates while running or completed, and retries after failure or cancellation", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.close();

    const makeRun = (
      code: string,
      status: BrowserRunStatusOut["status"] = "running",
    ): BrowserRunStatusOut => {
      const runShortcode = code as BrowserRunStatusOut["runShortcode"];
      const entry: BrowserRunStatusOut = {
        runShortcode,
        status,
        stage: status === "running" ? "Reading order evidence" : status,
        summary: null,
        steps: [],
        pendingIntervention: null,
        runUrl: `/runs/${runShortcode}`,
      };
      harness.mock.runStatuses.set(runShortcode, entry);
      harness.mock.clipAnswers.push({
        stage: "captured",
        entity: null,
        runShortcode,
        preview: { summary: "Evidence accepted for Pi." },
      });
      return entry;
    };

    const run1 = makeRun("RUN-SYN6A");
    const page = await visit(harness, ORDER_URL);
    await expect.poll(() => passiveClips(harness).length).toBe(1);

    // Passive acknowledgement never marks the tab known or writes a saved activity row.
    expect(await badgeText(harness, page)).toBe("");
    expect(await storedActivity(harness)).toHaveLength(0);
    const sessionAfterEnqueue = await harness.worker.evaluate(() =>
      chrome.storage.session.get(["passiveSent", "activeRuns"]),
    );
    expect(sessionAfterEnqueue["passiveSent"] ?? {}).toEqual({});
    expect(sessionAfterEnqueue["activeRuns"]).toEqual([
      expect.objectContaining({ runShortcode: "RUN-SYN6A" }),
    ]);

    // No background polling while idle.
    await quiet();
    expect(harness.mock.callsTo("runs/RUN-SYN6A")).toHaveLength(0);

    // Revisit while still running: single pre-read check suppresses duplicate clip.
    await page.reload();
    await quiet();
    expect(passiveClips(harness)).toHaveLength(1);
    expect(harness.mock.callsTo("runs/RUN-SYN6A")).toHaveLength(1);
    expect(await badgeText(harness, page)).toBe("");

    // After failure, revisiting retries passively.
    run1.status = "failed";
    run1.stage = "failed";
    const run2 = makeRun("RUN-SYN6B");
    await page.reload();
    await expect.poll(() => passiveClips(harness).length).toBe(2);
    expect(await badgeText(harness, page)).toBe("");
    expect(await storedActivity(harness)).toHaveLength(0);

    // After cancellation, revisiting retries passively again.
    run2.status = "cancelled";
    run2.stage = "cancelled";
    const run3 = makeRun("RUN-SYN6C");
    await page.reload();
    await expect.poll(() => passiveClips(harness).length).toBe(3);

    // After completion, revisiting records terminal dedup and sends no more clips or status reads.
    run3.status = "completed";
    run3.stage = "completed";
    await page.reload();
    await quiet();
    expect(passiveClips(harness)).toHaveLength(3);
    expect(harness.mock.callsTo("runs/RUN-SYN6C")).toHaveLength(1);
    const passiveSent = await harness.worker.evaluate(
      async () => (await chrome.storage.session.get("passiveSent")).passiveSent,
    );
    expect(
      Object.keys((passiveSent as Record<string, number>) ?? {}),
    ).toHaveLength(1);

    // Next revisit hits terminal dedup locally with zero extra run-status reads.
    await page.reload();
    await quiet();
    expect(passiveClips(harness)).toHaveLength(3);
    expect(harness.mock.callsTo("runs/RUN-SYN6C")).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});
