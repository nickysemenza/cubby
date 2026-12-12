import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { RETAILER_INTAKE_RETAILERS } from "@cubby/schemas/retailer-intake";
import {
  chromium,
  expect,
  test,
  type BrowserContext,
  type Page,
  type Worker,
} from "@playwright/test";

import { sameDestination } from "../src/history-tabs.ts";
import { planEvidence } from "../src/enrichment.ts";
import { freshReceipt } from "../src/fresh.ts";
import { extractAmazonOrder } from "../src/extract-amazon.ts";
import { RETAILERS } from "../src/retailers.ts";
import { startMockCubby, type MockCubby } from "./mock-cubby.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const fixtures = join(root, "tests", "fixtures");

const ORDER_URL =
  "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001&ref=ppx_yo_dt_b_order_details_o00";
const HISTORY_URL = "https://www.amazon.com/gp/css/order-history";
const FIRST_ORDER = "111-0000000-0000001";
const orderId = (suffix: number) =>
  "111-0000000-" + String(suffix).padStart(7, "0");
const detailUrl = (id: string) =>
  "https://www.amazon.com/gp/your-account/order-details?orderID=" + id;
const historyCard = (id: string, path = "/gp/your-account/order-details") => `
<div class="order-card">
  <div class="order-header">
    <span class="aok-break-word">January 15, 2026</span>
    <span class="aok-break-word">$26.47</span>
    ${id}<a href="${path}?orderID=${id}&amp;ref=discard#discard">Details</a>
  </div>
  <a href="/dp/B000000001"><img width="50" height="50" alt=""></a>
  <a href="/gp/product/B000000001"><img width="50" height="50" alt=""></a>
  <a hidden href="/dp/B000000009"><img width="50" height="50" alt=""></a>
</div>`;
const SEARCH_URL = "https://www.amazon.com/s?k=synthetic";
/** Long enough for an unwanted capture to have reached the mock. */
const QUIET_MS = 1_500;

type Harness = {
  context: BrowserContext;
  worker: Worker;
  extensionId: string;
  mock: MockCubby;
  cleanup(): Promise<void>;
};

/**
 * `store`: the packaged build exactly as a member loads it.
 * `consented`: the same build with the retailer host already granted, which is
 * the state Chrome leaves after the member accepts its permission prompt.
 * Chrome for Testing cannot accept that native prompt under automation, so the
 * opt-in tests start from here; the extension's own approval is still
 * required and exercised.
 */
