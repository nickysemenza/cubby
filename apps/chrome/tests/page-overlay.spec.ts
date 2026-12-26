import { expect, test, type Page } from "@playwright/test";

import {
  connect,
  launch,
  ORDER_URL,
  orderPage,
  FIRST_ORDER,
  PNG,
  type Harness,
} from "./harness.ts";

const SHOP = "https://shop.example";
const PRODUCT_URL = `${SHOP}/products/synthetic-kettle`;
const CSP =
  "default-src 'none'; img-src https:; style-src 'none'; script-src 'none'; require-trusted-types-for 'script'";

const serveStrict = (harness: Harness, url: string, body: string) =>
  harness.context.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      headers: { "content-security-policy": CSP },
      body,
    }),
  );

/** What Cubby drew, seen past the closed shadow root as no page can. */
async function overlay(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument", {
      depth: -1,
      pierce: true,
    });
    type Node = typeof root;
    const find = (node: Node, name: string): Node | undefined => {
      if (node.nodeName === name) return node;
      for (const child of [
        ...(node.children ?? []),
        ...(node.shadowRoots ?? []),
      ]) {
        const found = find(child, name);
        if (found) return found;
      }
      return undefined;
    };
    const host = find(root, "CUBBY-READING");
    const button = host && find(host, "BUTTON");
    if (!button) return null;
    const { nodes } = await cdp.send("Accessibility.getPartialAXTree", {
      backendNodeId: button.backendNodeId,
      fetchRelatives: false,
    });
    const [x1, y1, x2, , , y2] = (
      await cdp.send("DOM.getBoxModel", { backendNodeId: button.backendNodeId })
    ).model.border as [number, number, number, number, number, number];
    return {
      mode: host.shadowRoots?.[0]?.shadowRootType,
      name: nodes[0]?.name?.value as unknown,
      status: find(host, "P")?.attributes?.join("=") ?? "",
      x: (x1 + x2) / 2,
      y: (y1 + y2) / 2,
    };
  } finally {
    await cdp.detach();
  }
}

const shown = (page: Page) =>
  expect.poll(async () => Boolean(await overlay(page))).toBe(true);
const gone = (page: Page, timeout = 5_000) =>
  expect.poll(async () => await overlay(page), { timeout }).toBeNull();

const tabIdOf = (options: Page, url: string) =>
  options.evaluate(
    async (url) =>
      (await chrome.tabs.query({})).find((tab) => tab.url === url)!.id!,
    url,
  );

/** A product page whose picture answers only once `release` is called. */
async function slowProduct(harness: Harness) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  await serveStrict(
    harness,
    PRODUCT_URL,
    `<!doctype html><title>Synthetic Kettle</title>
<meta property="og:type" content="product"><meta property="og:title" content="Synthetic Kettle">
<meta property="og:image" content="${SHOP}/img/kettle.png">
<main><h1>Synthetic Kettle</h1><p>Price $17.99</p><button>Page button</button></main>`,
  );
  await harness.context.route(`${SHOP}/img/kettle.png`, async (route) => {
    await held;
    await route.fulfill({ contentType: "image/png", body: PNG });
  });
  return release;
}

const save = (options: Page, tabId: number) =>
  options.evaluate(
    (tabId) =>
      chrome.runtime.sendMessage({
        type: "clip",
        tabId,
        destination: "product",
      }) as Promise<{ ok: boolean; message?: string }>,
    tabId,
  );

test("the overlay changes nothing Cubby reads and nothing on the page", async () => {
  const harness = await launch("consented");
  try {
    await serveStrict(harness, ORDER_URL, await orderPage(FIRST_ORDER));
    const options = await connect(harness);
    const page = await harness.context.newPage();
    await page.goto(ORDER_URL);
    const tabId = await tabIdOf(options, ORDER_URL);
    const read = () =>
      options.evaluate(async (tabId) => {
        const { readBundle } = (await import(
          chrome.runtime.getURL("clip.js")
        )) as typeof import("../src/clip.ts");
        const { inspectBundle, receiptFingerprint } = (await import(
          chrome.runtime.getURL("inspect.js")
        )) as typeof import("../src/inspect.ts");
        const bundles = [];
        for (const mode of [
          "probe",
          "context",
          "evidence",
          "investigation",
        ] as const)
          bundles.push(await readBundle(tabId, mode));
        return {
          bundles,
          fingerprint: await receiptFingerprint(
            await inspectBundle(bundles[2]!),
          ),
        };
      }, tabId);
    const layout = () =>
      page.evaluate(() => ({
        text: document.documentElement.innerText,
        content: document.documentElement.textContent,
        size: [
          document.documentElement.scrollWidth,
          document.documentElement.scrollHeight,
        ],
        boxes: [...document.body.querySelectorAll("*")].map((element) =>
          JSON.stringify(element.getBoundingClientRect()),
        ),
        focus: document.activeElement?.tagName,
      }));
    const settle = (previousSignature: string | undefined, draw: boolean) =>
      options.evaluate(
        async ({ tabId, previousSignature, draw }) => {
          const { waitForTabDom } = (await import(
            chrome.runtime.getURL("background-tasks.js")
          )) as typeof import("../src/background-tasks.ts");
          const { hideReading, showReading } = (await import(
            chrome.runtime.getURL("page-overlay.js")
          )) as typeof import("../src/page-overlay.ts");
          const settled = waitForTabDom(tabId, {
            quietMs: 300,
            maxWaitMs: 2_000,
            waitForMutation: true,
            previousSignature,
          });
          // It comes and goes while the page is being watched.
          if (draw) {
            showReading(tabId);
            await new Promise((resolve) => setTimeout(resolve, 700));
            await hideReading(tabId);
            showReading(tabId);
          }
          return settled;
        },
        { tabId, previousSignature, draw },
      );

    const before = { read: await read(), layout: await layout() };
    expect(before.read.bundles.every(Boolean)).toBe(true);
    expect(before.read.fingerprint).toBeTruthy();
    const signature = before.read.bundles[0]!.domSignature;
    expect(signature).toBeTruthy();
    const settledBefore = await settle(signature, false);
    expect(await overlay(page)).toBeNull();

    const settledDuring = await settle(signature, true);
    await shown(page);
    expect(settledDuring).toEqual(settledBefore);
    expect(settledDuring).toMatchObject({ mutated: false });
    expect(await read()).toEqual(before.read);
    expect(await layout()).toEqual(before.layout);

    // All a page can find is one empty element that lets every click through.
    expect(
      await page.evaluate(() => {
        const host = document.querySelector("cubby-reading")!;
        return {
          parent: host.parentElement === document.documentElement,
          root: host.shadowRoot,
          html: host.outerHTML,
          hit: document.elementFromPoint(2, innerHeight / 2) === host,
        };
      }),
    ).toEqual({
      parent: true,
      root: null,
      html: "<cubby-reading></cubby-reading>",
      hit: false,
    });
  } finally {
    await harness.cleanup();
  }
});

