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
  orderUrl,
  ORDER_URL,
  ORDERS,
  passiveClips,
  popupFor,
  quiet,
  root,
  SECOND_ORDER,
  THIRD_ORDER,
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
    expect(
      clip!.evidenceDoc!.blocks.map((block) => block.text).join("\n"),
    ).toContain("1Z999AA10123456784");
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
    await visit(harness, orderUrl(SECOND_ORDER));
    await expect(options.locator("#connection-status")).toContainText(
      "Disabled: This capture key was revoked.",
    );
    expect(harness.mock.clips).toHaveLength(1);
    // Stopped for good: later visits send nothing until a new code.
    const calls = harness.mock.calls.length;
    await visit(harness, orderUrl(THIRD_ORDER));
    await quiet();
    expect(harness.mock.calls).toHaveLength(calls);
  } finally {
    await harness.cleanup();
  }
});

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
    await visit(harness, orderUrl(SECOND_ORDER));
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
    await expect
      .poll(() => harness.mock.callsTo("commands/next").length)
      .toBe(1);
    const callsBefore = harness.mock.calls.length;
    const opened: string[] = [];
    harness.context.on("page", (page) => opened.push(page.url()));
    await visit(harness, LIST_URL);
    await quiet(3_000);
    expect(harness.mock.clips).toHaveLength(0);
    const unexpectedCalls = harness.mock.calls
      .slice(callsBefore)
      .filter((call) => {
        if (call.path !== "/api/capture/commands/next") return true;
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
        return false;
      });
    expect(unexpectedCalls).toEqual([]);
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
    const tab = await visit(
      harness,
      `${knownUrl}?utm_source=newsletter&ref=home`,
    );
    await expect.poll(() => badgeText(harness, tab)).toBe("✓");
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
    const { PNG } = await import("./mock-cubby.ts");
    const fetchedAssets: string[] = [];
    await harness.context.route(
      "https://cdn.shop.example/assets/**",
      async (route) => {
        if (route.request().serviceWorker())
          fetchedAssets.push(route.request().url());
        await route.fulfill({
          contentType: "image/png",
          body: PNG,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      },
    );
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
                <p>Order Total: $47.00</p>
                <div class="shipment-expanded">
                  <div class="order-item">
                    <a href="/products/kettle-10042?variant=black&context=grid">Synthetic Kettle</a>
                    <span>$20.00</span>
                  </div>
                </div>
                <div style="display:none">
                  <div class="order-item">
                    <a href="/products/private-1001">PRIVATE_UNCONTROLLED_ITEM</a>
                    <span>$12.00</span>
                  </div>
                </div>
                <button aria-expanded="false" aria-controls="shipment">Show shipment</button>
                <div id="shipment" class="shipment-collapsed" style="display:none">
                  <div class="order-item">
                    <img width="80" height="80" alt="Synthetic Mug" src="https://cdn.shop.example/assets/mug.png">
                    <img style="display:none" width="80" height="80" alt="Shipment display trap" src="https://cdn.shop.example/assets/shipment-trap-display.png">
                    <img style="visibility:hidden" width="80" height="80" alt="Shipment visibility trap" src="https://cdn.shop.example/assets/shipment-trap-visibility.png">
                    <img style="opacity:0" width="80" height="80" alt="Shipment opacity trap" src="https://cdn.shop.example/assets/shipment-trap-opacity.png">
                    <a href="/products/mug?variant=blue">Synthetic Mug<span style="display:none">PRIVATE_SHIPMENT_INLINE_DISPLAY</span></a>
                    <a style="display:none" href="/products/shipment-hidden-link">PRIVATE_SHIPMENT_LINK</a>
                    <span>$15.00</span>
                    <span style="visibility:hidden">PRIVATE_SHIPMENT_INLINE_VISIBILITY</span>
                    <span style="opacity:0">PRIVATE_SHIPMENT_INLINE_OPACITY</span>
                    <form><label>PRIVATE_SHIPMENT_LABEL</label><p>PRIVATE_SHIPMENT_FORM</p></form>
                    <aside><span>PRIVATE_SHIPMENT_CHROME</span></aside>
                  </div>
                  <div class="order-item" style="display:none">
                    <img width="80" height="80" alt="Shipment row trap" src="https://cdn.shop.example/assets/shipment-row-display.png">
                    <a href="/products/shipment-row-trap">PRIVATE_SHIPMENT_ROW_TRAP</a>
                    <span>$91.00</span>
                  </div>
                  <div class="order-item" style="visibility:hidden">
                    <a href="/products/shipment-vis-trap">PRIVATE_SHIPMENT_VIS_TRAP</a>
                    <span>$92.00</span>
                  </div>
                  <section inert>
                    <div class="order-item">
                      <a href="/products/shipment-inert-trap">PRIVATE_SHIPMENT_INERT_TRAP</a>
                      <span>$93.00</span>
                    </div>
                  </section>
                  <form>
                    <div class="order-item">
                      <a href="/products/shipment-form-trap">PRIVATE_SHIPMENT_FORM_TRAP</a>
                      <span>$94.00</span>
                    </div>
                  </form>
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
                  <p>Disclosed shipment note<span style="display:none">PRIVATE_PANEL_INLINE_DISPLAY</span><span style="visibility:hidden">PRIVATE_PANEL_INLINE_VISIBILITY</span><span style="opacity:0">PRIVATE_PANEL_INLINE_OPACITY</span></p>
                  <div class="order-item" style="display:none">
                    <img width="80" height="80" alt="Panel display photo" src="https://cdn.shop.example/assets/panel-trap-display.png">
                    <a href="/products/panel-hidden-trap">PRIVATE_PANEL_PRICED_TRAP</a>
                    <span>$81.00</span>
                  </div>
                  <div class="order-item" style="visibility:hidden">
                    <img width="80" height="80" alt="Panel vis photo" src="https://cdn.shop.example/assets/panel-trap-visibility.png">
                    <a href="/products/panel-vis-trap">PRIVATE_PANEL_VIS_TRAP</a>
                    <span>$82.00</span>
                  </div>
                  <div class="order-item" style="opacity:0">
                    <img width="80" height="80" alt="Panel op photo" src="https://cdn.shop.example/assets/panel-trap-opacity.png">
                    <a href="/products/panel-op-trap">PRIVATE_PANEL_OP_TRAP</a>
                    <span>$83.00</span>
                  </div>
                  <section inert>
                    <div class="order-item">
                      <img width="80" height="80" alt="Panel inert photo" src="https://cdn.shop.example/assets/panel-trap-inert.png">
                      <a href="/products/panel-inert-trap">PRIVATE_PANEL_INERT_TRAP</a>
                      <span>$84.00</span>
                    </div>
                  </section>
                  <form>
                    <label>PRIVATE_PANEL_LABEL</label>
                    <div class="order-item">
                      <a href="/products/panel-form-trap">PRIVATE_PANEL_FORM_TRAP</a>
                      <span>$85.00</span>
                    </div>
                  </form>
                  <footer><span>PRIVATE_PANEL_CHROME</span></footer>
                </div>
                <details>
                  <summary>Gift box items</summary>
                  <div class="order-item">
                    <img width="80" height="80" alt="Synthetic Saucer" src="https://cdn.shop.example/assets/saucer.png">
                    <img style="visibility:hidden" width="80" height="80" alt="Details card vis photo" src="https://cdn.shop.example/assets/details-card-vis.png">
                    <a href="/products/saucer-2001">Synthetic Saucer<span style="display:none">PRIVATE_DETAILS_INLINE</span></a>
                    <a style="display:none" href="/products/details-hidden-link">PRIVATE_DETAILS_LINK</a>
                    <span>$12.00</span>
                    <aside><span>PRIVATE_DETAILS_CARD_CHROME</span></aside>
                  </div>
                  <div class="order-item" style="display:none">
                    <img width="80" height="80" alt="Details display photo" src="https://cdn.shop.example/assets/details-trap-display.png">
                    <a href="/products/details-display-trap">PRIVATE_DETAILS_DISPLAY_TRAP</a>
                    <span>$71.00</span>
                  </div>
                  <div class="order-item" style="visibility:hidden">
                    <a href="/products/details-vis-trap">PRIVATE_DETAILS_VIS_TRAP</a>
                    <span>$72.00</span>
                  </div>
                  <div class="order-item" style="content-visibility:hidden">
                    <a href="/products/details-cv-trap">PRIVATE_DETAILS_CV_TRAP</a>
                    <span>$73.00</span>
                  </div>
                  <section inert>
                    <div class="order-item">
                      <img width="80" height="80" alt="Details inert photo" src="https://cdn.shop.example/assets/details-trap-inert.png">
                      <a href="/products/details-inert-trap">PRIVATE_DETAILS_INERT_TRAP</a>
                      <span>$74.00</span>
                    </div>
                  </section>
                  <form>
                    <label>PRIVATE_DETAILS_LABEL</label>
                    <div class="order-item">
                      <a href="/products/details-form-trap">PRIVATE_DETAILS_FORM_TRAP</a>
                      <span>$75.00</span>
                    </div>
                  </form>
                  <details>
                    <summary>Nested details</summary>
                    <div class="order-item">
                      <a href="/products/details-nested-trap">PRIVATE_DETAILS_NESTED_TRAP</a>
                      <span>$76.00</span>
                    </div>
                  </details>
                </details>
                <details style="display:none">
                  <summary>Hidden details</summary>
                  <div class="order-item">
                    <img width="80" height="80" alt="Hidden details photo" src="https://cdn.shop.example/assets/hidden-details-trap.png">
                    <a href="/products/hidden-details-trap">PRIVATE_HIDDEN_DETAILS_TRAP</a>
                    <span>$61.00</span>
                  </div>
                </details>
                <details open>
                  <summary>Visible note</summary>
                  <p>Open shipment note</p>
                  <div style="display:none">
                    <p>PRIVATE_OPEN_DETAILS_HIDDEN</p>
                    <div class="order-item">
                      <a href="/products/open-details-trap">PRIVATE_OPEN_DETAILS_TRAP</a>
                      <span>$62.00</span>
                    </div>
                  </div>
                </details>
                <button style="opacity:0" aria-expanded="false" aria-controls="hidden-toggle-panel">
                  Hidden toggle
                </button>
                <div id="hidden-toggle-panel" style="display:none">
                  <p>PRIVATE_HIDDEN_TOGGLE_TEXT</p>
                  <div class="order-item">
                    <img width="80" height="80" alt="Hidden toggle photo" src="https://cdn.shop.example/assets/hidden-toggle-trap.png">
                    <a href="/products/hidden-toggle-trap">PRIVATE_HIDDEN_TOGGLE_TRAP</a>
                    <span>$63.00</span>
                  </div>
                </div>
                <button aria-expanded="false" aria-controls="hidden-ancestor-panel">
                  Hidden ancestor toggle
                </button>
                <div style="display:none">
                  <div id="hidden-ancestor-panel" style="display:none">
                    <div class="order-item">
                      <img width="80" height="80" alt="Hidden ancestor photo" src="https://cdn.shop.example/assets/hidden-ancestor-trap.png">
                      <a href="/products/hidden-ancestor-trap">PRIVATE_HIDDEN_ANCESTOR_TRAP</a>
                      <span>$64.00</span>
                    </div>
                  </div>
                </div>
                <button disabled aria-expanded="false" aria-controls="disabled-toggle-panel">
                  Disabled toggle
                </button>
                <div id="disabled-toggle-panel" style="display:none">
                  <div class="order-item">
                    <img width="80" height="80" alt="Disabled toggle photo" src="https://cdn.shop.example/assets/disabled-toggle-trap.png">
                    <a href="/products/disabled-toggle-trap">PRIVATE_DISABLED_TOGGLE_TRAP</a>
                    <span>$65.00</span>
                  </div>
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
    expect(JSON.stringify(clip)).not.toMatch(
      /PRIVATE_UNCONTROLLED_ITEM|private-1001/u,
    );
    const kettleHref = `${ACCOUNT}/products/kettle-10042?variant=black`;
    const mugHref = `${ACCOUNT}/products/mug?variant=blue`;
    const saucerHref = `${ACCOUNT}/products/saucer-2001`;
    expect(clip!.orderId).toBe("SYN-701234");
    expect(clip!).not.toHaveProperty("lineEvidence");
    expect(clip!.evidenceDoc).toBeDefined();
    const kettleLink = clip!.evidenceDoc!.links.find(
      (link) => link.href === kettleHref,
    );
    expect(kettleLink).toMatchObject({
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
    const saucerBlock = clip!.evidenceDoc!.blocks.find(
      (block) =>
        block.text.includes("Synthetic Saucer") && block.collapsed === true,
    );
    expect(saucerBlock).toBeDefined();
    const promoHref = `${ACCOUNT}/products/promo`;
    expect(clip!.evidenceDoc!.links.map((link) => link.href)).toEqual([
      kettleHref,
      mugHref,
      saucerHref,
      promoHref,
    ]);
    expect(clip!.evidenceDoc!.images).toEqual([
      expect.objectContaining({
        url: "https://cdn.shop.example/assets/mug.png",
        stagedMediaKey: expect.stringMatching(/^IMG-/u),
      }),
      expect.objectContaining({
        url: "https://cdn.shop.example/assets/saucer.png",
        stagedMediaKey: expect.stringMatching(/^IMG-/u),
      }),
    ]);
    expect(harness.mock.uploads.size).toBe(2);
    expect(
      clip!.evidenceDoc!.blocks.some(
        (block) =>
          block.text.includes("Disclosed shipment note") &&
          block.collapsed === true,
      ),
    ).toBe(true);
    // Visible section headings stay ahead of their cards in DOM order for Pi.
    const recHeadingIndex = clip!.evidenceDoc!.blocks.findIndex((block) =>
      block.text.includes("Customers also bought"),
    );
    const promoBlockIndex = clip!.evidenceDoc!.blocks.findIndex((block) =>
      block.text.includes("Promo Recommendation"),
    );
    expect(recHeadingIndex).toBeGreaterThan(-1);
    expect(promoBlockIndex).toBeGreaterThan(recHeadingIndex);
    const serializedClip = JSON.stringify(clip);
    expect(serializedClip).not.toContain("PRIVATE_");
    for (const secret of [
      "Hidden Promo Item",
      "Flat Hidden Promo",
      "HIDDEN_LI_SECRET",
      "PRIVATE_SHIPMENT_LABEL",
      "PRIVATE_SHIPMENT_FORM",
      "PRIVATE_SHIPMENT_CHROME",
      "PRIVATE_SHIPMENT_ROW_TRAP",
      "PRIVATE_SHIPMENT_VIS_TRAP",
      "PRIVATE_SHIPMENT_INERT_TRAP",
      "PRIVATE_SHIPMENT_FORM_TRAP",
      "PRIVATE_PANEL_INLINE_DISPLAY",
      "PRIVATE_PANEL_INLINE_VISIBILITY",
      "PRIVATE_PANEL_INLINE_OPACITY",
      "PRIVATE_PANEL_PRICED_TRAP",
      "PRIVATE_PANEL_VIS_TRAP",
      "PRIVATE_PANEL_OP_TRAP",
      "PRIVATE_PANEL_INERT_TRAP",
      "PRIVATE_PANEL_LABEL",
      "PRIVATE_PANEL_FORM_TRAP",
      "PRIVATE_PANEL_CHROME",
      "PRIVATE_DETAILS_INLINE",
      "PRIVATE_DETAILS_LINK",
      "PRIVATE_DETAILS_CARD_CHROME",
      "PRIVATE_DETAILS_DISPLAY_TRAP",
      "PRIVATE_DETAILS_VIS_TRAP",
      "PRIVATE_DETAILS_CV_TRAP",
      "PRIVATE_DETAILS_INERT_TRAP",
      "PRIVATE_DETAILS_LABEL",
      "PRIVATE_DETAILS_FORM_TRAP",
      "PRIVATE_DETAILS_NESTED_TRAP",
      "PRIVATE_HIDDEN_DETAILS_TRAP",
      "PRIVATE_OPEN_DETAILS_HIDDEN",
      "PRIVATE_OPEN_DETAILS_TRAP",
      "PRIVATE_HIDDEN_TOGGLE_TEXT",
      "PRIVATE_HIDDEN_TOGGLE_TRAP",
      "PRIVATE_HIDDEN_ANCESTOR_TRAP",
      "PRIVATE_DISABLED_TOGGLE_TRAP",
      "shipment-trap-display.png",
      "shipment-trap-visibility.png",
      "shipment-trap-opacity.png",
      "shipment-row-display.png",
      "panel-trap-display.png",
      "panel-trap-visibility.png",
      "panel-trap-opacity.png",
      "panel-trap-inert.png",
      "details-card-vis.png",
      "details-trap-display.png",
      "details-trap-inert.png",
      "hidden-details-trap.png",
      "hidden-toggle-trap.png",
      "hidden-ancestor-trap.png",
      "disabled-toggle-trap.png",
    ]) {
      expect(serializedClip, secret).not.toContain(secret);
    }

    // Navigation still rejects links that drop non-tracking query parameters.
    const bundle = await page.evaluate(compactPageBundle, {
      text: 24_000,
      recipeHtml: 0,
      mode: "evidence" as const,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
    const serializedBundle = JSON.stringify(bundle);
    expect(serializedBundle).not.toMatch(/PRIVATE_|trap|HIDDEN_LI_SECRET/u);
    expect(Object.values(bundle.evidenceImageSources ?? {}).sort()).toEqual([
      "https://cdn.shop.example/assets/mug.png",
      "https://cdn.shop.example/assets/saucer.png",
    ]);
    expect(
      bundle.links.some((link) => link.href.includes("/products/kettle-10042")),
    ).toBe(false);
    for (const link of bundle.links) {
      expect(link.href).not.toContain("context=");
    }
    expect(fetchedAssets.toSorted()).toEqual([
      "https://cdn.shop.example/assets/mug.png",
      "https://cdn.shop.example/assets/saucer.png",
    ]);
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
          <div class="order-item" id="unknown-param">
            <a href="/products/kettle-extra?variant=black&tab=specs">Unknown Param Kettle</a>
            <span>$18.50</span>
          </div>
          <div class="order-item" id="digit-display">
            <a href="/products/kettle-digit?view=12345">Digit View Kettle</a>
            <span>$18.75</span>
          </div>
          <div class="order-item" id="listing-only">
            <a href="/products?view=compact">Generic Listing View</a>
            <span>$14.50</span>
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
          <div class="order-item" id="display-collide-a">
            <a href="/p/7000123?context=grid">Display Collide A</a>
            <span>$13.00</span>
          </div>
          <div class="order-item" id="display-collide-b">
            <a href="/p/7000123?context=list">Display Collide B</a>
            <span>$13.50</span>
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
  // Display/tracking metadata links are recovered in evidenceDoc without SKU
  // guesses or sending extra query data, while navigation still rejects them.
  expect(hrefs).toContain(`${ACCOUNT}/gp/product/SYN0001234`);
  expect(hrefs).toContain(`${ACCOUNT}/products/kettle?variant=black`);
  expect(hrefs).toContain(`${ACCOUNT}/products/linen-shirt-20045`);
  expect(hrefs).toContain(`${ACCOUNT}/products/board-30099`);
  expect(hrefs).toContain(`${ACCOUNT}/p/stainless_steel_water_bottle_32oz`);
  expect(hrefs).toContain(`${ACCOUNT}/product/organicstrawberries1lb.html`);
  expect(hrefs).toContain(`${ACCOUNT}/products/french-press`);
  expect(
    bundle.links.some(
      (link) =>
        link.href.includes("/gp/product/SYN0001234") ||
        link.href.includes("/products/kettle"),
    ),
  ).toBe(false);
  for (const link of links) {
    expect(link.href).not.toMatch(/storefrontMode|view=|context=|ref_=/iu);
  }
  // Monotonic link IDs: flanking cards around removed collisions never duplicate IDs.
  const linkIds = links.map((link) => link.id);
  expect(new Set(linkIds).size).toBe(linkIds.length);
  const bravoLink = links.find((l) =>
    l.href.endsWith("/p/stainless_steel_water_bottle_32oz"),
  );
  const deltaLink = links.find((l) =>
    l.href.endsWith("/product/organicstrawberries1lb.html"),
  );
  const bravoBlock = (bundle.evidenceDoc?.blocks ?? []).find((b) =>
    b.text.includes("Bravo Water Bottle"),
  );
  const deltaBlock = (bundle.evidenceDoc?.blocks ?? []).find((b) =>
    b.text.includes("Delta Strawberries"),
  );
  expect(bravoBlock?.linkIds).toEqual([bravoLink!.id]);
  expect(deltaBlock?.linkIds).toEqual([deltaLink!.id]);
  // Query-only, path+itemId, spaced variant, unknown extra param, numeric
  // display param, single-segment listing view, and all colliding URLs
  // (including clean vs lossy /p/8000123 and display-metadata collisions) are rejected.
  for (const rejected of [
    "/products/item",
    "/p/1000123",
    "/products/cup-10042",
    "/products/kettle-extra",
    "/products/kettle-digit",
    "/p/9000123",
    "/p/8000123",
    "/p/7000123",
  ]) {
    expect(
      hrefs.some((href) => href.includes(rejected)),
      rejected,
    ).toBe(false);
  }
  expect(hrefs).not.toContain(`${ACCOUNT}/products`);
  for (const label of [
    "Clean Collide A",
    "Clean Collide B",
    "Display Collide A",
    "Display Collide B",
  ]) {
    const block = (bundle.evidenceDoc?.blocks ?? []).find((b) =>
      b.text.includes(label),
    );
    expect(block, label).toBeDefined();
    expect(block!.linkIds, label).toBeUndefined();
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

test("evidenceDoc preserves ordered structural DOM provenance, nested controls, and strict passive admission", async ({
  page,
}) => {
  const url = `${ACCOUNT}/orders/SYN-991042`;
  await page.route(url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html",
      body: `<!doctype html><html><head><meta charset="utf-8"><title>Order #SYN-991042</title></head><body>
        <main>
          <h1>Order #SYN-991042</h1>
          <div style="display:flex;flex-direction:row;gap:12px">
            <div>Ceramic Teapot</div>
            <div>Qty 1</div>
            <div>¥3,200</div>
          </div>
          <a href="/catalog/matcha-tin">
            <img src="https://cdn.shop.example/matcha.png" width="80" height="80" alt="Matcha Tin" />
            <span>Matcha Tin · CHF 18.50</span>
          </a>
          <div class="plain-card">
            <a href="/catalog/sample-pack">Free Sample Pack</a>
            <span>Included</span>
            <button type="button">Buy again</button>
            <a href="/orders/SYN-991042/return" role="button">Return item</a>
            <a href="/orders/SYN-991042/cancel">Cancel this order</a>
            <a href="/orders/SYN-991042/reorder">Buy it again</a>
            <a href="/account/sign-out">Sign out of account</a>
            <a href="/orders/SYN-991042/invoice.pdf">View invoice PDF</a>
            <a href="/catalog/click-trap" onclick="return false">Click Trap</a>
            <a href="/catalog/title-trap" title="Cancel order">Title Trap</a>
            <a href="/catalog/disabled-item" aria-disabled="true">Disabled</a>
            <a href="/orders/SYN-991042/invoice.pdf" download>Invoice PDF</a>
            <div inert><a href="/catalog/inert-secret">PRIVATE_INERT</a> $99.00</div>
            <div style="opacity:0"><a href="/catalog/opacity-secret">PRIVATE_OPACITY</a> $98.00</div>
            <div style="visibility:hidden"><a href="/catalog/vis-secret">PRIVATE_VISIBILITY</a> $97.00</div>
          </div>
          <details>
            <summary>Shipment two</summary>
            <div>
              <a href="/catalog/whisk-9">Bamboo Whisk</a>
              <span>Included</span>
            </div>
          </details>
          <button aria-expanded="false" aria-controls="folded-panel">More items</button>
          <div id="folded-panel" style="display:none">
            <div>
              <img src="https://cdn.shop.example/tray.png" width="80" height="80" alt="Cedar Tray" />
              <a href="/catalog/cedar-tray">Cedar Tray</a>
              <span>$14.00</span>
            </div>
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
  const blocks = bundle.evidenceDoc?.blocks ?? [];
  const texts = blocks.map((b) => b.text);
  // Ordered DOM provenance across horizontal flex rows, card-wrapping links,
  // unpriced items, and mounted disclosures without duplicating hidden nodes.
  const teapotIdx = texts.findIndex((t) => t.includes("Ceramic Teapot"));
  const matchaIdx = texts.findIndex((t) => t.includes("Matcha Tin"));
  const sampleIdx = texts.findIndex((t) => t.includes("Free Sample Pack"));
  const whiskIdx = texts.findIndex((t) => t.includes("Bamboo Whisk"));
  const trayIdx = texts.findIndex((t) => t.includes("Cedar Tray"));
  expect(teapotIdx).toBeGreaterThan(-1);
  expect(matchaIdx).toBeGreaterThan(teapotIdx);
  expect(sampleIdx).toBeGreaterThan(matchaIdx);
  expect(whiskIdx).toBeGreaterThan(sampleIdx);
  expect(trayIdx).toBeGreaterThan(whiskIdx);
  expect(texts.filter((t) => t.includes("Bamboo Whisk"))).toHaveLength(1);
  expect(texts.filter((t) => t.includes("Cedar Tray"))).toHaveLength(1);
  expect(blocks[whiskIdx]?.collapsed).toBe(true);
  expect(blocks[trayIdx]?.collapsed).toBe(true);
  expect(blocks[teapotIdx]?.text).toContain("¥3,200");
  // Nested controls and hidden visibility traps never leak into text or links.
  expect(blocks[sampleIdx]?.text).not.toContain("Buy again");
  const serialized = JSON.stringify({
    doc: bundle.evidenceDoc,
    sources: bundle.evidenceImageSources,
  });
  for (const secret of [
    "PRIVATE_INERT",
    "PRIVATE_OPACITY",
    "PRIVATE_VISIBILITY",
    "inert-secret",
    "opacity-secret",
    "vis-secret",
    "disabled-item",
    "invoice.pdf",
    "/return",
    "/cancel",
    "/reorder",
    "/sign-out",
    "click-trap",
    "title-trap",
  ]) {
    expect(serialized, secret).not.toContain(secret);
  }
  expect(bundle.evidenceDoc?.links.map((l) => l.href)).toEqual([
    `${ACCOUNT}/catalog/matcha-tin`,
    `${ACCOUNT}/catalog/sample-pack`,
    `${ACCOUNT}/catalog/whisk-9`,
    `${ACCOUNT}/catalog/cedar-tray`,
  ]);
  expect(bundle.evidenceDoc?.images.map((i) => i.url)).toEqual([
    "https://cdn.shop.example/matcha.png",
    "https://cdn.shop.example/tray.png",
  ]);
  expect(bundle.hasItemRow).toBe(true);

  // Passive admission is never broadened by recommendation sections, summary
  // rows, cart <select> rows, site headers, disclosures, or links/prose mentioning amounts.
  await page.evaluate(() => {
    document.body.innerHTML = `
      <header><a href="/cart">Bag $42.50</a><div>Orders over $50.00 ship free</div></header>
      <main>
        <h1>Order #SYN-991042</h1>
        <p>Placed December 20, 2026</p>
        <div>Your order of $42.50 is being prepared.</div>
        <a href="/promo/free-shipping">Save $10.00 on your next order</a>
        <div><a href="/account/billing-faq">Billing question about $42.50</a></div>
        <article>Your $42.50 order is being packed.</article>
        <details>
          <summary>Shipping rates</summary>
          <p>Orders over $50.00 qualify for express delivery.</p>
        </details>
        <table>
          <tr><td>Order Subtotal</td><td>$40.00</td></tr>
          <tr><td>Subtotal</td><td>$40.00</td></tr>
          <tr><td>Shipping</td><td>$2.50</td></tr>
        </table>
        <ul>
          <li><span>Cart Mug</span><span>$12.00</span><select><option>1</option></select></li>
        </ul>
        <section>
          <h2>Customers also bought</h2>
          <div><a href="/catalog/promo-mug">Promo Mug</a><span>$19.00</span></div>
        </section>
        <ul>
          <li><a href="/catalog/rec-mug?MERCH=REC">Recommended Mug</a><span>$19.00</span></li>
        </ul>
        <div><a href="/catalog/rec-mug-2?ref=pd_recs_123">Recommended Mug Two</a><span>$19.00</span></div>
      </main>
    `;
  });
  for (const mode of ["probe", "evidence"] as const) {
    const check = await page.evaluate(compactPageBundle, {
      text: mode === "probe" ? 0 : 24_000,
      recipeHtml: 0,
      mode,
      jsonLdSchema: { fields: {}, aliases: {}, implied: {} },
    });
    expect(check.hasItemRow, mode).toBe(false);
    if (mode === "evidence") {
      expect(check.evidenceDoc?.blocks.filter((b) => b.priced)).toEqual([]);
      // Pi still receives the visible DOM blocks in order.
      const recIdx = check.evidenceDoc!.blocks.findIndex((b) =>
        b.text.includes("Customers also bought"),
      );
      const promoIdx = check.evidenceDoc!.blocks.findIndex((b) =>
        b.text.includes("Promo Mug"),
      );
      expect(recIdx).toBeGreaterThan(-1);
      expect(promoIdx).toBeGreaterThan(recIdx);
    }
  }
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

    const resetSession = () =>
      harness.worker.evaluate(async () => {
        const session = chrome.storage.session;
        await session.remove(Object.keys(await session.get(null)));
      });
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

    await expect
      .poll(() =>
        harness.worker.evaluate(
          async () =>
            (await chrome.storage.session.get("activeRuns"))["activeRuns"],
        ),
      )
      .toEqual([expect.objectContaining({ runShortcode: "RUN-SYN6A" })]);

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

    // Losing Chrome session storage must leave the running receipt recoverable.
    await resetSession();
    await page.reload();
    await expect
      .poll(() => harness.mock.callsTo("runs/RUN-SYN6A").length)
      .toBe(1);
    expect(passiveClips(harness)).toHaveLength(1);
    expect(
      await harness.worker.evaluate(() =>
        chrome.storage.session.get("activeRuns"),
      ),
    ).toMatchObject({ activeRuns: [{ runShortcode: "RUN-SYN6A" }] });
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

    // The completed fingerprint also survives losing session storage.
    await resetSession();
    await page.reload();
    await quiet();
    expect(passiveClips(harness)).toHaveLength(3);
    expect(harness.mock.callsTo("runs/RUN-SYN6C")).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

for (const failure of [
  "recoverable Run",
  "marker only",
  "failed Run",
  "missing Run",
] as const) {
  test(`passive capture holds and reconciles an unresolved receipt (${failure})`, async () => {
    const harness = await launch("consented");
    try {
      const missingRun = failure === "missing Run";
      const loseRunReply =
        failure === "marker only" || failure === "failed Run";
      const hasSessionRun = failure === "failed Run" || missingRun;
      const options = await connect(harness);
      await options.close();
      const runShortcode = "RUN-SYN6A" as BrowserRunStatusOut["runShortcode"];
      harness.mock.clipAnswers.push({
        stage: "captured",
        entity: null,
        runShortcode,
      });
      harness.mock.runStatuses.set(runShortcode, {
        runShortcode,
        status: "running",
        stage: "Reading order evidence",
        summary: null,
        steps: [],
        pendingIntervention: null,
        runUrl: `/runs/${runShortcode}`,
      });
      await harness.worker.evaluate(
        ({ loseRunReply, hasSessionRun }) => {
          const session = chrome.storage.session;
          const setSession = session.set.bind(session);
          session.set = async (items) => {
            if (!hasSessionRun && "activeRuns" in items)
              throw new Error("Synthetic Run write failure");
            await setSession(items);
          };
          const local = chrome.storage.local;
          const setLocal = local.set.bind(local);
          if (loseRunReply) {
            local.set = async (items) => {
              if (
                Object.entries(items).some(
                  ([key, value]) =>
                    key.startsWith("passiveClip:") && value !== null,
                )
              ) {
                throw new Error("Synthetic backup write failure");
              }
              await setLocal(items);
            };
          }
          Object.assign(globalThis, {
            restoreRunWrites: () => {
              session.set = setSession;
              local.set = setLocal;
            },
          });
        },
        { loseRunReply, hasSessionRun },
      );
      const page = await visit(harness, ORDER_URL);
      await expect.poll(() => passiveClips(harness).length).toBe(1);
      await quiet();
      if (loseRunReply) expect(await badgeText(harness, page)).toBe("!");
      expect(
        await harness.worker.evaluate(() =>
          chrome.storage.session.get(["activeRuns", "passiveSent"]),
        ),
      ).toEqual(
        hasSessionRun
          ? { activeRuns: [expect.objectContaining({ runShortcode })] }
          : {},
      );

      await page.reload();
      await quiet();
      expect(passiveClips(harness)).toHaveLength(1);

      if (failure === "marker only") {
        await expect.poll(() => badgeText(harness, page)).toBe("!");
        const title = await harness.worker.evaluate(async (url) => {
          const [tab] = await chrome.tabs.query({ url });
          const action = chrome.action as typeof chrome.action & {
            getTitle(options: { tabId: number }): Promise<string>;
          };
          return action.getTitle({ tabId: tab!.id! });
        }, ORDER_URL);
        expect(title).toContain("Retry unconfirmed Cubby receipt");
      }
      await harness.worker.evaluate(() => {
        const worker = globalThis as typeof globalThis & {
          restoreRunWrites: () => void;
        };
        worker.restoreRunWrites();
      });
      const resultingRun = hasSessionRun
        ? ("RUN-SYN6B" as BrowserRunStatusOut["runShortcode"])
        : runShortcode;
      if (loseRunReply || missingRun) {
        const initialRun = harness.mock.runStatuses.get(runShortcode)!;
        if (failure === "failed Run") initialRun.status = "failed";
        if (missingRun) {
          harness.mock.runStatuses.delete(runShortcode);
          const previousChecks = harness.mock.callsTo(
            `runs/${runShortcode}`,
          ).length;
          await page.reload();
          await expect
            .poll(() => harness.mock.callsTo(`runs/${runShortcode}`).length)
            .toBe(previousChecks + 1);
          await expect.poll(() => badgeText(harness, page)).toBe("!");
          expect(passiveClips(harness)).toHaveLength(1);
        }
        if (hasSessionRun)
          harness.mock.runStatuses.set(resultingRun, {
            ...initialRun,
            status: "running",
            runShortcode: resultingRun,
            runUrl: `/runs/${resultingRun}`,
          });
        harness.mock.clipAnswers.push({
          stage: "captured",
          entity: null,
          runShortcode: resultingRun,
        });
        const retry = async () => {
          const dialog = page.waitForEvent("dialog", { timeout: 10_000 });
          await harness.worker.evaluate(async (pageUrl) => {
            const [tab] = await chrome.tabs.query({ url: pageUrl });
            const { onClicked } = chrome.contextMenus as unknown as {
              onClicked: { dispatch(info: object, tab: object): void };
            };
            onClicked.dispatch(
              { menuItemId: "cubby-retry-unconfirmed-receipt", pageUrl },
              tab!,
            );
          }, ORDER_URL);
          return dialog;
        };
        if (!hasSessionRun || missingRun) {
          const dismissed = await retry();
          expect(dismissed.message()).toContain(
            "checked Runs and Purchases in Cubby",
          );
          await dismissed.dismiss();
          await expect.poll(() => badgeText(harness, page)).toBe("!");
          expect(passiveClips(harness)).toHaveLength(1);
        }
        if (missingRun) {
          // Lose the browser session before any confirmed resend can occur.
          await harness.worker.evaluate(async () => {
            const session = chrome.storage.session;
            await session.remove(Object.keys(await session.get(null)));
          });
          await page.reload();
          await expect.poll(() => badgeText(harness, page)).toBe("!");
          expect(passiveClips(harness)).toHaveLength(1);
        }
        const confirmed = await retry();
        await confirmed.accept();
        await expect.poll(() => passiveClips(harness).length).toBe(2);
        expect(passiveClips(harness)[1]).toMatchObject({
          trigger: "passive",
          receiptFingerprint: passiveClips(harness)[0]?.receiptFingerprint,
        });
        await expect
          .poll(() =>
            harness.worker.evaluate(async (runShortcode) => {
              const stored = await chrome.storage.local.get(null);
              return Object.entries(stored).some(
                ([key, value]) =>
                  key.startsWith("passiveClip:") &&
                  (value as { runShortcode?: string } | null)?.runShortcode ===
                    runShortcode,
              );
            }, resultingRun),
          )
          .toBe(true);
        await expect.poll(() => badgeText(harness, page)).toBe("");
        await harness.worker.evaluate(async () => {
          const session = chrome.storage.session;
          await session.remove(Object.keys(await session.get(null)));
        });
      }
      await page.reload();
      await expect
        .poll(() => harness.mock.callsTo(`runs/${resultingRun}`).length)
        .toBe(1);
      expect(passiveClips(harness)).toHaveLength(
        loseRunReply || missingRun ? 2 : 1,
      );
      expect(
        await harness.worker.evaluate(() =>
          chrome.storage.session.get("activeRuns"),
        ),
      ).toMatchObject({
        activeRuns: [
          {
            runShortcode: resultingRun,
            passiveFingerprint: expect.any(String),
          },
        ],
      });
    } finally {
      await harness.cleanup();
    }
  });
}
