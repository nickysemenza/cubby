import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  chromium,
  expect,
  type BrowserContext,
  type Page,
  type Worker,
} from "@playwright/test";

import { PNG, startMockCubby, type MockCubby } from "./mock-cubby.ts";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const dist = join(root, "dist");
export const fixtures = join(root, "tests", "fixtures");

export const FIRST_ORDER = "111-0000000-0000001";
export const SECOND_ORDER = "111-0000000-0000002";
export const ORDER_URL = `https://www.amazon.com/gp/your-account/order-details?orderID=${FIRST_ORDER}&ref=ppx_yo_dt_b_order_details_o00`;
export const HISTORY_URL = "https://www.amazon.com/gp/css/order-history";
export const SEARCH_URL = "https://www.amazon.com/s?k=synthetic";
/** Long enough for an unwanted request to have reached the mock. */
export const QUIET_MS = 1_500;

/** A Your Orders card: an order the member has not opened. */
export const historyCard = (
  id: string,
  path = "/gp/your-account/order-details",
) => `
<div class="order-card">
  <div class="order-header">
    <span class="aok-break-word">January 15, 2026</span>
    <span class="aok-break-word">$26.47</span>
    ${id}<a href="${path}?orderID=${id}">Details</a>
  </div>
  <a href="/dp/B000000001"><img width="50" height="50" alt=""></a>
  <a href="/progress-tracker/package?orderId=${id}">Track package</a>
</div>`;

export type Harness = {
  context: BrowserContext;
  worker: Worker;
  extensionId: string;
  mock: MockCubby;
  /** Serves `body` at `url` (any https URL) to pages. */
  serve(
    url: string | RegExp,
    body: string | Buffer,
    contentType?: string,
  ): Promise<void>;
  cleanup(): Promise<void>;
};

/**
 * `consented`: the packaged build with its broad HTTPS host permission (plus
 * `<all_urls>` when `activeTab` is requested to stand in for a toolbar click).
 * `restricted`: simulates a profile where the member manually restricted site
 * access in Chrome, moving `host_permissions` to `optional_host_permissions`.
 */
export async function launch(
  variant: "restricted" | "consented",
  options: { activeTab?: boolean } = {},
): Promise<Harness> {
  const scratch = await mkdtemp(join(tmpdir(), "cubby-capture-test-"));
  let extensionDir = dist;
  if (variant === "restricted" || options.activeTab) {
    extensionDir = join(scratch, "extension");
    await cp(dist, extensionDir, { recursive: true });
    const manifestPath = join(extensionDir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    const hosts = (manifest["host_permissions"] as string[] | undefined) ?? [];
    if (variant === "restricted") {
      manifest["optional_host_permissions"] = hosts;
      delete manifest["host_permissions"];
    } else if (options.activeTab) {
      manifest["host_permissions"] = [...hosts, "<all_urls>"];
    }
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
    const url = new URL(route.request().url());
    if (url.pathname === "/gp/your-account/order-details") {
      const id = url.searchParams.get("orderID") ?? "";
      return route.fulfill({
        contentType: "text/html",
        body: orderHtml.replaceAll(FIRST_ORDER, id),
      });
    }
    if (url.pathname === "/gp/css/order-history")
      return route.fulfill({
        contentType: "text/html",
        body: historyCard(FIRST_ORDER) + historyCard(SECOND_ORDER),
      });
    if (url.pathname === "/s")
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
    serve: async (url, body, contentType = "text/html") => {
      await context.route(url, (route) => route.fulfill({ contentType, body }));
    },
    cleanup: async () => {
      await context.close();
      await mock.close();
      await rm(scratch, { recursive: true, force: true });
      // Any request or mock answer off the server's schema fails the test.
      expect(mock.violations, "Browser Companion wire contract").toEqual([]);
    },
  };
}

export async function openOptions(harness: Harness): Promise<Page> {
  const page = await harness.context.newPage();
  await page.goto(`chrome-extension://${harness.extensionId}/options.html`);
  return page;
}

export async function connect(harness: Harness) {
  const options = await openOptions(harness);
  await options
    .getByLabel("Connection code from Cubby")
    .fill(harness.mock.connectionCode);
  await options.getByRole("button", { name: "Connect" }).click();
  await expect(options.locator("#connection-status")).toHaveText("Connected");
  await expect(options.locator("#connect-form")).toBeHidden();
  await expect(options.locator("#account")).toHaveText(
    "Test Chrome · Example Member",
  );
  return options;
}

export async function visit(harness: Harness, url: string) {
  const page = await harness.context.newPage();
  await page.goto(url);
  return page;
}

/**
 * Reopens the popup for `page`: the popup describes the active tab, so the
 * page is brought to front and the extension page reloads behind it.
 */
export async function popupFor(options: Page, page: Page) {
  await page.bringToFront();
  await options.reload();
  await expect(options.locator("#connection-status")).not.toHaveText(
    "Checking connection…",
  );
}

export const storedActivity = (harness: Harness) =>
  harness.worker.evaluate(async () => {
    const { activity } = await chrome.storage.local.get("activity");
    return (activity ?? []) as Array<{
      key: string;
      orderId?: string;
      outcome: string;
      stage?: string | null;
      entityShortcode?: string | null;
    }>;
  });

/** Fires a worker alarm now, as Chrome would after its period. */
export const fireAlarm = (harness: Harness, name: string) =>
  harness.worker.evaluate(
    (alarm) => chrome.alarms.create(alarm, { when: Date.now() + 50 }),
    name,
  );

export const quiet = (ms = QUIET_MS) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export { PNG };
