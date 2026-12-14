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

/** A Shopify-style customer account: opaque detail paths, printed numbers. */
export const ACCOUNT = "https://account.shop.example";
export const LIST_URL = `${ACCOUNT}/orders`;
/** Printed order number → the opaque id its detail path carries. */
export const ORDERS: Record<string, string> = {
  "103565": "8172986007750",
  "103566": "8172986007751",
  "103567": "8172986007752",
};
export const FIRST_ORDER = "103565";
export const SECOND_ORDER = "103566";
export const THIRD_ORDER = "103567";
export const orderUrl = (orderId: string) =>
  `${ACCOUNT}/orders/${ORDERS[orderId] ?? orderId}`;
export const ORDER_URL = orderUrl(FIRST_ORDER);
/** Long enough for an unwanted request to have reached the mock. */
export const QUIET_MS = 1_500;

/** An order-list card: its number, a detail link and action links. */
export const orderCard = (orderId: string, locator = ORDERS[orderId]) => `
<div class="order-card">
  <h2>Order #${orderId}</h2>
  <p>Delivered January 15, 2026 · $40.10</p>
  <a href="/orders/${locator}">View order</a>
  <a href="/orders/${locator}/reorder">Buy again</a>
  <a href="https://carrier.example/track/1Z999AA10123456784">Track package</a>
</div>`;

/** The order list page with a card per order. */
export const orderList = async (orderIds: string[]) =>
  (await readFile(join(fixtures, "shop-orders.html"), "utf8")).replace(
    "{{CARDS}}",
    orderIds.map((id) => orderCard(id)).join(""),
  );

/** The detail page of `orderId`, as the store prints it. */
export const orderPage = async (orderId: string) =>
  (await readFile(join(fixtures, "shop-order.html"), "utf8")).replaceAll(
    "{{ORDER}}",
    orderId,
  );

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

/** Every clip the mock accepted from passive capture. */
export const passiveClips = (harness: Harness) =>
  harness.mock.clips.filter((clip) => clip.trigger === "passive");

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
  const locators = new Map(
    Object.entries(ORDERS).map(([id, locator]) => [locator, id]),
  );
  const listHtml = await orderList(Object.keys(ORDERS));
  // Synthetic store pages; nothing leaves the machine.
  await context.route(`${ACCOUNT}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/orders")
      return route.fulfill({ contentType: "text/html", body: listHtml });
    const id = locators.get(/^\/orders\/(\d+)$/u.exec(url.pathname)?.[1] ?? "");
    if (id)
      return route.fulfill({
        contentType: "text/html",
        body: await orderPage(id),
      });
    return route.fulfill({ status: 404, body: "" });
  });
  await context.route("https://cdn.shop.example/**", (route) =>
    route.fulfill({ contentType: "image/png", body: PNG }),
  );
  await context.route("https://carrier.example/**", (route) =>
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
      title: string;
      orderId?: string;
      outcome: string;
      detail: string;
      stage?: string | null;
      entityShortcode?: string | null;
      enrichment?: string;
    }>;
  });

/** Fires a worker alarm now, as Chrome would after its period. */
export const fireAlarm = (harness: Harness, name: string) =>
  harness.worker.evaluate(
    (alarm) => chrome.alarms.create(alarm, { when: Date.now() + 50 }),
    name,
  );

/**
 * Starts a real download of `url` and records it as the pending PDF the way
 * the downloads listener does: Chrome's id, the file name and the origin,
 * never the URL. Chrome for Testing cancels downloads of routed responses,
 * but the item stays in its history with its URL, which is all sending needs.
 */
export const pendPdfDownload = (
  harness: Harness,
  url: string,
  filename = "synthetic-manual.pdf",
) =>
  harness.worker.evaluate(
    async ({ url, filename }) => {
      const downloads = chrome.downloads as unknown as {
        download(options: { url: string; filename?: string }): Promise<number>;
      };
      const id = await downloads.download({ url, filename });
      for (let waited = 0; waited < 5_000; waited += 50) {
        const [item] = await chrome.downloads.search({ id });
        if (item?.url) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await chrome.storage.local.set({
        pendingDownload: {
          id,
          filename,
          origin: new URL(url).origin,
          at: new Date().toISOString(),
        },
      });
      await chrome.action.setBadgeText({ text: "PDF" });
      return id;
    },
    { url, filename },
  );

export const quiet = (ms = QUIET_MS) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export { PNG };