async function launch(variant: "store" | "consented"): Promise<Harness> {
  const scratch = await mkdtemp(join(tmpdir(), "cubby-capture-test-"));
  let extensionDir = dist;
  if (variant === "consented") {
    extensionDir = join(scratch, "extension");
    await cp(dist, extensionDir, { recursive: true });
    const manifestPath = join(extensionDir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    manifest["host_permissions"] = manifest["optional_host_permissions"];
    delete manifest["optional_host_permissions"];
    await writeFile(manifestPath, JSON.stringify(manifest));
  }
  // A disposable profile: never the member's own Chrome profile.
  const context = await chromium.launchPersistentContext(
    join(scratch, "profile"),
    {
      channel: "chromium",
      headless: true,
      args: [
        `--disable-extensions-except=${extensionDir}`,
        `--load-extension=${extensionDir}`,
        "--host-resolver-rules=EXCLUDE 127.0.0.1, EXCLUDE localhost, MAP * ~NOTFOUND",
      ],
    },
  );
  const [orderHtml, searchHtml] = await Promise.all([
    readFile(join(fixtures, "amazon-order-details.html"), "utf8"),
    readFile(join(fixtures, "amazon-search.html"), "utf8"),
  ]);
  // Synthetic retailer pages; nothing leaves the machine.
  await context.route("https://www.amazon.com/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/gp/your-account/order-details") {
      const id =
        new URL(route.request().url()).searchParams.get("orderID") ?? "";
      return route.fulfill({
        contentType: "text/html",
        body: orderHtml.replaceAll(FIRST_ORDER, id),
      });
    }
    if (path === "/gp/css/order-history")
      return route.fulfill({
        contentType: "text/html",
        body: historyCard(FIRST_ORDER),
      });
    if (path === "/s")
      return route.fulfill({ contentType: "text/html", body: searchHtml });
    return route.fulfill({ status: 404, body: "" });
  });
  await context.route("https://m.media-amazon.com/images/I/**", (route) =>
    route.fulfill({ status: 404, body: "" }),
  );
  const worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker"));
  const extensionId = new URL(worker.url()).host;
  const mock = await startMockCubby();
  return {
    context,
    worker,
    extensionId,
    mock,
    cleanup: async () => {
      await context.close();
      await mock.close();
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

async function openOptions(harness: Harness): Promise<Page> {
  const page = await harness.context.newPage();
  await page.goto(`chrome-extension://${harness.extensionId}/options.html`);
  return page;
}

async function connect(harness: Harness) {
  const options = await openOptions(harness);
  await options
    .getByLabel("Connection code from Cubby")
    .fill(harness.mock.connectionCode);
  await options.getByRole("button", { name: "Connect" }).click();
  await expect(options.locator("#connection-status")).toContainText(
    "Connected · Capture off",
  );
  await expect(options.locator("#connect-form")).toBeHidden();
  await expect(options.locator("#account")).toHaveText(
    "Example Retailer · Member",
  );
  return options;
}

async function visit(harness: Harness, url: string) {
  const page = await harness.context.newPage();
  await page.goto(url);
  return page;
}

const storedCaptures = (harness: Harness) =>
  harness.worker.evaluate(async () => {
    const { captures } = await chrome.storage.local.get("captures");
    return (captures ?? []) as Array<{ orderId: string; outcome: string }>;
  });

test("the extension's retailer registry matches the intake contract", async () => {
  const manifest = JSON.parse(
    await readFile(join(root, "manifest.json"), "utf8"),
  ) as Record<string, unknown>;
  expect(manifest["permissions"]).toEqual(["storage", "scripting"]);
  expect(manifest["host_permissions"]).toBeUndefined();
  expect(manifest["content_scripts"]).toBeUndefined();
  expect(manifest["optional_host_permissions"]).toEqual(
    RETAILERS.flatMap((retailer) => retailer.originPatterns),
  );
  for (const retailer of RETAILERS) {
    const contract = RETAILER_INTAKE_RETAILERS[retailer.key];
    expect(retailer.label).toBe(contract.label);
    expect(retailer.hosts).toEqual(contract.hosts);
    expect(retailer.originPatterns).toEqual(contract.originPatterns);
    expect(retailer.orderPathPatterns.map(String)).toEqual(
      contract.orderPathPatterns.map(String),
    );
  }
});

test("without a grant, a connected extension reads no retailer page", async () => {
  const harness = await launch("store");
  try {
    const options = await connect(harness);
    await expect(options.locator("#retailers")).toContainText(
      "Allow Amazon order pages",
    );
    expect(
      await harness.worker.evaluate(() =>
        chrome.permissions.contains({ origins: ["https://www.amazon.com/*"] }),
      ),
    ).toBe(false);
    await visit(harness, ORDER_URL);
    await visit(harness, HISTORY_URL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(0);
    expect(harness.mock.histories).toHaveLength(0);
    expect(await storedCaptures(harness)).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("after opt-in, a visited order page is captured once and replays converge", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);

    // Host access alone is not approval: nothing until the member opts in.
    await visit(harness, ORDER_URL);
    await visit(harness, HISTORY_URL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(0);

    expect(harness.mock.histories).toHaveLength(0);
    await options
      .getByRole("button", { name: "Allow Amazon order pages" })
      .click();
    await expect(options.locator("#retailers")).toContainText(
      "Turn off Amazon",
    );

    await visit(harness, ORDER_URL);
    await expect.poll(() => harness.mock.requests.length).toBe(1);
    const [order] = harness.mock.requests;
    expect(order).toMatchObject({
      retailer: "amazon",
      orderId: "111-0000000-0000001",
      pageUrl:
        "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001",
      orderedAt: "2026-01-15",
      currency: "USD",
      grandTotal: 26.47,
      lines: [
        {
          title: "Synthetic Widget, 2-pack",
          quantity: 2,
          amount: 19.98,
          productUrl: "https://www.amazon.com/dp/B000000001",
          imageUrl: "https://m.media-amazon.com/images/I/widget.jpg",
          seller: "Example Seller",
        },
        {
          title: "Synthetic Cable, 1 m",
          quantity: 1,
          amount: 4.5,
          productUrl: "https://www.amazon.com/dp/B000000002",
        },
      ],
      charges: [
        { kind: "shipping", label: "Shipping & Handling", amount: 5.99 },
        { kind: "discount", label: "Free Shipping", amount: -5.99 },
        {
          kind: "tax",
          label: "Estimated tax to be collected",
          amount: 1.99,
        },
      ],
    });
    // Only allowlisted facts: no address, payment method, recommendations,
    // markup or tracking parameters.
    const [raw] = harness.mock.rawBodies;
    for (const leaked of [
      "Synthetic Way",
      "Visa",
      '0000"',
      "Unrelated",
      "<div",
      "ref=",
      "cookie",
    ])
      expect(raw).not.toContain(leaked);

    // A non-order page of the approved retailer is never read.
    await visit(harness, SEARCH_URL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(1);

    // Revisiting an unchanged order sends nothing.
    await visit(harness, ORDER_URL);
    await expect
      .poll(async () => (await storedCaptures(harness))[0]?.outcome)
      .toBe("skipped_unchanged");
    expect(harness.mock.requests).toHaveLength(1);

    // With local history gone (another profile, a reinstall), Cubby replays.
    await harness.worker.evaluate(() =>
      chrome.storage.local.remove("captures"),
    );
    await visit(harness, ORDER_URL);
    await expect.poll(() => harness.mock.requests.length).toBe(2);
    await expect
      .poll(async () => (await storedCaptures(harness))[0]?.outcome)
      .toBe("replayed");
    expect(harness.mock.orders.size).toBe(1);
    await options.bringToFront();
    await options.reload();
    await expect(options.locator("#captures a").first()).toHaveAttribute(
      "href",
      new URL(
        "/orders/amazon/111-0000000-0000001",
        new URL(harness.mock.origin).origin,
      ).href,
    );
    await expect(options.locator("#captures")).toContainText(
      "Already in Cubby",
    );
  } finally {
    await harness.cleanup();
  }
});

test("revocation in Cubby stops collection", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options
      .getByRole("button", { name: "Allow Amazon order pages" })
      .click();
    await visit(harness, ORDER_URL);
    await expect.poll(() => harness.mock.requests.length).toBe(1);

    const submittedBeforeRevocation = harness.mock.rawBodies.length;
    harness.mock.revoke();
    await harness.worker.evaluate(() =>
      chrome.storage.local.remove("captures"),
    );
    await visit(harness, ORDER_URL);
    await expect
      .poll(async () => (await storedCaptures(harness))[0]?.outcome)
      .toBe("refused");
    await expect(options.locator("#connection-status")).toContainText(
      "Stopped: This capture key was revoked.",
    );

    expect(harness.mock.rawBodies).toHaveLength(submittedBeforeRevocation);
    // Stopped for good: later visits send nothing until a new code.
    const sent = harness.mock.rawBodies.length;
    await harness.worker.evaluate(() =>
      chrome.storage.local.remove("captures"),
    );
    await visit(harness, ORDER_URL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.rawBodies).toHaveLength(sent);
  } finally {
    await harness.cleanup();
  }
});

test("turning a retailer off, or disconnecting, stops collection", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options
      .getByRole("button", { name: "Allow Amazon order pages" })
      .click();
    await options.getByRole("button", { name: "Turn off Amazon" }).click();
    await expect(options.locator("#retailers")).toContainText(
      "Allow Amazon order pages",
    );
    await visit(harness, ORDER_URL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(0);

    await options.bringToFront();
    await options
      .getByRole("button", { name: "Allow Amazon order pages" })
      .click();
    await options.locator("summary").click();
    await options
      .getByRole("button", { name: "Disconnect and revoke key" })
      .click();
    await expect(options.locator("#connection-status")).toHaveText(
      "Not connected.",
    );
    expect(harness.mock.revokedBy).toBe("extension");
    await visit(harness, ORDER_URL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("refuses foreign prices and totals before USD capture", async ({
  page,
}) => {
  const html = await readFile(
    join(fixtures, "amazon-order-details.html"),
    "utf8",
  );
  await page.route("https://www.amazon.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
  await page.route("https://m.media-amazon.com/**", (route) => route.abort());
  await page.goto(ORDER_URL);
  for (const price of ["$9.99", "$26.47"]) {
    await page.setContent(html.replace(price, "CAD " + price));
    expect(await page.evaluate(extractAmazonOrder, "test")).toEqual({
      ok: false,
      reason: "unsupported_currency",
    });
  }
});

test("capture retries only after a failure and links a sent order directly", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const html = await readFile(
      join(fixtures, "amazon-order-details.html"),
      "utf8",
    );
    await harness.context.route(ORDER_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<main>Incomplete order</main>",
      }),
    );
    const page = await visit(harness, ORDER_URL);
    await page.bringToFront();
    await options.reload();
    await expect(
      options.getByRole("button", { name: "Retry capture" }),
    ).toBeVisible();
    await page.setContent(html);
    await options
      .locator("#capture")
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(options.locator("#result")).toHaveText("Sent");
    await expect(options.locator("#capture")).toBeHidden();
    await expect(
      options.getByRole("link", { name: "View order ↗" }),
    ).toHaveAttribute(
      "href",
      harness.mock.origin + "/orders/amazon/" + FIRST_ORDER,
    );
    expect(harness.mock.requests).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("history submits visible approved summaries and opens only missing supported details", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const fresh = orderId(2);
    const grocery = orderId(3);
    const held = orderId(4);
    const captured = orderId(5);
    const missing2 = orderId(6);
    const hidden = orderId(7);
    const html = await readFile(
      join(fixtures, "amazon-order-details.html"),
      "utf8",
    );
    const opened: string[] = [];
    let ownedOpen = 0;
    await harness.context.route(
      "https://www.amazon.com/gp/your-account/order-details**",
      async (route) => {
        const url = route.request().url();
        opened.push(url);
        const id = new URL(url).searchParams.get("orderID")!;
        await route.fulfill({
          contentType: "text/html",
          body: html.replaceAll(FIRST_ORDER, id),
        });
      },
    );
    await harness.context.route(HISTORY_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: [
          historyCard(FIRST_ORDER),
          historyCard(FIRST_ORDER),
          historyCard(fresh, "/uff/your-account/order-details"),
          historyCard(grocery, "/fopo/order-details"),
          historyCard(held),
          historyCard(captured),
          historyCard(missing2),
          `<div style="display:none">${historyCard(hidden)}</div>`,
          '<a href="/gp/css/order-history?next=1">Next</a><a href="/dp/B000000008">Recommendation</a>',
        ].join(""),
      }),
    );
    const userTab = await visit(harness, detailUrl(captured));
    await expect.poll(() => harness.mock.requests.length).toBe(1);
    harness.mock.respondToHistory = () => ({
      missing: [
        ...[FIRST_ORDER, missing2, captured].filter(
          (id) => !harness.mock.orders.has("amazon:" + id),
        ),
        grocery,
        held,
        hidden,
        orderId(99),
      ],
      held: [held],
    });
    const list = await harness.context.newPage();
    let peak = 0;
    harness.context.on("page", (tab) => {
      ownedOpen++;
      peak = Math.max(peak, ownedOpen);
      tab.once("close", () => {
        ownedOpen--;
      });
    });
    await list.goto(HISTORY_URL);
    await expect
      .poll(() => harness.mock.requests.map((order) => order.orderId))
      .toEqual([captured, FIRST_ORDER, missing2]);
    await expect.poll(() => ownedOpen).toBe(0);
    expect(peak).toBe(1);
    expect(userTab.isClosed()).toBe(false);
    expect(list.isClosed()).toBe(false);
    expect(opened).toEqual([
      detailUrl(captured),
      detailUrl(FIRST_ORDER),
      detailUrl(missing2),
    ]);
    expect(harness.mock.histories).toEqual([
      {
        version: 1,
        orders: [FIRST_ORDER, fresh, held, captured, missing2].map((id) => ({
          orderId: id,
          kind: id === fresh ? "Fresh" : "Amazon",
          orderedAt: "2026-01-15",
          total: 26.47,
          products: ["B000000001"],
        })),
      },
    ]);
    await list.bringToFront();
    await options.reload();
    await expect(options.locator("#orders a").first()).toHaveAttribute(
      "href",
      harness.mock.origin + "/orders/amazon/" + FIRST_ORDER,
    );
    await list.reload();
    await expect.poll(() => harness.mock.histories.length).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(opened).toHaveLength(3);
  } finally {
    await harness.cleanup();
  }
});

test("history payload and detail work are bounded", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    await harness.context.route(HISTORY_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: Array.from({ length: 55 }, (_, i) =>
          historyCard(orderId(i + 1)),
        ).join(""),
      }),
    );
    harness.mock.respondToHistory = ({ orders }) => ({
      missing: orders.map(({ orderId }) => orderId),
      held: [],
    });
    await visit(harness, HISTORY_URL);
    await expect
      .poll(() => harness.mock.requests.length, { timeout: 30000 })
      .toBe(10);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests.map(({ orderId: id }) => id)).toEqual(
      Array.from({ length: 10 }, (_, i) => orderId(i + 1)),
    );
    expect(harness.mock.histories[0]?.orders).toHaveLength(50);
  } finally {
    await harness.cleanup();
  }
});

