import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  chromium,
  expect,
  type BrowserContext,
  type Page,
  type Request,
  type Worker,
} from "@playwright/test";

import {
  PNG,
  startMockCubby,
  type Call,
  type MockCubby,
} from "./mock-cubby.ts";

// Config refresh also wakes the command pump. No page or profile data
// may ride along on its capability announcement.
export function pageIndependent(call: Call) {
  if (call.path !== "/api/capture/commands/next") return false;
  expect(call).toEqual({
    path: "/api/capture/commands/next",
    method: "POST",
    body: {
      evidence: { version: 1, action: "claim" },
      evidenceShipment: true,
      skipImages: true,
      productResearch: true,
      researchHandoff: true,
    },
  });
  return true;
}

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const dist = join(root, "dist");
const fixtures = join(root, "tests", "fixtures");

/** A Shopify-style customer account: opaque detail paths, printed numbers. */
export const ACCOUNT = "https://account.shop.example";
export const LIST_URL = `${ACCOUNT}/orders`;
/** Printed order number → the opaque id its detail path carries. */
export const ORDERS: Record<string, string> = {
  "501234": "9000001234567",
  "501235": "9000001234568",
  "501236": "9000001234569",
};
export const FIRST_ORDER = "501234";
export const SECOND_ORDER = "501235";
export const THIRD_ORDER = "501236";
export const orderUrl = (orderId: string) =>
  `${ACCOUNT}/orders/${ORDERS[orderId] ?? orderId}`;
export const ORDER_URL = orderUrl(FIRST_ORDER);
/** Long enough for an unwanted request to have reached the mock. */
const QUIET_MS = 1_500;

/** An order-list card: its number, a detail link and action links. */
export const orderCard = (orderId: string) => `
<div class="order-card">
  <h2>Order #${orderId}</h2>
  <p>Delivered January 15, 2026 · $40.10</p>
  <a href="/orders/${ORDERS[orderId]}">View order</a>
  <a href="/orders/${ORDERS[orderId]}/reorder">Buy again</a>
  <a href="https://carrier.example/track/1Z999AA10123456784">Track package</a>
</div>`;

/** The order list page with a card per order. */
export const orderList = async (orderIds: string[]) =>
  (await readFile(join(fixtures, "shop-orders.html"), "utf8")).replace(
    "{{CARDS}}",
    orderIds.map(orderCard).join(""),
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
 * `consented`: the packaged build with its broad HTTPS host permission.
 * `restricted`: simulates a profile where the member manually restricted site
 * access in Chrome, moving `host_permissions` to `optional_host_permissions`.
 */
export async function launch(
  variant: "restricted" | "consented",
  options: {
    updater?: boolean;
    nativeProbe?: boolean;
    extensionVersion?: string;
    /** Stands in for the member turning notices on in the settings. */
    notices?: boolean;
  } = {},
): Promise<Harness> {
  const scratch = await mkdtemp(join(tmpdir(), "cubby-capture-test-"));
  let extensionDir = dist;
  if (
    variant === "restricted" ||
    options.updater ||
    options.nativeProbe ||
    options.extensionVersion ||
    options.notices
  ) {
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
    }
    if (options.notices) {
      (manifest["permissions"] as string[]).push("notifications");
      delete manifest["optional_permissions"];
    }
    if (options.updater) {
      // Exercise activation guards without giving the test access to a native host.
      manifest["permissions"] = (manifest["permissions"] as string[]).filter(
        (permission) => permission !== "nativeMessaging",
      );
      const originsPath = join(extensionDir, "capture-origins.js");
      await writeFile(
        originsPath,
        (await readFile(originsPath, "utf8")).replace(
          "UPDATER_ENABLED = false",
          "UPDATER_ENABLED = true",
        ),
      );
    }
    if (options.extensionVersion) {
      const originsPath = join(extensionDir, "capture-origins.js");
      await writeFile(
        originsPath,
        (await readFile(originsPath, "utf8")).replace(
          /export const EXTENSION_VERSION = ".*";/u,
          `export const EXTENSION_VERSION = ${JSON.stringify(options.extensionVersion)};`,
        ),
      );
    }
    if (options.nativeProbe) {
      const worker = join(extensionDir, "background.js");
      await writeFile(
        worker,
        `
        chrome.runtime.connectNative = () => {
          globalThis.probeConnections = (globalThis.probeConnections ?? 0) + 1;
          let respond;
          return {
            onDisconnect: {addListener(fn) { globalThis.disconnectProbe = fn; }},
            onMessage: {addListener(receive) {
              globalThis.nativeCommand = (command,payload) => new Promise(resolve => {
                respond = resolve;
                receive({id: "local", command,payload});
              });
            }},
            postMessage(message) { respond(message); }
          };
        };
      ` + (await readFile(worker, "utf8")),
      );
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
      await context.route(url, async (route) => {
        await tabKnown(route.request());
        await route.fulfill({ contentType, body });
      });
    },
    cleanup: async () => {
      const errors: unknown[] = [];
      for (const release of [
        () => context.close(),
        () => mock.close(),
        () => rm(scratch, { recursive: true, force: true }),
      ]) {
        try {
          await release();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length)
        throw new AggregateError(errors, "Capture fixture cleanup failed");
      // Any request or mock answer off the server's schema fails the test.
      expect(mock.violations, "Browser Companion wire contract").toEqual([]);
    },
  };
}

/**
 * Waits until Playwright knows the tab that asks for a document. Before that it
 * may let the page's own pictures past every route, to a host that isn't there.
 */
async function tabKnown(request: Request) {
  if (!request.isNavigationRequest()) return;
  for (let waited = 0; waited < 5_000; waited += 10) {
    try {
      request.frame();
      return;
    } catch {
      await quiet(10);
    }
  }
}

export async function openOptions(harness: Harness): Promise<Page> {
  const page = await harness.context.newPage();
  await page.goto(`chrome-extension://${harness.extensionId}/options.html`);
  return page;
}

/** Settings sit behind the answer; Recent activity joins them in the popup. */
export async function openSettings(options: Page) {
  await options.getByRole("button", { name: "Open settings" }).click();
}

export async function connect(harness: Harness) {
  await harness.context.addCookies([
    {
      name: harness.mock.sessionCookieName,
      value: harness.mock.sessionCookieValue,
      url: harness.mock.origin,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const options = await openOptions(harness);
  await openSettings(options);
  await options.locator("#dev-origin-input").fill(harness.mock.origin);
  await options.getByRole("button", { name: "Use server" }).click();
  await expect(
    options.getByRole("button", { name: "Use server" }),
  ).toBeEnabled();
  await expect(options.locator("#connection-status")).toHaveText("Connected");
  await expect(options.locator("#account")).toHaveText(
    "Test Chrome · Example Member",
  );
  await expect
    .poll(() => harness.mock.callsTo("heartbeat").length)
    .toBeGreaterThanOrEqual(1);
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

export const badgeText = (harness: Harness, page: Page) =>
  harness.worker.evaluate(async (url) => {
    const [tab] = (await chrome.tabs.query({})).filter(
      (candidate) => candidate.url === url,
    );
    return chrome.action.getBadgeText({ tabId: tab!.id! });
  }, page.url());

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

export const quiet = (ms = QUIET_MS) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export { PNG };