test("a save shows the overlay until it ends, and only a member's own press stops it", async () => {
  const harness = await launch("consented");
  try {
    const release = await slowProduct(harness);
    const options = await connect(harness);
    const page = await harness.context.newPage();
    await page.goto(PRODUCT_URL);
    await page.bringToFront();
    const tabId = await tabIdOf(options, PRODUCT_URL);

    const stopped = save(options, tabId);
    await shown(page);
    expect(await overlay(page)).toMatchObject({
      mode: "closed",
      name: "Stop reading",
      status: "role=status",
    });
    // Nothing the page does reaches the button.
    await page.evaluate(() => {
      const host = document.querySelector<HTMLElement>("cubby-reading")!;
      host.click();
      host.focus();
      for (const type of ["pointerdown", "click", "keydown"])
        host.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
    });
    await page.waitForTimeout(700);
    await shown(page);
    // The frame lies over the page and takes no clicks from it.
    await page.getByRole("button", { name: "Page button" }).click();
    await shown(page);
    // The keyboard reaches Stop, last on the page.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await gone(page);
    release();
    expect(await stopped).toMatchObject({
      ok: false,
      message: "You stopped this. Nothing was saved.",
    });
    expect(harness.mock.callsTo("clip")).toHaveLength(0);

    // The next save is a new read, and takes its overlay with it.
    expect(await save(options, tabId)).toMatchObject({ ok: true });
    await gone(page, 1_000);
    expect(harness.mock.callsTo("clip")).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("a page Cubby opened shows the overlay after each navigation, and Stop tells the Run", async () => {
  const harness = await launch("consented");
  const { mock, context } = harness;
  try {
    // Never done loading, so the read stays under way.
    const busy = (next: string) =>
      `<!doctype html><title>Synthetic order</title>${next}
<main aria-busy="true"><h1>Loading your order</h1></main>`;
    await harness.serve(
      `${SHOP}/orders/first`,
      busy(
        `<script>setTimeout(() => location.assign("/orders/second"), 2500)</script>`,
      ),
    );
    await harness.serve(`${SHOP}/orders/second`, busy(""));
    mock.commands.push({
      id: crypto.randomUUID(),
      runShortcode:
        "RUN-AAAA" as (typeof mock.commands)[number]["runShortcode"],
      kind: "read",
      url: `${SHOP}/orders/first`,
      expectedHost: "shop.example",
      sectionHint: null,
      claimToken: crypto.randomUUID(),
      claimExpiresAt: new Date(Date.now() + 120_000).toISOString(),
    });
    await connect(harness);
    const opened = () =>
      context.pages().find((page) => page.url().startsWith(SHOP));
    await expect.poll(() => Boolean(opened())).toBe(true);
    const page = opened()!;
    await page.waitForURL(`${SHOP}/orders/first`);
    await shown(page);
    await page.waitForURL(`${SHOP}/orders/second`);
    await shown(page);
    // Spoken for the first page, not again for the next.
    expect((await overlay(page))!.status).toBe("");

    await page.bringToFront();
    const { x, y } = (await overlay(page))!;
    await page.mouse.click(x, y);
    await gone(page);
    await expect.poll(() => mock.results.length, { timeout: 20_000 }).toBe(1);
    expect(mock.results[0]).toMatchObject({
      outcome: "failed",
      errorCode: "tab_closed",
      errorMessage:
        "The member stopped this read. Do not open this page again in this Run.",
    });
    // The tab is the member's now, and stays.
    expect(page.isClosed()).toBe(false);
    expect(await overlay(page)).toBeNull();
  } finally {
    await harness.cleanup();
  }
});

test("the overlay goes by itself once nothing in the extension keeps it", async () => {
  const harness = await launch("consented");
  try {
    (await slowProduct(harness))();
    const options = await connect(harness);
    const page = await harness.context.newPage();
    await page.goto(PRODUCT_URL);
    const tabId = await tabIdOf(options, PRODUCT_URL);
    await options.evaluate(async (tabId) => {
      const { showReading } = (await import(
        chrome.runtime.getURL("page-overlay.js")
      )) as typeof import("../src/page-overlay.ts");
      showReading(tabId);
    }, tabId);
    await shown(page);
    await page.waitForTimeout(6_000);
    expect(await overlay(page)).not.toBeNull();
    await options.close();
    await gone(page, 8_000);
  } finally {
    await harness.cleanup();
  }
});