test("a history detail redirected to sign-in stays open and stops the batch", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const next = orderId(2);
    await harness.context.route(HISTORY_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: historyCard(FIRST_ORDER) + historyCard(next),
      }),
    );
    await harness.context.route(detailUrl(FIRST_ORDER), (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<script>location.replace("/ap/signin")</script>`,
      }),
    );
    await harness.context.route("https://www.amazon.com/ap/signin", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<form id="ap_signin_form"></form>',
      }),
    );
    harness.mock.respondToHistory = () => ({
      missing: [FIRST_ORDER, next],
      held: [],
    });
    const signInUrl = "https://www.amazon.com/ap/signin";
    await visit(harness, HISTORY_URL);
    const openSignIn = () =>
      harness.context.pages().some((tab) => tab.url() === signInUrl);
    await expect.poll(openSignIn).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(openSignIn()).toBe(true);
    await expect
      .poll(() =>
        harness.worker.evaluate(async () => {
          const [list] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          const key = "history:" + list?.id;
          return (await chrome.storage.session.get(key))[key];
        }),
      )
      .toMatchObject({
        states: { [FIRST_ORDER]: "Retry later", [next]: "Retry later" },
      });
    expect(harness.mock.requests).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("taking over a history detail makes it a user tab and stops the batch", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const next = orderId(2);
    await harness.context.route(HISTORY_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: historyCard(FIRST_ORDER) + historyCard(next),
      }),
    );
    const list = await harness.context.newPage();
    // A navigation request can precede Playwright attaching its frame.
    const created = harness.context.waitForEvent("page");
    await harness.context.route(detailUrl(FIRST_ORDER), async (route) => {
      const tab = await created;
      await tab.bringToFront();
      await route.fulfill({ contentType: "text/html", body: "User took over" });
    });
    harness.mock.respondToHistory = () => ({
      missing: [FIRST_ORDER, next],
      held: [],
    });
    await list.goto(HISTORY_URL);
    await expect
      .poll(() =>
        harness.context
          .pages()
          .some((tab) => tab.url() === detailUrl(FIRST_ORDER)),
      )
      .toBe(true);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(
      harness.context
        .pages()
        .some((tab) => tab.url() === detailUrl(FIRST_ORDER)),
    ).toBe(true);
    expect(harness.mock.requests).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("revoking after a history response prevents opening any detail tab", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    let opened = false;
    await harness.context.route(detailUrl(FIRST_ORDER), (route) => {
      opened = true;
      return route.abort();
    });
    harness.mock.respondToHistory = () => {
      harness.mock.revoke();
      return { missing: [FIRST_ORDER], held: [] };
    };
    await visit(harness, HISTORY_URL);
    await expect(options.locator("#connection-status")).toContainText(
      "Stopped:",
    );
    expect(opened).toBe(false);
    expect(harness.mock.requests).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("Whole Foods details capture automatically after separate approval", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const id = orderId(2);
    const path = "/fopo/order-details";
    const receipt = "https://www.amazon.com" + path + "?orderID=" + id;
    await harness.context.route(HISTORY_URL, (route) =>
      route.fulfill({ contentType: "text/html", body: historyCard(id, path) }),
    );
    await harness.context.route(receipt, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<div id="f3_food_ItemList"><div class="a-row a-spacing-base"><a href="/dp/B000000001">Fixture beans</a><span>$4.00</span><span>Qty: 1</span><span>$1.00 promotions applied</span></div><div hidden><div class="a-row a-spacing-base"><a href="/dp/B000000002">Fixture produce</a><img src="https://m.media-amazon.com/images/W/test/images/I/item.jpg?private"><span>$2.50</span><span>Qty: 0.5 lb</span><span>$5.00/lb</span></div></div></div><div id="f3_food_WfmInStoreOrderSummary">Order #: ${id} Purchased Thursday, January 15, 2026 Total Savings -$1.00 Grand Total $6.50 Payment Methods Private</div>`,
      }),
    );
    harness.mock.respondToHistory = () => ({ missing: [id], held: [] });
    const list = await visit(harness, HISTORY_URL);
    await list.bringToFront();
    await options.reload();
    await expect(options.locator("#grocery")).toBeVisible();
    expect(harness.mock.histories).toHaveLength(0);
    await options
      .locator("#grocery")
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect.poll(() => harness.mock.requests.length).toBe(1);
    expect(harness.mock.histories[0]?.orders[0]).toMatchObject({
      orderId: id,
      kind: "Whole Foods",
    });
    expect(harness.mock.requests[0]).toMatchObject({
      grandTotal: 6.5,
      lines: [
        { amount: 4 },
        {
          amount: 2.5,
          unit: "lb",
          quantity: 0.5,
          imageUrl: "https://m.media-amazon.com/images/I/item.jpg",
        },
      ],
      charges: [],
    });
  } finally {
    await harness.cleanup();
  }
});

