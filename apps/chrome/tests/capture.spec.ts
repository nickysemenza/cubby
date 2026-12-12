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

import { extractAmazonOrder } from "../src/extract-amazon.ts";
import { RETAILERS } from "../src/retailers.ts";
import { startMockCubby, type MockCubby } from "./mock-cubby.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const fixtures = join(root, "tests", "fixtures");

const ORDER_URL =
  "https://www.amazon.com/gp/your-account/order-details?orderID=111-0000000-0000001&ref=ppx_yo_dt_b_order_details_o00";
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
    if (path === "/gp/your-account/order-details")
      return route.fulfill({ contentType: "text/html", body: orderHtml });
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
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(0);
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
    await options.reload();
    await expect(options.locator("#captures a").first()).toHaveAttribute(
      "href",
      new URL(
        "/search?q=111-0000000-0000001",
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

test("manual capture works on an already open order and holds gift card payments", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    const page = await visit(harness, ORDER_URL);
    await options.locator("#retailers button").click();
    await page.bringToFront();
    await options.reload();
    await expect(options.locator("#capture")).toBeVisible();
    await options
      .locator("#capture")
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(options.locator("#result")).toContainText("Sent");
    await expect(options.locator("#order a")).toHaveText(
      "111-0000000-0000001 ↗",
    );
    await page.evaluate(() => {
      const total = Array.from(document.querySelectorAll("span")).find(
        (node) => node.textContent === "Grand Total:",
      )!;
      const payment = total.parentElement!.cloneNode(true) as HTMLElement;
      payment.innerHTML = "<span>Gift Card Amount:</span><span>-$26.47</span>";
      total.parentElement!.before(payment);
      total.nextElementSibling!.textContent = "$0.00";
    });
    await options
      .locator("#capture")
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(options.locator("#result")).toContainText("Nothing sent");
    expect(harness.mock.requests).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});

test("order history previews locally and grocery capture reads hidden weights once approved", async () => {
  const harness = await launch("consented");
  try {
    const options = await connect(harness);
    await options.locator("#retailers button").click();
    const id = "111-0000000-0000002";
    const path = "/fopo/order-details?orderID=" + id;
    const history = "https://www.amazon.com/gp/css/order-history";
    const receipt = "https://www.amazon.com" + path;
    await harness.context.route(history, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<div class="order-card"><div class="order-header"><span class="aok-break-word">January 15, 2026</span><span class="aok-break-word">$6.50</span>${id}<a href="${path}&ref=discard">Details</a></div><a href="/dp/B000000001"><img/></a></div><a href="/dp/B000000003">Recommendation</a>`,
      }),
    );
    await harness.context.route(receipt, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<div id="f3_food_ItemList"><div class="a-row a-spacing-base"><a href="/dp/B000000001">Fixture beans</a><span>$4.00</span><span>Qty: 1</span><span>$1.00 promotions applied</span></div><div hidden><div class="a-row a-spacing-base"><a href="/dp/B000000002">Fixture produce</a><img src="https://m.media-amazon.com/images/W/test/images/I/item.jpg?private"><span>$2.50</span><span>Qty: 0.5 lb</span><span>$5.00/lb</span></div></div></div><div id="f3_food_WfmInStoreOrderSummary">Order #: ${id} Purchased Thursday, January 15, 2026 Total Savings -$1.00 Grand Total $6.50 Payment Methods Private</div>`,
      }),
    );
    const list = await visit(harness, history);
    await list.bringToFront();
    await options.reload();
    await expect(options.locator("#orders a")).toHaveAttribute("href", receipt);
    await expect(options.locator("#orders")).toContainText("Whole Foods");
    const page = await visit(harness, receipt);
    await page.bringToFront();
    await options.reload();
    await expect(options.locator("#grocery")).toBeVisible();
    expect(harness.mock.requests).toHaveLength(0);
    await options
      .locator("#grocery")
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(options.locator("#capture")).toBeVisible();
    await page.reload();
    await expect.poll(() => harness.mock.requests.length).toBe(1);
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
    await page
      .locator("[hidden]")
      .first()
      .evaluate((e) => e.remove());
    await options
      .locator("#capture")
      .evaluate((button: HTMLButtonElement) => button.click());
    await expect(options.locator("#result")).toContainText("Nothing sent");
    expect(harness.mock.requests).toHaveLength(1);
  } finally {
    await harness.cleanup();
  }
});
