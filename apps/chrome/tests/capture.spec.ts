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
const SECOND_ORDER = "111-0000000-0000002";
/** A Your Orders card: an order the member has not opened. */
const historyCard = (id: string, path = "/gp/your-account/order-details") => `
<div class="order-card">
  <div class="order-header">
    <span class="aok-break-word">January 15, 2026</span>
    <span class="aok-break-word">$26.47</span>
    ${id}<a href="${path}?orderID=${id}">Details</a>
  </div>
  <a href="/dp/B000000001"><img width="50" height="50" alt=""></a>
  <a href="/progress-tracker/package?orderId=${id}">Track package</a>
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
        body: historyCard(FIRST_ORDER) + historyCard(SECOND_ORDER),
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

/** The search for an order number on the connected Cubby. */
const cubbyOrder = (harness: Harness, id: string) =>
  harness.mock.origin + "/search?q=" + id;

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
    expect(await storedCaptures(harness)).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("after opt-in, every visit to an order page is sent and Cubby replays an unchanged one", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);

    // Host access alone is not approval: nothing until the member opts in.
    await visit(harness, ORDER_URL);
    await visit(harness, HISTORY_URL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(0);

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

    // Revisiting an unchanged order sends it again: Cubby's replay, not a
    // local cache, decides that nothing changed.
    await visit(harness, ORDER_URL);
    await expect.poll(() => harness.mock.requests.length).toBe(2);
    await expect
      .poll(async () => (await storedCaptures(harness))[0]?.outcome)
      .toBe("replayed");
    expect(harness.mock.requests[1]).toEqual(harness.mock.requests[0]);
    expect(harness.mock.orders.size).toBe(1);
    await options.bringToFront();
    await options.reload();
    await expect(options.locator("#captures a").first()).toHaveAttribute(
      "href",
      cubbyOrder(harness, FIRST_ORDER),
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
    ).toHaveAttribute("href", cubbyOrder(harness, FIRST_ORDER));
    expect(harness.mock.requests).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("an order list or supporting page is never read, and no tab is opened", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    await expect(options.locator("#retailers")).toContainText(
      "Turn off Amazon",
    );
    await harness.context.route(
      /^https:\/\/www\.amazon\.com\/(?:progress-tracker|dp)\//u,
      (route) =>
        route.fulfill({
          contentType: "text/html",
          body: historyCard(FIRST_ORDER),
        }),
    );
    const opened: string[] = [];
    harness.context.on("page", (page) => opened.push(page.url()));
    const list = await visit(harness, HISTORY_URL);
    await list.bringToFront();
    await visit(
      harness,
      "https://www.amazon.com/progress-tracker/package?orderId=" + FIRST_ORDER,
    );
    await visit(harness, "https://www.amazon.com/dp/B000000001");
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS * 2));
    expect(harness.mock.requests).toHaveLength(0);
    expect(harness.mock.rawBodies).toHaveLength(0);
    // Only the three pages this test opened itself.
    expect(opened).toHaveLength(3);
    expect(
      harness.context.pages().filter((page) => page.url().includes("orderID")),
    ).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("a connection code for a Cubby this build was not configured for is refused", async () => {
  const harness = await launch("store");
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
        approvals: { amazon: { approvedAt: new Date().toISOString() } },
      });
    }, harness.mock.token);
    const options = await openOptions(harness);
    await expect(options.locator("#connection-status")).toHaveText(
      "Not connected.",
    );
    await visit(harness, ORDER_URL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(blockedRequests).toHaveLength(0);
    expect(harness.mock.requests).toHaveLength(0);
  } finally {
    await harness.cleanup();
  }
});

test("Whole Foods receipts capture automatically after separate approval", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const id = SECOND_ORDER;
    const receipt = "https://www.amazon.com/fopo/order-details?orderID=" + id;
    await harness.context.route(receipt, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<div id="f3_food_ItemList"><div class="a-row a-spacing-base"><a href="/dp/B000000001">Fixture beans</a><span>$4.00</span><span>Qty: 1</span><span>$1.00 promotions applied</span></div><div hidden><div class="a-row a-spacing-base"><a href="/dp/B000000002">Fixture produce</a><img src="https://m.media-amazon.com/images/W/test/images/I/item.jpg?private"><span>$2.50</span><span>Qty: 0.5 lb</span><span>$5.00/lb</span></div></div></div><div id="f3_food_WfmInStoreOrderSummary">Order #: ${id} Purchased Thursday, January 15, 2026 Total Savings -$1.00 Grand Total $6.50 Payment Methods Private</div>`,
      }),
    );
    // Amazon approval alone does not cover Whole Foods.
    const page = await visit(harness, receipt);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(0);
    await page.bringToFront();
    await options.reload();
    await expect(options.locator("#grocery")).toBeVisible();
    await options
      .locator("#grocery")
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect.poll(() => harness.mock.requests.length).toBe(1);
    expect(harness.mock.requests[0]).toMatchObject({
      orderId: id,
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

test("a visited Fresh receipt sends only a balanced receipt", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const url =
      "https://www.amazon.com/uff/your-account/order-details?orderID=" +
      FIRST_ORDER;
    await harness.context.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: freshFixture }),
    );
    const current = await visit(harness, url);
    await expect.poll(() => harness.mock.requests.length).toBe(1);
    await current.bringToFront();
    await options.reload();
    await expect(options.locator("#orders")).toContainText("Fresh order");
    await expect(options.locator("#result")).toHaveText("Sent");
    const manifest = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    ) as { version: string };
    await expect(options.locator("#build")).toContainText(
      "v" + manifest.version + " · ",
    );
    await expect(options.locator("#build")).toHaveText(
      / · [a-f0-9]{8,}( · dirty)?$/u,
    );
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