test("items stay in their own rows, quantity badges and paid prices win, and shipment totals are not fees", async ({
  page,
}) => {
  const html = await readFile(
    join(fixtures, "amazon-order-details.html"),
    "utf8",
  );
  await page.route("https://www.amazon.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
  await page.route("https://m.media-amazon.com/**", (route) => route.abort());
  await page.goto(ORDER_URL);
  const cable = `<div data-component="itemTitle">
          <a class="a-link-normal" href="/gp/product/B000000002"
            >Synthetic Cable, 1 m</a
          >
        </div>
        <div data-component="unitPrice">
          <span class="a-price"><span class="a-offscreen">$4.50</span></span>
        </div>`;
  expect(html).toContain(cable);
  const edited = html
    // The first item prints no price of its own.
    .replace(
      `<div data-component="unitPrice">
            <span class="a-price"><span class="a-offscreen">$9.99</span></span>
          </div>`,
      "",
    )
    // The second item's quantity badge sits beside an unlinked photo, and a
    // struck-through list price precedes the paid price.
    .replace(
      cable,
      `<span class="product-image__qty">3</span>
        <div>
          <div data-component="itemTitle">
            <a class="a-link-normal" href="/gp/product/B000000002"
              >Synthetic Cable, 1 m</a
            >
          </div>
          <div data-component="unitPrice">
            <span class="a-price a-text-price" data-a-strike="true"
              ><span class="a-offscreen">$6.00</span></span
            >
            <span class="a-price"><span class="a-offscreen">$4.50</span></span>
          </div>
        </div>`,
    )
    .replace(
      '<div class="od-line-item-row">\n        <span>Grand Total:</span>',
      '<div class="od-line-item-row"><span>Total for This Shipment:</span><span>$26.47</span></div><div class="od-line-item-row"><span>Shipment Total:</span><span>$26.47</span></div><div class="od-line-item-row">\n        <span>Grand Total:</span>',
    );
  expect(edited).toContain("Total for This Shipment");
  await page.setContent(edited);
  expect(await page.evaluate(extractAmazonOrder, "test")).toMatchObject({
    ok: true,
    order: {
      grandTotal: 26.47,
      lines: [
        { title: "Synthetic Widget, 2-pack", quantity: 2, amount: null },
        { title: "Synthetic Cable, 1 m", quantity: 3, amount: 13.5 },
      ],
      charges: [
        { kind: "shipping", amount: 5.99 },
        { kind: "discount", amount: -5.99 },
        { kind: "tax", amount: 1.99 },
      ],
    },
  });
});

test("gift card tender preserves the printed total and requires exact reconciliation", async ({
  page,
}) => {
  const html = await readFile(
    join(fixtures, "amazon-order-details.html"),
    "utf8",
  );
  await page.route("https://www.amazon.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
  await page.route("https://m.media-amazon.com/**", (route) => route.abort());
  await page.goto(ORDER_URL);
  const withPayment = (rows: string, total: string) =>
    html
      .replace(
        "<span>Grand Total:</span><span>$26.47</span>",
        "<span>Grand Total:</span><span>" + total + "</span>",
      )
      .replace(
        '<div data-component="chargeSummary">',
        '<div data-component="chargeSummary">' + rows,
      );
  const row = (label: string, amount: string) =>
    `<div class="od-line-item-row"><span>${label}:</span><span>${amount}</span></div>`;
  const gift = row("Gift Card Amount", "-$10.00");
  await page.setContent(withPayment(gift, "$16.47"));
  const partial = await page.evaluate(extractAmazonOrder, "test");
  await page.setContent(
    withPayment(
      row(
        "Gift Card",
        '<span class="a-price"><span class="a-offscreen">-$10.00</span><span aria-hidden="true">-$10.00</span></span>',
      ) +
        "<div hidden>" +
        gift +
        "</div>",
      "$16.47",
    ),
  );
  expect(await page.evaluate(extractAmazonOrder, "test")).toEqual(partial);
  expect(partial).toMatchObject({
    ok: true,
    order: {
      grandTotal: 16.47,
      giftCardApplied: 10,
      lines: [
        { quantity: 2, amount: 19.98 },
        { quantity: 1, amount: 4.5 },
      ],
      charges: [
        { kind: "shipping", amount: 5.99 },
        { kind: "discount", amount: -5.99 },
        { kind: "tax", amount: 1.99 },
      ],
    },
  });
  await page.setContent(
    withPayment(row("Gift Card Amount", "-$26.47"), "$0.00"),
  );
  expect(await page.evaluate(extractAmazonOrder, "test")).toMatchObject({
    ok: true,
    order: { grandTotal: 0, giftCardApplied: 26.47 },
  });
  for (const [rows, total] of [
    [row("Gift Card Amount", "$10.00"), "$16.47"],
    [row("Gift Card Balance", "-$10.00"), "$16.47"],
    [gift + gift, "$6.47"],
    [gift + row("Shop with Points", "-$2.00"), "$14.47"],
  ]) {
    await page.setContent(withPayment(rows!, total!));
    expect(await page.evaluate(extractAmazonOrder, "test")).toEqual({
      ok: false,
      reason: "unsupported_payment",
    });
  }
});

test("refunds require explicit completed gift-card credit, amount, date and event reference", async ({
  page,
}) => {
  const html = await readFile(
    join(fixtures, "amazon-order-details.html"),
    "utf8",
  );
  await page.route("https://www.amazon.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: html }),
  );
  await page.route("https://m.media-amazon.com/**", (route) => route.abort());
  await page.goto(ORDER_URL);
  const issued =
    "Refund issued to your Amazon Gift Card balance $5.00 January 21, 2026 Refund ID: SYN-REF-1";
  await page.setContent(
    html.replace(
      '<div data-component="chargeSummary">',
      `<div data-component="chargeSummary">
      <div class="od-line-item-row">Refund pending: -$5.00</div>
      <div class="od-line-item-row">Refund: $2.00</div>`,
    ) +
      `
    <div data-component="refundDetails">${issued}</div>
    <div data-component="refundDetails">${issued}</div>
    <div data-component="refundDetails">Refund pending to Amazon Gift Card $3.00 January 23, 2026 Refund ID: SYN-REF-2</div>
    <div data-component="refundDetails">Refund issued to credit card $7.00 January 25, 2026 Refund ID: SYN-REF-3</div>
    <div data-component="refundDetails">Refund issued to Amazon Gift Card $2.00 January 25, 2026</div>
    <div data-component="refundDetails">Refund issued to Amazon Gift Card $2.00 Refund ID: SYN-REF-4</div>
    <div data-component="refundDetails" hidden>Refund issued to Amazon Gift Card $2.00 January 25, 2026 Refund ID: SYN-REF-5</div>`,
  );
  expect(await page.evaluate(extractAmazonOrder, "test")).toMatchObject({
    ok: true,
    order: {
      grandTotal: 26.47,
      charges: [{ kind: "shipping" }, { kind: "discount" }, { kind: "tax" }],
      giftCardRefunds: [
        { reference: "SYN-REF-1", amount: 5, creditedAt: "2026-01-21" },
      ],
    },
  });
});

test("explicit history return status requests a server acknowledgment for an unchanged receipt", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    await visit(harness, ORDER_URL);
    await expect.poll(() => harness.mock.requests.length).toBe(1);
    const other = orderId(2);
    const addStatus = (id: string, status: string) =>
      historyCard(id)
        .trim()
        .replace(/<\/div>$/u, status + "</div>");
    await harness.context.route(HISTORY_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          addStatus(
            FIRST_ORDER,
            '<div data-component="returnStatus">Refund issued</div>',
          ) +
          addStatus(
            other,
            '<div data-component="returnStatus">Return started</div>',
          ) +
          addStatus(
            orderId(3),
            '<div data-component="returnStatus">Refund pending</div><div hidden data-component="returnStatus">Refund issued</div>',
          ),
      }),
    );
    harness.mock.respondToHistory = () => ({
      missing: [FIRST_ORDER, FIRST_ORDER],
      held: [],
    });
    await visit(harness, HISTORY_URL);
    await expect.poll(() => harness.mock.requests.length).toBe(2);
    expect(harness.mock.requests[1]).toEqual(harness.mock.requests[0]);
    expect(
      harness.mock.histories[0]?.orders.map(({ returnStatus }) => returnStatus),
    ).toEqual(["refunded", "started", undefined]);
    await expect
      .poll(async () => (await storedCaptures(harness))[0]?.outcome)
      .toBe("replayed");
  } finally {
    await harness.cleanup();
  }
});

