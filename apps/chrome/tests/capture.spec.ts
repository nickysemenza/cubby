import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  knownIndexHash,
  normalizeKnownUrl,
} from "@cubby/schemas/values/browser-domains";
import { expect, test } from "@playwright/test";

import { hasBlockingUpdateView } from "../src/updater.ts";

import {
  ACCOUNT,
  connect,
  dist,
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
} from "./harness.ts";
import { purchaseShortcodeFor } from "./mock-cubby.ts";

/**
 * Passive order capture on any non-denied HTTPS store, offline knownIndex
 * badges, and the switches that stop capture. Every page is synthetic.
 */

test("the manifest asks for the companion's permissions and capture stays generic outside evidence and enrollment", async () => {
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
    "pageCapture",
    "sidePanel",
  ]);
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
    // `amazonaws.com` is a shared hosting platform in browser-domains, not a store.
    expect(source, file).not.toMatch(/whole ?foods|capture\/retailer/iu);
    // Old enrollment readers remain confined to the evidence modules.
    if (!["background-evidence.js", "browser-evidence.js"].includes(file))
      expect(source, file).not.toMatch(/amazon(?!aws\.com)/iu);
    // Types only: no shared module is loaded at run time.
    expect(source, file).not.toMatch(/\bfrom\s*["']@cubby\//u);
  }
});

test("without Chrome host access, a connected extension reads no store page and offers the grant", async () => {
  const harness = await launch("restricted");
  try {
    const options = await connect(harness);
    await expect(options.locator("#access-list")).toContainText(
      "Chrome needs site access so Cubby can read pages and run investigations.",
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

test("any non-denied store's order page is sent once with its order number, locator, fingerprint and lines; a revisit is deduplicated and an in-page route change is captured", async () => {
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
      lineEvidence: [
        {
          title: "Synthetic Mug",
          variant: "Large / Blue",
          quantity: 2,
          amount: 24,
          sku: "SYN-MUG-L",
          productUrl: `${ACCOUNT}/products/synthetic-mug?variant=40001`,
          imageUrl: "https://cdn.shop.example/files/mug.png",
          stagedMediaKey: expect.stringMatching(/^IMG-/u),
        },
        {
          title: "Synthetic Tea Tin",
          quantity: 1,
          amount: 8.5,
          productUrl: `${ACCOUNT}/products/synthetic-tea`,
          imageUrl: "https://cdn.shop.example/files/tea.png",
          stagedMediaKey: expect.stringMatching(/^IMG-/u),
        },
      ],
    });
    const sent = JSON.stringify(clip);
    for (const leaked of ["SECRET", "SIGNED", "utm_source"])
      expect(sent).not.toContain(leaked);
    // The receipt text keeps its tracking number, but it is never mistaken
    // for the order number.
    expect(clip!.orderId).not.toMatch(/^1Z|^\d{20,}$/u);
    // Each line's own thumbnail was staged from its full URL.
    for (const line of clip!.lineEvidence ?? [])
      expect(
        harness.mock.uploads.get(line.stagedMediaKey!)?.bytes,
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

test("denying a store, the local pause, or disconnecting stops collection", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    harness.mock.setConfig((config) => {
      config.settings.deniedDomains = ["shop.example"];
      config.effectiveDeniedDomains = ["blocked.example", "shop.example"];
    });
    await options.reload();
    await expect(options.locator("#connection-status")).toHaveText("Connected");
    await visit(harness, ORDER_URL);
    await quiet();
    expect(harness.mock.clips).toHaveLength(0);

    harness.mock.setConfig((config) => {
      config.settings.deniedDomains = [];
      config.effectiveDeniedDomains = ["blocked.example"];
    });
    await options.bringToFront();
    await options.reload();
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
    await expect(options.locator("#result")).toHaveText(
      "Paused. Nothing on this browser is read or sent.",
    );
    await options.getByLabel("Pause this browser").uncheck();
    // Un-pausing reads the order page already open.
    await expect.poll(() => passiveClips(harness).length).toBe(1);

    await options.locator("#settings > summary").click();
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

test("an origin for a Cubby this build was not configured for is refused", async () => {
  const harness = await launch("consented");
  try {
    const options = await openOptions(harness);
    await options.locator("#settings > summary").click();
    await options.locator("#dev-origin-input").fill("https://cubby.example");
    await options.getByRole("button", { name: "Use server" }).click();
    await expect(options.locator("#connect-error")).toHaveText(
      "That Cubby origin is not allowed by this build.",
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
                    <a href="/products/kettle?variant=black">Synthetic Kettle</a>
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

    await visit(harness, spaUrl);
    await expect
      .poll(() => passiveClips(harness).length, { timeout: 10_000 })
      .toBe(1);
    const [clip] = passiveClips(harness);
    expect(clip!.orderId).toBe("SYN-701234");
    expect(clip!.lineEvidence?.map((line) => line.title)).toEqual([
      "Synthetic Kettle",
      "Synthetic Mug",
    ]);
    expect(clip!.evidenceDoc).toBeDefined();
    expect(
      clip!.evidenceDoc!.blocks.some(
        (block) =>
          block.text.includes("Synthetic Mug") && block.collapsed === true,
      ),
    ).toBe(true);
    expect(clip!.evidenceDoc!.links.map((link) => link.href)).toEqual([
      `${ACCOUNT}/products/kettle?variant=black`,
      `${ACCOUNT}/products/mug?variant=blue`,
    ]);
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
  } finally {
    await harness.cleanup();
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
