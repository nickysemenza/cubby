import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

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
  type Harness,
} from "./harness.ts";
import { purchaseShortcodeFor } from "./mock-cubby.ts";

/**
 * Passive order capture on any approved store, and the switches that stop
 * it. Every page is a synthetic Shopify-style customer account and Cubby is
 * the local mock.
 */

/** Approves the synthetic store, as "Remember" in the popup would. */
const approveShop = (harness: Harness) =>
  harness.mock.setConfig((config) => {
    config.approvedDomains = ["shop.example"];
    config.settings.approvedDomains = ["shop.example"];
  });

test("the manifest asks for the companion's permissions and the build carries no store-specific code", async () => {
  const manifest = JSON.parse(
    await readFile(join(root, "manifest.json"), "utf8"),
  ) as Record<string, unknown>;
  expect(manifest["version"]).toBe("0.14.0");
  expect(manifest["name"]).toBe("Cubby Capture");
  expect(manifest["permissions"]).toEqual([
    "storage",
    "scripting",
    "activeTab",
    "alarms",
    "tabGroups",
    "contextMenus",
    "nativeMessaging",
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
  expect(packageJson.version).toBe("0.14.0");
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
    expect(source, file).not.toMatch(
      /amazon(?!aws\.com)|whole ?foods|capture\/retailer/iu,
    );
    // Types only: no shared module is loaded at run time.
    expect(source, file).not.toMatch(/\bfrom\s*["']@cubby\//u);
  }
});

test("without Chrome host access, a connected extension reads no store page and offers the grant", async () => {
  const harness = await launch("restricted");
  try {
    approveShop(harness);
    const options = await connect(harness);
    await expect(options.locator("#access-list")).toContainText(
      "shop.example is approved in Cubby but Chrome can’t read it here.",
    );
    await expect(
      options.getByRole("button", { name: "Grant Chrome access" }),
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

test("an approved store's order page is sent once with its order number, locator, fingerprint and lines; a revisit is deduplicated and an in-page route change is captured", async () => {
  test.setTimeout(90_000);
  const harness = await launch("consented");
  try {
    const options = await connect(harness);

    // A store Cubby knows but the member never approved: nothing is read.
    await visit(harness, ORDER_URL);
    await quiet();
    expect(harness.mock.clips).toHaveLength(0);

    approveShop(harness);
    await options.reload();
    await expect(options.locator("#connection-status")).toHaveText("Connected");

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

test("a page naming two different orders is never captured passively", async () => {
  const harness = await launch("consented");
  try {
    approveShop(harness);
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
    approveShop(harness);
    const options = await connect(harness);
    await visit(harness, ORDER_URL);
    await expect.poll(() => harness.mock.clips.length).toBe(1);

    harness.mock.revoke();
    await visit(harness, orderUrlFor(SECOND_ORDER));
    await expect(options.locator("#connection-status")).toContainText(
      "Stopped: This capture key was revoked.",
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

test("Cubby turning a store off, the local pause, or disconnecting stops collection", async () => {
  const harness = await launch("consented");
  try {
    approveShop(harness);
    const options = await connect(harness);
    harness.mock.setConfig((config) => {
      config.settings.passiveOrderCapture = false;
    });
    await options.reload();
    await expect(options.locator("#connection-status")).toHaveText("Connected");
    await visit(harness, ORDER_URL);
    await quiet();
    expect(harness.mock.clips).toHaveLength(0);

    harness.mock.setConfig((config) => {
      config.settings.passiveOrderCapture = true;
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

    await options.locator("#settings summary").click();
    await options
      .getByRole("button", { name: "Disconnect and revoke key" })
      .click();
    await expect(options.locator("#connection-status")).toHaveText(
      "Not connected.",
    );
    expect(harness.mock.revokedBy).toBe("extension");
    expect(
      await harness.worker.evaluate(() =>
        chrome.storage.local.get(["connection", "config", "activity"]),
      ),
    ).toEqual({});
    await visit(harness, orderUrlFor(SECOND_ORDER));
    await quiet();
    expect(harness.mock.clips).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("with quiet backfill off, an order list is never read and no tab is opened", async () => {
  const harness = await launch("consented");
  try {
    approveShop(harness);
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

test("a connection code for a Cubby this build was not configured for is refused", async () => {
  const harness = await launch("consented");
  try {
    const options = await openOptions(harness);
    const elsewhere = Buffer.from("https://cubby.example").toString(
      "base64url",
    );
    await options
      .getByLabel("Connection code from Cubby")
      .fill(`cubbycap1.${elsewhere}.${harness.mock.token}`);
    await options.getByRole("button", { name: "Connect" }).click();
    await expect(options.locator("#connect-error")).toHaveText(
      "That is not a Cubby connection code.",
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
    await harness.worker.evaluate(async (token) => {
      await chrome.storage.local.set({
        connection: {
          origin: "https://cubby.example",
          token,
          refusedAt: null,
          refusal: null,
        },
      });
    }, harness.mock.token);
    const options = await openOptions(harness);
    await expect(options.locator("#connection-status")).toHaveText(
      "Not connected.",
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
    approveShop(harness);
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