test("a history detail failure is throttled across repeated visits", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    let opened = 0;
    await harness.context.route(detailUrl(FIRST_ORDER), (route) => {
      opened++;
      return route.fulfill({
        contentType: "text/html",
        body: "<main>Incomplete order</main>",
      });
    });
    harness.mock.respondToHistory = () => ({
      missing: [FIRST_ORDER],
      held: [],
    });
    const history = await visit(harness, HISTORY_URL);
    await expect
      .poll(async () => (await storedCaptures(harness))[0]?.outcome)
      .toBe("failed");
    for (let visit = 2; visit <= 3; visit++) {
      await history.reload();
      await expect.poll(() => harness.mock.histories.length).toBe(visit);
    }
    expect(opened).toBe(1);
    expect(harness.mock.requests).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("automatic intake sends separate gift card tender and confirmed credit fields", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const html = await readFile(
      join(fixtures, "amazon-order-details.html"),
      "utf8",
    );
    const giftOrder = html
      .replace(
        '<div data-component="chargeSummary">',
        '<div data-component="chargeSummary"><div class="od-line-item-row">Gift Card Amount: -$10.00</div>',
      )
      .replace("$26.47", "$16.47")
      .replace(
        "</body>",
        `
      <div data-component="refundDetails">Refund issued to your Amazon Gift Card balance $5.00 January 21, 2026 Refund ID: SYN-REF-1</div>
      </body>`,
      );
    await harness.context.route(ORDER_URL, (route) =>
      route.fulfill({ contentType: "text/html", body: giftOrder }),
    );
    await visit(harness, ORDER_URL);
    await expect.poll(() => harness.mock.requests.length).toBe(1);
    expect(harness.mock.requests[0]).toMatchObject({
      grandTotal: 16.47,
      giftCardApplied: 10,
      giftCardRefunds: [
        { reference: "SYN-REF-1", amount: 5, creditedAt: "2026-01-21" },
      ],
      charges: [{ kind: "shipping" }, { kind: "discount" }, { kind: "tax" }],
    });
  } finally {
    await harness.cleanup();
  }
});

test("a timed-out history load cannot capture when the inactive tab eventually finishes", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const next = orderId(2);
    await harness.context.route(HISTORY_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: historyCard(FIRST_ORDER) + historyCard(next),
      }),
    );
    let release: () => void = () => {};
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let opened = 0;
    const html = await readFile(
      join(fixtures, "amazon-order-details.html"),
      "utf8",
    );
    await harness.context.route(
      "https://www.amazon.com/gp/your-account/order-details**",
      async (route) => {
        opened++;
        await stalled;
        await route.fulfill({ contentType: "text/html", body: html });
      },
    );
    harness.mock.respondToHistory = () => ({
      missing: [FIRST_ORDER, next],
      held: [],
    });
    await visit(harness, HISTORY_URL);
    await expect.poll(() => opened).toBe(1);
    // The route has started navigating, but deliberately outlasts the load deadline.
    await new Promise((resolve) => setTimeout(resolve, 16_000));
    release();
    await expect
      .poll(() =>
        harness.context
          .pages()
          .some((tab) => tab.url() === detailUrl(FIRST_ORDER)),
      )
      .toBe(true);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(0);
    expect(opened).toBe(1);
  } finally {
    await harness.cleanup();
  }
});

const freshFixture = `
 <h2>Delivered January 16</h2>
 <section id="order-summary">
 <div class="a-row">Order #: ${FIRST_ORDER} Ordered January 15, 2026 2:34PM</div>
 <div class="a-row">Item(s) Subtotal: $24.47</div>
 <div class="a-row">Delivery Fee: $9.99 $0.00</div>
 <div class="a-row">Bag Fee: $0.50</div>
 <div class="a-row">Driver tip: $1.50</div>
 <div class="a-row">Grand Total: $26.47</div></section>
 <section hidden id="item-list-page">Items in your order (1)
 <div class="ufpo-item-list-table"><div id="B000000001-item-grid-row">
 <img src="https://m.media-amazon.com/images/W/example/images/I/sample.jpg">
 <div class="a-span11"><div role="gridcell"><a href="/gp/product/B000000001">Test fruit</a></div>
 <div role="gridcell">2.5 lb</div><div role="gridcell">2.5 lb ($9.79/lb)</div><div role="gridcell">$24.47</div></div></div></div></section>`;
