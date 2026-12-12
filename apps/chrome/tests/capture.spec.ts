import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  RETAILER_INTAKE_RETAILERS,
  retailerIntakeSubmission,
} from "@cubby/schemas/retailer-intake";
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
    "Active for Example Retailer",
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
    await expect(options.locator("#retailers")).toContainText("Amazon: off");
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
      "Amazon: capturing order pages you open",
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
    await expect(options.locator("#captures")).toContainText(
      "111-0000000-0000001 · Already in Cubby",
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
    await expect(options.locator("#retailers")).toContainText("Amazon: off");
    await visit(harness, ORDER_URL);
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    expect(harness.mock.requests).toHaveLength(0);

    await options
      .getByRole("button", { name: "Allow Amazon order pages" })
      .click();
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

test("the checked-in Safari preprocessing script is current", async () => {
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(
    process.execPath,
    ["--no-warnings", join(root, "scripts/build.ts"), "--check"],
    { encoding: "utf8" },
  );
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
});

test("the Safari preprocessing script yields a valid iOS intake payload", async ({
  page,
}) => {
  const orderHtml = await readFile(
    join(fixtures, "amazon-order-details.html"),
    "utf8",
  );
  await page.route("https://www.amazon.com/**", (route) =>
    route.fulfill({ contentType: "text/html", body: orderHtml }),
  );
  await page.route("https://m.media-amazon.com/images/I/**", (route) =>
    route.fulfill({ status: 404, body: "" }),
  );
  await page.goto(ORDER_URL);
  await page.addScriptTag({
    content: await readFile(
      join(root, "build", "ios", "CubbyCaptureSharePreprocessing.js"),
      "utf8",
    ),
  });
  const result = await page.evaluate(
    () =>
      new Promise<{ cubbyRetailerIntake: { ok: boolean; order?: unknown } }>(
        (resolve) => {
          (
            globalThis as unknown as {
              ExtensionPreprocessingJS: {
                run(args: { completionFunction: (value: never) => void }): void;
              };
            }
          ).ExtensionPreprocessingJS.run({ completionFunction: resolve });
        },
      ),
  );
  expect(result.cubbyRetailerIntake.ok).toBe(true);
  const submission = retailerIntakeSubmission.safeParse({
    version: 1,
    client: "ios_share",
    vendorAccountId: "VACCT-AAAA",
    order: result.cubbyRetailerIntake.order,
  });
  expect(submission.success).toBe(true);
  expect(submission.data?.order.extractorVersion).toMatch(/^amazon-ios-/u);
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
