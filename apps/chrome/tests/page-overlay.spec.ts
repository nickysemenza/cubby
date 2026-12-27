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

// An overlay that goes away while it is measured is an error: look again.
const shown = (page: Page) =>
  expect
    .poll(async () => Boolean(await overlay(page).catch(() => null)))
    .toBe(true);
const gone = (page: Page, timeout = 5_000) =>
  expect
    .poll(() => overlay(page).catch(() => "moving"), { timeout })
    .toBeNull();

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
            bundles[2]!,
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
          const { PageRead } = (await import(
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
            const first = new PageRead().show(tabId);
            await new Promise((resolve) => setTimeout(resolve, 700));
            await first.end();
            new PageRead().show(tabId);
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

    await pressStop(page);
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

for (const visited of [false, true])
  test(`Stop is gone before the Run hears of ${visited ? "a tab the member took" : "a page"}`, async () => {
    const harness = await launch("consented");
    const { mock, context } = harness;
    let answer = () => {};
    const until = new Promise<void>((resolve) => (answer = resolve));
    try {
      const url = `${SHOP}/orders/first`;
      await harness.serve(
        url,
        `<!doctype html><title>Synthetic order</title><main aria-busy="true">
<h1>Order #1042</h1><p>${"Two hand-thrown cups. ".repeat(20)}</p></main>
<script>setTimeout(() => document.querySelector("main").removeAttribute("aria-busy"), 3000)</script>`,
      );
      const id = crypto.randomUUID();
      mock.held.set(`commands/${id}/result`, { until });
      mock.commands.push({
        id,
        runShortcode:
          "RUN-AAAA" as (typeof mock.commands)[number]["runShortcode"],
        kind: "read",
        url,
        expectedHost: "shop.example",
        sectionHint: null,
        claimToken: crypto.randomUUID(),
        claimExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      await connect(harness);
      const opened = () => context.pages().find((page) => page.url() === url);
      await expect.poll(() => Boolean(opened())).toBe(true);
      const page = opened()!;
      await shown(page);
      if (visited) await page.bringToFront();
      await expect
        .poll(() => mock.callsTo(`commands/${id}/result`).length, {
          timeout: 20_000,
        })
        .toBe(1);
      // A Stop pressed from here on would reach nobody.
      expect(await overlay(page)).toBeNull();
      answer();
      await expect.poll(() => mock.results.length).toBe(1);
      expect(mock.results[0]!.outcome).toBe(visited ? "failed" : "completed");
    } finally {
      answer();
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
      const { PageRead } = (await import(
        chrome.runtime.getURL("page-overlay.js")
      )) as typeof import("../src/page-overlay.ts");
      new PageRead().show(tabId);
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

/** Holds each request for `url`, in order, until `release` lets one more go. */
async function hold(harness: Harness, url: string) {
  const waiting: (() => void)[] = [];
  let asked = 0;
  await harness.context.route(url, async (route) => {
    asked++;
    await new Promise<void>((resolve) => waiting.push(resolve));
    await route.fallback();
  });
  return {
    waiting: (count = 1) =>
      expect
        .poll(() => waiting.length, { timeout: 15_000 })
        .toBeGreaterThanOrEqual(count),
    release: () => waiting.shift()?.(),
    asked: () => asked,
  };
}

const KETTLE = `${SHOP}/img/kettle.png`;

/** The product page, its picture held: a save of it stays under way. */
async function heldProduct(harness: Harness) {
  (await slowProduct(harness))();
  return hold(harness, KETTLE);
}

async function pressStop(page: Page) {
  // The pill slides in, so it may not stay where it was found.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.bringToFront();
  await shown(page);
  const { x, y } = (await overlay(page))!;
  await page.mouse.click(x, y);
  await gone(page);
}

const readCommand = (url: string) => ({
  id: crypto.randomUUID(),
  runShortcode:
    "RUN-AAAA" as Harness["mock"]["commands"][number]["runShortcode"],
  kind: "read" as const,
  url,
  expectedHost: "shop.example",
  sectionHint: null,
  claimToken: crypto.randomUUID(),
  claimExpiresAt: new Date(Date.now() + 120_000).toISOString(),
});

const openedTab = async (harness: Harness, url: string) => {
  const find = () =>
    harness.context.pages().find((page) => page.url().startsWith(url));
  await expect.poll(() => Boolean(find()), { timeout: 15_000 }).toBe(true);
  return find()!;
};

test("the overlay stays off a page Cubby may not read, and leaves one that becomes so", async () => {
  const harness = await launch("consented");
  try {
    // A page that turns into a sign-in page while Cubby waits for it.
    const stuck = `${SHOP}/img/stuck.png`;
    const { waiting } = await hold(harness, stuck);
    const watch = `<script>
      window.drawn = 0;
      new MutationObserver((changes) => {
        for (const { addedNodes } of changes)
          for (const node of addedNodes)
            if (node.nodeName === "CUBBY-READING") window.drawn++;
      }).observe(document.documentElement, { childList: true });
    </script>`;
    const body = (next: string) =>
      `<!doctype html><title>Synthetic page</title>${watch}<main><p>Synthetic</p><img src="${stuck}"></main>${next}`;
    await harness.serve(
      `${SHOP}/orders/first`,
      body(
        `<script>setTimeout(() => location.assign("/login"), 1500)</script>`,
      ),
    );
    await harness.serve(`${SHOP}/login`, body(""));
    harness.mock.commands.push(readCommand(`${SHOP}/orders/first`));
    const product = await heldProduct(harness);
    const options = await connect(harness);
    const opened = await openedTab(harness, `${SHOP}/orders/first`);
    await shown(opened);
    await opened.waitForURL(`${SHOP}/login`, { waitUntil: "commit" });
    await waiting(2);
    await opened.waitForTimeout(1_500);
    expect(await opened.evaluate("window.drawn")).toBe(0);

    // The same document, once its address is one Cubby may not read.
    const page = await harness.context.newPage();
    await page.goto(PRODUCT_URL, { waitUntil: "commit" });
    product.release();
    const saved = save(options, await tabIdOf(options, PRODUCT_URL));
    await shown(page);
    await page.evaluate(() => history.pushState(null, "", "/login"));
    await gone(page, 2_000);
    await page.evaluate(() => history.pushState(null, "", "/products/other"));
    await shown(page);
    await product.waiting();
    product.release();
    await saved;
    await gone(page);
  } finally {
    await harness.cleanup();
  }
});

test("a page Cubby opened for one save stays with a member who stops it or looks at it", async () => {
  const harness = await launch("consented");
  try {
    const picture = await heldProduct(harness);
    await connect(harness);
    const cubby = await harness.context.newPage();
    await cubby.goto(harness.mock.origin);
    const capture = () =>
      cubby.evaluate(
        (url) =>
          new Promise<unknown>((resolve) => {
            const requestId = crypto.randomUUID();
            window.addEventListener("message", ({ data }) => {
              if (
                data?.direction === "ext-to-web" &&
                data.requestId === requestId
              )
                resolve(data);
            });
            window.postMessage(
              {
                channel: "cubby-capture-bridge",
                direction: "web-to-ext",
                requestId,
                command: "captureUrl",
                payload: { url, destination: "product" },
              },
              location.origin,
            );
          }),
        PRODUCT_URL,
      );
    for (const stop of [true, false]) {
      const outcome = capture();
      const page = await openedTab(harness, PRODUCT_URL);
      await picture.waiting();
      if (stop) await pressStop(page);
      else await page.bringToFront();
      picture.release();
      const answer = JSON.stringify(await outcome);
      if (stop) expect(answer).toContain("You stopped this");
      await cubby.waitForTimeout(500);
      expect(page.isClosed()).toBe(false);
      expect(await overlay(page)).toBeNull();
      expect(harness.mock.callsTo("clip")).toHaveLength(stop ? 0 : 1);
      expect(harness.mock.callsTo("media-upload")).toHaveLength(stop ? 0 : 1);
      await page.close();
    }
  } finally {
    await harness.cleanup();
  }
});

test("after Stop a billing history is neither turned nor sent", async () => {
  const harness = await launch("consented");
  try {
    const url = `${SHOP}/billing`;
    await harness.serve(
      url,
      `<!doctype html><title>Billing</title><main><h1>Billing history</h1>
<table><thead><tr><th>Date</th><th>Amount</th></tr></thead><tbody><tr><td>Page 1</td><td>$12.00</td></tr></tbody></table>
<div><div><button disabled>Previous</button></div><span>Page <b>1</b></span><div><button id="next">Next</button></div></div></main><script>
window.presses = 0;
document.querySelector("#next").onclick = () => {
  window.presses++;
  setTimeout(() => {
    document.querySelector("b").textContent = window.presses + 1;
    document.querySelector("tbody").innerHTML = "<tr><td>Page " + (window.presses + 1) + "</td><td>$12.00</td></tr>";
  }, 3000);
};</script>`,
    );
    harness.mock.setPagesAsked(9);
    const answers = await hold(
      harness,
      `${harness.mock.origin}/api/capture/quick-action`,
    );
    const options = await connect(harness);
    const page = await harness.context.newPage();
    await page.goto(url);
    const tabId = await tabIdOf(options, url);
    const fill = () =>
      options.evaluate(
        ({ tabId, url }) =>
          chrome.runtime.sendMessage({
            type: "quick-action",
            tabId,
            action: { action: "fill_charges", url, tables: [], hasNext: false },
          }),
        { tabId, url },
      );
    const presses = () => page.evaluate("window.presses");

    // While Cubby takes the first page in.
    const first = fill();
    await answers.waiting();
    await pressStop(page);
    answers.release();
    expect(await first).toMatchObject({
      ok: false,
      message: "You stopped this. Nothing was saved.",
    });
    expect(await presses()).toBe(0);
    expect(answers.asked()).toBe(1);

    // While the page turns.
    const second = fill();
    await answers.waiting();
    answers.release();
    await expect.poll(presses).toBe(1);
    await pressStop(page);
    expect(await second).toMatchObject({
      ok: false,
      message: "You stopped this. Nothing was saved.",
    });
    await page.waitForTimeout(1_000);
    expect(await presses()).toBe(1);
    expect(answers.asked()).toBe(2);
    expect(harness.mock.runStatuses.size).toBe(0);
  } finally {
    await harness.cleanup();
  }
});

test("after Stop neither a picture nor the page it is on leaves the browser", async () => {
  const harness = await launch("consented");
  const { mock } = harness;
  try {
    const picture = await heldProduct(harness);
    const options = await connect(harness);
    const page = await harness.context.newPage();
    await page.goto(PRODUCT_URL);
    const tabId = await tabIdOf(options, PRODUCT_URL);
    const calls = () =>
      ["media-upload", "context", "clip", "investigate"].map(
        (path) => mock.callsTo(path).length,
      );
    const before = calls();

    // The picture menu, as Chrome would report a press on it.
    await harness.worker.evaluate(
      async ({ tabId, srcUrl }) => {
        const { onClicked } = chrome.contextMenus as unknown as {
          onClicked: { dispatch(info: object, tab: object): void };
        };
        onClicked.dispatch(
          { menuItemId: "cubby-save-image", srcUrl },
          await chrome.tabs.get(tabId),
        );
      },
      { tabId, srcUrl: KETTLE },
    );
    await picture.waiting();
    await pressStop(page);
    picture.release();
    await page.waitForTimeout(1_500);
    expect(calls()).toEqual(before);

    // The page that would start a Run.
    const started = options.evaluate(
      ({ tabId, url }) =>
        chrome.runtime.sendMessage({
          type: "investigate",
          targetKind: "vendor_account",
          shortcode: "VACCT-2ABC",
          targetLabel: "Synthetic shop",
          tabId,
          url,
        }),
      { tabId, url: PRODUCT_URL },
    );
    await picture.waiting();
    await pressStop(page);
    picture.release();
    expect(await started).toMatchObject({
      ok: false,
      message: "You stopped this. Nothing was saved.",
    });
    expect(calls()).toEqual(before);
  } finally {
    await harness.cleanup();
  }
});

test("two reads of one tab keep their own Stop, and the overlay until the last ends", async () => {
  const harness = await launch("consented");
  try {
    const picture = await heldProduct(harness);
    const options = await connect(harness);
    const page = await harness.context.newPage();
    await page.goto(PRODUCT_URL);
    const tabId = await tabIdOf(options, PRODUCT_URL);
    const stopped = save(options, tabId);
    await picture.waiting();
    await pressStop(page);
    const kept = save(options, tabId);
    await shown(page);
    await picture.waiting(2);
    picture.release();
    expect(await stopped).toMatchObject({
      ok: false,
      message: "You stopped this. Nothing was saved.",
    });
    await page.waitForTimeout(1_000);
    await shown(page);
    expect(harness.mock.callsTo("clip")).toHaveLength(0);
    picture.release();
    expect(await kept).toMatchObject({ ok: true });
    await gone(page, 1_000);
  } finally {
    await harness.cleanup();
  }
});

test("a read that breaks off while its page opens takes the overlay with it", async () => {
  const harness = await launch("consented");
  try {
    const picture = await hold(harness, KETTLE);
    await harness.serve(
      `${SHOP}/orders/first`,
      `<!doctype html><title>Synthetic order</title><main><p>Synthetic</p><img src="${KETTLE}"></main>`,
    );
    harness.mock.commands.push(readCommand(`${SHOP}/orders/first`));
    await connect(harness);
    const page = await openedTab(harness, `${SHOP}/orders/first`);
    await page.bringToFront();
    await shown(page);
    await harness.worker.evaluate(() => {
      const { local } = chrome.storage;
      const get = local.get.bind(local);
      local.get = () => Promise.reject(new Error("Synthetic storage failure"));
      setTimeout(() => (local.get = get), 1_500);
    });
    picture.release();
    // Longer than the overlay lives with nothing to keep it.
    await page.waitForTimeout(8_000);
    expect(page.isClosed()).toBe(false);
    expect(await overlay(page)).toBeNull();
  } finally {
    await harness.cleanup();
  }
});