test("Fresh holds unsupported payment details and mismatched item counts", async ({
  page,
}) => {
  const url =
    "https://www.amazon.com/uff/your-account/order-details?orderID=" +
    FIRST_ORDER;
  await page.route("https://www.amazon.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: freshFixture }),
  );
  await page.route("https://m.media-amazon.com/**", (route) => route.abort());
  await page.goto(url);
  const read = () =>
    page.evaluate(
      `(${freshReceipt.toString()})("test", ${JSON.stringify(url)})`,
    );
  await page
    .locator("#order-summary")
    .evaluate((el) => el.append("Payment methods Gift Card: $26.47"));
  expect(await read()).toEqual({ ok: false, reason: "unsupported_payment" });
  await page.setContent(freshFixture.replace("Delivered", "Arriving"));
  expect(await read()).toEqual({ ok: false, reason: "incomplete_receipt" });
  await page.setContent(freshFixture.replace("(1)", "(2)"));
  expect(await read()).toEqual({ ok: false, reason: "incomplete_receipt" });
});
test("late Fresh cards retain thumbnails locally and send only balanced receipts", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const path = "/uff/your-account/order-details";
    const card = historyCard(FIRST_ORDER, path).replace(
      'alt=""',
      'alt="Test fruit" src="https://m.media-amazon.com/images/I/sample.jpg"',
    );
    await harness.context.route(HISTORY_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body:
          '<main></main><script>setTimeout(()=>document.querySelector("main").innerHTML=' +
          JSON.stringify(card) +
          ",350)</script>",
      }),
    );
    await harness.context.route(
      "https://www.amazon.com" + path + "**",
      (route) =>
        route.fulfill({
          contentType: "text/html",
          body: freshFixture,
        }),
    );
    harness.mock.respondToHistory = () => ({
      held: [],
      missing: [FIRST_ORDER],
    });
    const current = await visit(harness, HISTORY_URL);
    await current.bringToFront();
    await options.reload();
    await expect.poll(() => harness.mock.requests.length).toBe(1);
    await expect(options.locator("#orders")).toContainText("Test fruit");
    await expect(options.locator("#result")).toContainText("1 of 1");
    const manifest = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    ) as { version: string };
    await expect(options.locator("#build")).toContainText(
      "v" + manifest.version + " · ",
    );
    await expect(options.locator("#build")).toHaveText(
      / · [a-f0-9]{8,}( · dirty)?$/u,
    );
    expect(harness.mock.histories[0]?.orders[0]).toMatchObject({
      kind: "Fresh",
    });
    expect(harness.mock.histories[0]?.orders[0]).not.toHaveProperty("previews");
    expect(harness.mock.requests[0]).toMatchObject({
      grandTotal: 26.47,
      charges: [
        { kind: "fee", amount: 0.5 },
        { kind: "tip", amount: 1.5 },
      ],
      lines: [
        {
          quantity: 2.5,
          unit: "lb",
          imageUrl: "https://m.media-amazon.com/images/I/sample.jpg",
        },
      ],
    });
  } finally {
    await harness.cleanup();
  }
});

test("approved visited pages send only order-bound evidence with no receipt replay", async () => {
  const h = await launch("consented");
  try {
    const options = await connect(h);
    await options.locator("#retailers button").click();
    await visit(h, detailUrl(FIRST_ORDER));
    await expect.poll(() => h.mock.requests.length).toBe(1);
    const open = async (path: string, body: string) => {
      const url = "https://www.amazon.com" + path;
      await h.context.route(url, (r) =>
        r.fulfill({ contentType: "text/html", body }),
      );
      return visit(h, url);
    };
    const product =
      '<input id="ASIN" value="B000000001"><span id="productTitle">Test fruit</span><div id="productOverview_feature_div"><table><tr><td>Brand</td><td>Orchard</td></tr></table></div><img id="landingImage" src="https://m.media-amazon.com/images/I/fruit.jpg?discard=1"><span>PRIVATE</span>';
    await open("/dp/B000000001", product);
    await options.bringToFront();
    await options.locator("#settings summary").click();
    for (const name of [
      "Products from captured orders",
      "Package tracking",
      "Returns and refund status",
      "Order-linked gift card activity",
    ]) {
      await options.getByLabel(name).check();
      await expect(options.getByLabel(name)).toBeChecked();
    }
    await open("/dp/B000000009", product.replace("B000000001", "B000000009"));
    await open(
      "/dp/B000000001?variant=2",
      product.replace("B000000001", "B000000009"),
    );
    await open("/dp/B000000001?ok=1", product);
    await expect.poll(() => h.mock.evidence.length).toBe(1);
    expect(h.mock.evidence[0]).toEqual({
      kind: "product",
      orderId: FIRST_ORDER,
      asin: "B000000001",
      title: "Test fruit",
      brand: "Orchard",
      imageUrl: "https://m.media-amazon.com/images/I/fruit.jpg",
    });
    await open(
      "/progress-tracker/package?orderId=" + FIRST_ORDER + "&packageIndex=2",
      "<h1>Delivered December 1</h1><div>Tracking ID: wrong123</div>" +
        '<a href="/gp/your-account/order-details?orderId=111-0000000-0000002">View order details</a>',
    );
    await open(
      "/progress-tracker/package?orderId=" + FIRST_ORDER,
      '<h1>Track package</h1><a href="/your-orders/order-details?orderID=' +
        FIRST_ORDER +
        '">Order</a><div id="tracking-page">' +
        FIRST_ORDER +
        '<div id="primaryStatus">Out for delivery</div><div>Tracking ID: example123</div></div>',
    );
    await expect.poll(() => h.mock.evidence.length).toBe(2);
    expect(h.mock.evidence[1]).toMatchObject({ tracking: "EXAMPLE123" });
    await open(
      "/spr/returns/details",
      '<section data-return-id="RET12345">' +
        FIRST_ORDER +
        '<h1>Refund issued</h1><div class="refund-amount">$2.50</div></section>',
    );
    await expect.poll(() => h.mock.evidence.length).toBe(3);
    await open(
      "/gc/balance",
      '<table id="gcActivityTable"><tbody><tr data-transaction-id="TEST1234"><td>January 15, 2026</td><td>' +
        FIRST_ORDER +
        '</td><td>+$2.50</td><td>$98.12</td></tr><tr data-transaction-id="TEST1235"><td>January 15, 2026</td><td>' +
        FIRST_ORDER +
        '</td><td>- $5.50</td><td>$92.62</td></tr><tr data-transaction-id="TEST1236"><td>January 15, 2026</td><td>' +
        FIRST_ORDER +
        "</td><td>+$-1.00</td><td>$91.62</td></tr><tr><td>PRIVATE</td></tr></tbody></table>",
    );
    await expect.poll(() => h.mock.evidence.length).toBe(5);
    expect(h.mock.evidence.slice(1)).toEqual([
      {
        kind: "shipment",
        orderId: FIRST_ORDER,
        tracking: "EXAMPLE123",
        status: "out_for_delivery",
      },
      {
        kind: "return",
        orderId: FIRST_ORDER,
        reference: "RET12345",
        status: "refunded",
        amount: 2.5,
      },
      {
        kind: "gift_card",
        orderId: FIRST_ORDER,
        reference: "TEST1234",
        amount: 2.5,
        occurredAt: "2026-01-15",
      },
      {
        kind: "gift_card",
        orderId: FIRST_ORDER,
        reference: "TEST1235",
        amount: -5.5,
        occurredAt: "2026-01-15",
      },
    ]);
    expect(h.mock.requests).toHaveLength(1);
  } finally {
    await h.cleanup();
  }
});

test("a saved list can identify a product without opening receipts and disconnect clears that scope", async () => {
  const h = await launch("consented");
  try {
    const options = await connect(h);
    await options.locator("#retailers button").click();
    await options.locator("#settings summary").click();
    const toggle = options.getByLabel("Products from captured orders");
    await toggle.check();
    await visit(h, HISTORY_URL);
    await expect.poll(() => h.mock.histories.length).toBe(1);
    await expect
      .poll(() =>
        h.worker.evaluate(
          async () =>
            (await chrome.storage.local.get("summaries"))["summaries"],
        ),
      )
      .toEqual([
        { orderId: FIRST_ORDER, kind: "Amazon", products: ["B000000001"] },
      ]);
    const url = "https://www.amazon.com/dp/B000000001";
    await h.context.route(url, (r) =>
      r.fulfill({
        contentType: "text/html",
        body: '<input id="ASIN" value="B000000001"><span id="productTitle">Test fruit</span>',
      }),
    );
    await visit(h, url);
    await expect.poll(() => h.mock.evidence.length).toBe(1);
    expect(h.mock.requests).toHaveLength(0);
    await options.bringToFront();
    await options.locator("#disconnect").click();
    await expect
      .poll(() =>
        h.worker.evaluate(
          async () =>
            (await chrome.storage.local.get("summaries"))["summaries"],
        ),
      )
      .toBeUndefined();
  } finally {
    await h.cleanup();
  }
});

test("visited list fills only approved gaps, rechecks and closes its own tabs", async () => {
  const h = await launch("consented");
  try {
    const options = await connect(h);
    await options.locator("#retailers button").click();
    await options.locator("#settings summary").click();
    for (const name of [
      "Products from captured orders",
      "Package tracking",
      "Returns and refund status",
      "Order-linked gift card activity",
    ])
      await options.getByLabel(name).check();
    const id = FIRST_ORDER;
    const tracking = "/progress-tracker/package?orderId=" + id;
    const ret = "/spr/returns/details?orderID=" + id;
    const card = historyCard(id).replace(
      '<div class="order-header">',
      '<a href="' +
        tracking +
        '">Track</a><a href="' +
        ret +
        '">Return</a><a href="/spr/returns/details?orderID=' +
        orderId(8) +
        '">Other</a><div class="order-header">',
    );
    const opened: string[] = [];
    const pages: Record<string, string> = {
      [tracking]:
        '<div id="tracking-page">' +
        id +
        '<div id="primaryStatus">Out for delivery</div><div>Tracking ID: example123</div></div>',
      [ret]:
        '<section data-return-id="RET12345">' +
        id +
        '<h1>Refund issued</h1><div class="refund-amount">$2.50</div></section>',
      "/gc/balance":
        '<table id="gcActivityTable"><tbody><tr data-transaction-id="TEST1234"><td>January 15, 2026</td><td>' +
        id +
        "</td><td>+$2.50</td></tr></tbody></table>",
      "/dp/B000000001":
        '<input id="ASIN" value="B000000001"><span id="productTitle">Test fruit</span>',
    };
    await h.context.route("https://www.amazon.com/**", (r) => {
      const url = new URL(r.request().url());
      const path = url.pathname + url.search;
      if (url.href === HISTORY_URL)
        return r.fulfill({ contentType: "text/html", body: card });
      opened.push(path);
      return r.fulfill({ contentType: "text/html", body: pages[path] ?? "" });
    });
    h.mock.respondToHistory = () => {
      const need = h.mock.evidence.length < 4;
      return {
        missing: [],
        held: [],
        gaps: [
          {
            orderId: id,
            products: need ? ["B000000001", "B000000009"] : [],
            shipment: need,
            return: need,
            gift_card: need,
            review: false,
          },
        ],
      };
    };
    const before = h.context.pages().length;
    const list = await visit(h, HISTORY_URL);
    await expect.poll(() => h.mock.evidence.length, { timeout: 15000 }).toBe(4);
    await expect.poll(() => h.mock.histories.length).toBe(2);
    expect(h.context.pages()).toHaveLength(before + 1);
    expect(opened.sort()).toEqual(Object.keys(pages).sort());
    expect(JSON.stringify(h.mock.histories)).not.toContain("progress-tracker");
    await list.reload();
    await expect.poll(() => h.mock.histories.length).toBe(3);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(opened).toHaveLength(4);
    expect(h.mock.requests).toHaveLength(0);
  } finally {
    await h.cleanup();
  }
});

test("unresolved product gaps stay pending and do not reopen on refresh", async () => {
  const h = await launch("consented");
  try {
    const options = await connect(h);
    await options.locator("#retailers button").click();
    await options.locator("#settings summary").click();
    await options.getByLabel("Products from captured orders").check();
    const opened: string[] = [];
    await h.context.route("https://www.amazon.com/**", (route) => {
      const url = route.request().url();
      if (url === HISTORY_URL)
        return route.fulfill({
          contentType: "text/html",
          body: historyCard(FIRST_ORDER) + historyCard(orderId(2)),
        });
      opened.push(url);
      return route.fulfill({
        contentType: "text/html",
        body: '<input id="ASIN" value="B000000001"><span id="productTitle">Example</span>',
      });
    });
    h.mock.respondToHistory = ({ orders }) => ({
      missing: [],
      held: [],
      gaps: orders.map((o) => ({
        orderId: o.orderId,
        products: ["B000000001"],
        shipment: false,
        return: false,
        gift_card: true,
        review: o.orderId === FIRST_ORDER,
      })),
    });
    const list = await visit(h, HISTORY_URL);
    await expect.poll(() => h.mock.histories.length).toBe(2);
    expect(h.mock.evidence).toHaveLength(2);
    const progress = () =>
      h.worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        const key = "history:" + tab?.id;
        return (await chrome.storage.session.get(key))[key];
      });
    await expect.poll(progress).toMatchObject({
      message: "2 checked · 0 complete · 1 pending · 1 needs review",
    });
    await list.reload();
    await expect.poll(() => h.mock.histories.length).toBe(3);
    await expect.poll(progress).toMatchObject({
      message: "2 checked · 0 complete · 1 pending · 1 needs review",
    });
    expect(opened).toEqual(["https://www.amazon.com/dp/B000000001"]);
  } finally {
    await h.cleanup();
  }
});

test("a saved order discovers its package link without resending the receipt", async () => {
  const h = await launch("consented");
  try {
    const options = await connect(h);
    await options.locator("#retailers button").click();
    await options.locator("#settings summary").click();
    await options.getByLabel("Package tracking").check();
    const tracking = "/progress-tracker/package?orderId=" + FIRST_ORDER;
    const opened: string[] = [];
    await h.context.route("https://www.amazon.com/**", (route) => {
      const url = route.request().url();
      if (url === HISTORY_URL)
        return route.fulfill({
          contentType: "text/html",
          body: historyCard(FIRST_ORDER).replace(
            '<div class="order-header">',
            '<div class="shipment-status">Shipped</div><div class="order-header">',
          ),
        });
      opened.push(url);
      return route.fulfill({
        contentType: "text/html",
        body:
          url === detailUrl(FIRST_ORDER)
            ? '<a href="' + tracking + '">Track</a>'
            : "<h1>Delivered  February 12</h1><section>Tracking ID: example123</section>" +
              '<a href="/gp/your-account/order-details?orderId=' +
              FIRST_ORDER +
              '">View order details</a>',
      });
    });
    h.mock.respondToHistory = () => ({
      missing: [],
      held: [],
      gaps: [
        {
          orderId: FIRST_ORDER,
          products: [],
          shipment: !h.mock.evidence.length,
          return: false,
          gift_card: false,
          review: false,
        },
      ],
    });
    await visit(h, HISTORY_URL);
    await expect.poll(() => h.mock.evidence.length).toBe(1);
    expect(h.mock.requests).toHaveLength(0);
    expect(opened).toEqual([
      detailUrl(FIRST_ORDER),
      "https://www.amazon.com" + tracking,
    ]);
  } finally {
    await h.cleanup();
  }
});

test("tracking links cannot consume the entire supporting page budget", () => {
  const id = FIRST_ORDER;
  const products = ["B000000001"];
  const links = Array.from(
    { length: 12 },
    (_, i) =>
      "https://www.amazon.com/progress-tracker/package?orderId=" +
      id +
      "&packageIndex=" +
      i,
  );
  const { jobs } = planEvidence(
    [
      {
        orderId: id,
        kind: "Amazon",
        url: detailUrl(id),
        orderedAt: null,
        total: null,
        products,
        links,
        hasPackage: true,
      },
    ],
    [
      {
        orderId: id,
        products,
        shipment: true,
        return: false,
        gift_card: true,
        review: false,
      },
    ],
    {
      connection: null,
      captures: [],
      summaries: [],
      approvals: {
        amazon: {
          approvedAt: "",
          evidence: { shipment: true, product: true, gift_card: true },
        },
      },
    },
  );
  expect(jobs.slice(0, 3).map((j) => j.kind)).toEqual([
    "shipment",
    "gift_card",
    "product",
  ]);
  expect(jobs.filter((j) => j.kind === "shipment").map((j) => j.url)).toEqual(
    links,
  );
});

test("payment review survives the automatic recheck and cooldown", async () => {
  const h = await launch("consented");
  try {
    const options = await connect(h);
    await options.locator("#retailers button").click();
    await options.locator("#settings summary").click();
    await options.getByLabel("Products from captured orders").check();
    const html = await readFile(
      join(fixtures, "amazon-order-details.html"),
      "utf8",
    );
    await h.context.route(HISTORY_URL, (r) =>
      r.fulfill({ contentType: "text/html", body: historyCard(FIRST_ORDER) }),
    );
    await h.context.route(detailUrl(FIRST_ORDER), (r) =>
      r.fulfill({
        contentType: "text/html",
        body: html.replace(
          '<div data-component="chargeSummary">',
          '<div data-component="chargeSummary"><div class="od-line-item-row">Gift Card Amount: -$10.00</div>',
        ),
      }),
    );
    h.mock.respondToHistory = () => ({
      missing: [FIRST_ORDER],
      held: [],
      gaps: [],
    });
    const list = await visit(h, HISTORY_URL);
    const progress = () =>
      h.worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        const key = "history:" + tab?.id;
        return (await chrome.storage.session.get(key))[key];
      });
    for (const checks of [2, 3]) {
      if (checks === 3) await list.reload();
      await expect.poll(() => h.mock.histories.length).toBe(checks);
      await expect.poll(progress).toMatchObject({
        message: "1 checked · 0 complete · 1 needs review",
        states: { [FIRST_ORDER]: "Payment needs review" },
      });
    }
    expect(h.mock.requests).toHaveLength(0);
  } finally {
    await h.cleanup();
  }
});

test("a same-order rewrite finishes the managed receipt and advances the list", async () => {
  const h = await launch("consented");
  try {
    const options = await connect(h);
    await options.locator("#retailers button").click();
    const next = orderId(2);
    const list = "https://www.amazon.com/your-orders/orders/ref=test";
    await h.context.route(list, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: historyCard(FIRST_ORDER) + historyCard(next),
      }),
    );
    const html = await readFile(
      join(fixtures, "amazon-order-details.html"),
      "utf8",
    );
    await h.context.route(detailUrl(FIRST_ORDER), (route) =>
      route.fulfill({
        contentType: "text/html",
        body: html.replace(
          "<head>",
          '<head><script>history.replaceState(null,"","/your-orders/order-details?orderID=' +
            FIRST_ORDER +
            '&ref=test")</script>',
        ),
      }),
    );
    h.mock.respondToHistory = () => ({
      missing: [FIRST_ORDER, next],
      held: [],
    });
    await visit(h, list);
    await expect
      .poll(() => h.mock.requests.map((r) => r.orderId), { timeout: 15000 })
      .toEqual([FIRST_ORDER, next]);
    await expect
      .poll(() =>
        h.context.pages().some((p) => p.url().includes("/order-details")),
      )
      .toBe(false);
  } finally {
    await h.cleanup();
  }
});

test("disabled checks and absent packages do not keep a saved order pending", () => {
  const order = {
    orderId: FIRST_ORDER,
    kind: "Amazon" as const,
    url: detailUrl(FIRST_ORDER),
    orderedAt: null,
    total: null,
    products: ["B000000001"],
    links: [] as string[],
    hasPackage: false,
  };
  const gap = {
    orderId: FIRST_ORDER,
    products: order.products,
    shipment: true,
    return: true,
    gift_card: true,
    review: false,
  };
  const state = {
    connection: null,
    captures: [],
    summaries: [],
    approvals: { amazon: { approvedAt: "", evidence: { shipment: true } } },
  };
  expect(planEvidence([order], [gap], state).statuses[FIRST_ORDER]).toBe(
    "Complete",
  );
  const tracking =
    "https://www.amazon.com/progress-tracker/package/ref=test?orderId=" +
    FIRST_ORDER;
  expect(
    planEvidence(
      [{ ...order, hasPackage: true, links: [tracking] }],
      [gap],
      state,
    ).jobs,
  ).toEqual([{ kind: "shipment", url: tracking, ids: [FIRST_ORDER] }]);
});

test("managed rewrites keep the merchant, order and package identity", () => {
  const root = "https://www.amazon.com";
  const track = root + "/progress-tracker/package";
  const query = "?orderID=" + FIRST_ORDER + "&packageIndex=1";
  expect(
    sameDestination(track + query, track + "/ref=test" + query + "&ref=extra"),
  ).toBe(true);
  expect(
    sameDestination(track + query, track + query.replace("Index=1", "Index=2")),
  ).toBe(false);
  expect(
    sameDestination(ORDER_URL, root + "/gp/css/summary/edit.html" + query),
  ).toBe(true);
  expect(sameDestination(ORDER_URL, root + "/fopo/order-details" + query)).toBe(
    false,
  );
  expect(sameDestination(ORDER_URL, detailUrl(orderId(2)))).toBe(false);
});
