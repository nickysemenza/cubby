import { entityApi } from "./support/entity-api";
import { eq } from "drizzle-orm";
import type { Page } from "@playwright/test";

import { auditLog, product as productTable } from "~/server/db/schema";
import type { NativeWorkspaceMessage } from "~/lib/native-workspace/contract";
import { getDb } from "~/server/db/helpers/core";
import { insertWithShortcode } from "~/server/generic/shortcode/repo/shortcode-utils";
import { fixtureUserId, getFixtureDb } from "./fixtures/core";
import { expect, test } from "./support/e2e-test";
import { deferredImport } from "./support/deferred-import";

const catalogFixtures = await deferredImport(
  () => import("./fixtures/catalog"),
);

// A local cast keeps this spec a module; `declare global` would make tsc
// re-check every file that reaches the ambient `Window`. Optional: only the
// init script below installs it.
type WorkspaceTestWindow = Window & {
  workspaceTestMessages?: NativeWorkspaceMessage[];
  /** What the page showed when it reported itself ready. */
  workspacePageText?: string[];
};

async function installWorkspaceBridge(page: Page) {
  await page.addInitScript(() => {
    const messages: NativeWorkspaceMessage[] = [];
    Object.defineProperty(window, "workspaceTestMessages", { value: messages });
    const pageText: string[] = [];
    Object.defineProperty(window, "workspacePageText", { value: pageText });
    Object.defineProperty(window, "webkit", {
      value: {
        messageHandlers: {
          cubbyWorkspace: {
            postMessage: (message: NativeWorkspaceMessage) => {
              messages.push(message);
              if (message.type === "page")
                pageText.push(document.querySelector("main")?.innerText ?? "");
            },
          },
        },
      },
    });
  });
}

/** The fields one `entity.mutate` update carries. */
function sentUpdate(body: string): unknown {
  const sent: { input?: { data?: unknown } } = JSON.parse(body);
  return sent.input?.data;
}

const workspaceMessages = (page: Page) =>
  page.evaluate(
    () => (window as WorkspaceTestWindow).workspaceTestMessages ?? [],
  );

// Regression boundaries: ambient browser cookies must not choose bootstrap
// identity; missing/invalid native credentials must fail; installing the
// returned cookie must authenticate the actual hosted document without a
// second login, and record links must hand off rather than navigate the SPA.
test("Run evidence uses native bearer cookies and confines the hosted experiment", async ({
  page: authenticatedPage,
  browser,
  baseURL,
  e2eRuntime,
}) => {
  const unauthenticated = await authenticatedPage.request.post(
    "/api/native-workspace/session",
  );
  expect(unauthenticated.status()).toBe(401);
  const invalid = await authenticatedPage.request.post(
    "/api/native-workspace/session",
    {
      headers: { Authorization: "Bearer invalid.signature" },
    },
  );
  expect(invalid.status()).toBe(401);
  const cookie = e2eRuntime.storageState.cookies.find((entry) =>
    entry.name.endsWith("session_token"),
  );
  expect(cookie).toBeDefined();
  const { seedProductPrerequisite } = await catalogFixtures();
  const product = await seedProductPrerequisite(authenticatedPage, {
    name: "Workspace drill",
  });
  const actorUserId = await fixtureUserId(authenticatedPage);
  const run = await insertWithShortcode(getFixtureDb(), "run", {
    actorUserId,
    actorName: "Fixture agent",
    actorEmail: "agent@example.test",
    purpose: "background",
    trigger: "manual",
    status: "completed",
    startedAt: new Date("2026-09-01T10:00:00Z"),
    endedAt: new Date("2026-09-01T10:01:00Z"),
  });
  const outdated = await authenticatedPage.request.post(
    "/api/native-workspace/session",
    { headers: { "User-Agent": "cubby-apple/1.0 (ios; fixture)" } },
  );
  expect(outdated.status()).toBe(426);
  expect(await outdated.json()).toMatchObject({
    code: "UPGRADE_REQUIRED",
    reason: "CLIENT_UPDATE_REQUIRED",
  });
  if (!baseURL) throw new Error("E2E baseURL missing");
  const outdatedHeaders = {
    headers: {
      Origin: new URL(baseURL).origin,
      "User-Agent": "cubby-apple/1.0 (ios; fixture)",
    },
  };
  const outdatedRead = await entityApi(authenticatedPage.request).get(
    "run",
    run.shortcode,
    outdatedHeaders,
  );
  expect(outdatedRead.status()).toBe(200);
  const outdatedWrite = await entityApi(authenticatedPage.request).update(
    "product",
    product.id,
    { name: "Workspace drill renamed" },
    outdatedHeaders,
  );
  expect(outdatedWrite.status()).toBe(426);
  // The runner's refusal adds its diagnostics to the same update message.
  expect(await outdatedWrite.json()).toMatchObject(await outdated.json());
  const [productRow] = await getDb(getFixtureDb())
    .select()
    .from(productTable)
    .where(eq(productTable.shortcode, product.id))
    .limit(1);
  if (!productRow) throw new Error("Synthetic Product missing");
  await getDb(getFixtureDb()).insert(auditLog).values({
    entityKind: "product",
    entityId: productRow.id,
    action: "create",
    userId: actorUserId,
    runId: run.id,
  });
  const context = await browser.newContext({ baseURL });
  const page = await context.newPage();
  const response = await context.request.post("/api/native-workspace/session", {
    headers: { Authorization: `Bearer ${decodeURIComponent(cookie!.value)}` },
  });
  expect(response.status(), await response.text()).toBe(204);
  expect(response.headers()["set-cookie"]).toContain("HttpOnly");
  expect(response.headers()["cache-control"]).toContain("no-store");
  expect((await context.cookies()).map((entry) => entry.name)).toEqual([
    cookie!.name,
  ]);
  await installWorkspaceBridge(page);
  await page.goto(`/${run.shortcode}?nativeWorkspace=run-evidence#evidence`);
  await expect(page.locator("[data-native-workspace]")).toBeVisible();
  // The pilot opens the Run's own detail; what it changed has its own tab.
  await page.getByRole("tab", { name: "Changes", exact: true }).click();
  const evidence = page.locator("#changes");
  await expect(evidence).toBeInViewport();
  await expect(page.locator('[data-app-shell="authenticated"]')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as WorkspaceTestWindow).workspaceTestMessages,
      ),
    )
    .toContainEqual({ version: 1, type: "ready" });
  await page.keyboard.press("Meta+k");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const pilotURL = page.url();
  const runsLink = page.getByRole("link", { name: "Runs", exact: true });
  await expect(runsLink).toHaveCount(0);
  // The pilot's link is the one in that section.
  const productLink = evidence.locator(`a[href^="/products/${product.id}"]`);
  await expect(productLink).toContainText("Workspace drill");
  await expect(productLink).toBeVisible();
  await productLink.click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as WorkspaceTestWindow).workspaceTestMessages,
      ),
    )
    .toContainEqual({
      version: 1,
      type: "navigate",
      entity: "product",
      id: product.id,
      replace: false,
    });
  await expect(page).toHaveURL(pilotURL);
  const update = await entityApi(authenticatedPage.request).update(
    "product",
    product.id,
    { name: "Workspace drill refreshed" },
    { headers: { Origin: baseURL } },
  );
  expect(update.ok(), await update.text()).toBeTruthy();
  await page.evaluate(() =>
    window.dispatchEvent(new Event("cubby-workspace-refresh")),
  );
  await expect(productLink).toContainText("Workspace drill refreshed");

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(evidence).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(
    `/runs/${run.shortcode}?nativeWorkspace=run-evidence#unsupported-section`,
  );
  expect(new URL(page.url()).searchParams.get("nativeWorkspace")).toBe(
    "run-evidence",
  );
  await expect(page.locator("[data-native-workspace]")).toBeVisible();
  await expect(page.locator("[data-detail-section]").first()).toBeVisible();
  // The pilot flag cannot turn an ordinary record into a hosted workspace.
  await page.goto(`/${product.id}?nativeWorkspace=run-evidence`);
  await expect(
    page.getByRole("heading", { level: 1, name: "Workspace drill refreshed" }),
  ).toBeVisible();
  expect(new URL(page.url()).searchParams.has("nativeWorkspace")).toBe(false);
  await expect(page.locator("[data-native-workspace]")).toHaveCount(0);
  await expect(page.locator('[data-app-shell="authenticated"]')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);

  await context.clearCookies();
  await page.goto(
    `/runs/${run.shortcode}?nativeWorkspace=run-evidence#evidence`,
  );
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as WorkspaceTestWindow).workspaceTestMessages,
      ),
    )
    .toContainEqual({
      version: 1,
      type: "authRequired",
    });
  await expect(page.locator('[data-app-shell="authenticated"]')).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /sign in/i })).toHaveCount(0);
  await context.close();
});

// Regression boundaries: hosted records must hand every record open to native
// instead of navigating or previewing, reuse one document for opens native asks
// for without carrying a page's state over, and keep unsaved edits through a
// killed web process.
test("Hosted records open, edit and restore Products without leaving the page", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { seedProductPrerequisite } = await catalogFixtures();
  const kettle = await seedProductPrerequisite(page, {
    name: "Copper kettle",
    notes: "Original kettle note",
  });
  const lantern = await seedProductPrerequisite(page, {
    name: "Woven lantern",
  });
  const kettlePath = `/products/${kettle.id}`;
  const lanternPath = `/products/${lantern.id}`;
  await installWorkspaceBridge(page);
  const open = (path: string) =>
    page.evaluate((path) => {
      window.dispatchEvent(
        new CustomEvent("cubby-workspace-open", { detail: { path } }),
      );
    }, path);
  const expectNoOverflow = () =>
    expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      )
      .toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/products?nativeWorkspace=records");
  await expect
    .poll(() => workspaceMessages(page))
    .toEqual(
      expect.arrayContaining([
        { version: 1, type: "ready" },
        { version: 1, type: "page", path: "/products", title: "Products" },
      ]),
    );
  const firstPageText = () =>
    page.evaluate(
      () => (window as WorkspaceTestWindow).workspacePageText?.[0] ?? "",
    );
  expect(await firstPageText()).toContain("Copper kettle");
  await expect(page.locator("html")).toHaveAttribute("data-hosted-records", "");
  await expect(page.locator("html[data-hosted-workspace]")).toHaveCount(0);
  await expect(page.locator('[data-app-shell="authenticated"]')).toHaveCount(0);
  await page.evaluate(() => Object.assign(window, { sameDocument: true }));

  const search = page
    .getByRole("searchbox")
    .or(page.getByPlaceholder(/search/i))
    .first();
  await search.fill("Copper kettle");
  const kettleLink = page.getByRole("link", { name: "Copper kettle" }).first();
  await expect(kettleLink).toBeVisible();
  await expect(page.getByText("Woven lantern")).toHaveCount(0);
  await expectNoOverflow();
  await expect(page).toHaveURL(/searchQuery=/u);
  const searched = page.url();
  const navigated = {
    version: 1,
    type: "navigate",
    entity: "product",
    id: kettle.id,
    replace: false,
  };
  await kettleLink.click();
  await expect.poll(() => workspaceMessages(page)).toContainEqual(navigated);
  await expect(page).toHaveURL(searched);

  await search.fill("Woven lantern");
  const lanternLink = page.getByRole("link", { name: "Woven lantern" }).first();
  await lanternLink.press("Enter");
  await expect
    .poll(() => workspaceMessages(page))
    .toContainEqual({ ...navigated, id: lantern.id });
  expect(new URL(page.url()).pathname).toBe("/products");

  await open("/expenses");
  await open(lanternPath);
  await expect
    .poll(() => workspaceMessages(page))
    .toContainEqual({
      version: 1,
      type: "page",
      path: lanternPath,
      title: "Woven lantern",
      entity: "product",
      id: lantern.id,
    });
  await page.evaluate(() => window.scrollTo(0, 400));
  await expect
    .poll(() => page.evaluate(() => window.scrollY))
    .toBeGreaterThan(0);
  await page.getByRole("button", { name: "Edit Product" }).click();
  await expect(
    page.getByRole("dialog", { name: "Edit Product" }),
  ).toBeVisible();

  await open(kettlePath);
  await expect
    .poll(() => workspaceMessages(page))
    .toContainEqual({
      version: 1,
      type: "page",
      path: kettlePath,
      title: "Copper kettle",
      entity: "product",
      id: kettle.id,
    });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  expect(new URL(page.url()).pathname).toBe(kettlePath);
  expect(await page.evaluate(() => "sameDocument" in window)).toBe(true);
  await expectNoOverflow();

  // A record gives way to the list, whose desktop table previews a clicked
  // name in the ordinary app.
  await open("/products");
  await page.setViewportSize({ width: 1280, height: 800 });
  const name = page
    .locator('td[data-entity-column-role="identity"]')
    .filter({ hasText: "Copper kettle" });
  await expect(name).toBeVisible();
  const before = (await workspaceMessages(page)).length;
  await name.getByRole("link").dblclick();
  await expect
    .poll(async () => (await workspaceMessages(page)).slice(before))
    .toEqual([navigated]);
  expect(new URL(page.url()).pathname).toBe("/products");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.locator("[data-floating-inspector], [data-peek-popover]"),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await open(`${kettlePath}#photos`);

  await page.getByRole("button", { name: "Add photos" }).click();
  await expect
    .poll(() => workspaceMessages(page))
    .toContainEqual({
      version: 1,
      type: "pickPhotos",
      entity: "product",
      id: kettle.id,
    });

  await page.getByRole("button", { name: "Edit Product" }).click();
  const editor = page.getByRole("dialog", { name: "Edit Product" });
  const notes = editor.getByRole("textbox", { name: "Notes" });
  await notes.fill("Draft kettle note");
  await expect
    .poll(() => workspaceMessages(page))
    .toContainEqual({ version: 1, type: "draft", dirty: true });
  const unsaved = editor.getByText(/^Unsaved/u);
  await expect(unsaved).toHaveText("Unsaved · Notes");
  // Another client changes a different field while the web process is gone.
  const renamed = await entityApi(page.request).update("product", kettle.id, {
    name: "Copper kettle renamed",
  });
  expect(renamed.ok(), await renamed.text()).toBeTruthy();
  await page.reload();
  await expect(notes).toHaveValue("Draft kettle note");
  await expect(unsaved).toHaveText("Unsaved · Notes");
  await expect
    .poll(() => workspaceMessages(page))
    .toContainEqual({ version: 1, type: "draft", dirty: true });

  const writes: unknown[] = [];
  page.on("request", (request) => {
    const body = request.postData() ?? "";
    if (body.includes("entity.mutate")) writes.push(sentUpdate(body));
  });
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  expect(writes).toEqual([{ notes: "Draft kettle note" }]);
  await expect
    .poll(() => workspaceMessages(page))
    .toEqual(
      expect.arrayContaining([
        {
          version: 1,
          type: "changed",
          entities: expect.arrayContaining(["product"]),
        },
        { version: 1, type: "draft", dirty: false },
      ]),
    );
  // Without the photos hash, which would open that section instead.
  await page.goto(`${kettlePath}?nativeWorkspace=records`);
  // A phone keeps the facts past the first few behind "All details".
  await page.getByRole("button", { name: "All details", exact: true }).click();
  await expect(page.getByText("Draft kettle note").first()).toBeVisible();
  await expect(editor).toHaveCount(0);

  // The next edit, straight after the first, sends only its own field.
  await page.getByRole("button", { name: "Edit Product" }).click();
  await editor.getByRole("textbox", { name: "Name" }).fill("Copper kettle two");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  await page.getByRole("button", { name: "Edit Product" }).click();
  await notes.fill("Second kettle note");
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);
  expect(writes.slice(1)).toEqual([
    { name: "Copper kettle two" },
    { notes: "Second kettle note" },
  ]);

  const elsewhere = await entityApi(page.request).update("product", kettle.id, {
    name: "Copper kettle three",
  });
  expect(elsewhere.ok(), await elsewhere.text()).toBeTruthy();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent("cubby-workspace-refresh", {
        detail: { entities: ["product"] },
      }),
    ),
  );
  await expect(
    page.getByRole("heading", { level: 1, name: "Copper kettle three" }),
  ).toBeVisible();

  // Listed neighbours give the ordinary record page its steppers.
  await open("/products");
  await expect(
    page.getByRole("link", { name: "Copper kettle three" }).first(),
  ).toBeVisible();
  await open(kettlePath);
  await expect(
    page.getByRole("heading", { level: 1, name: "Copper kettle three" }),
  ).toBeVisible();
  await expect(page.locator("[data-record-stepper]")).toHaveCount(0);

  // A filtered list is not the way back to this record's own list.
  await page.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/products?searchQuery=kettle";
    link.id = "filtered-list";
    document.querySelector("main")?.append(link);
    link.click();
    link.remove();
  });
  await expect(
    page.getByText("Open this page from Cubby's navigation."),
  ).toBeVisible();
  expect(await workspaceMessages(page)).not.toContainEqual({
    version: 1,
    type: "close",
  });

  // Another client changes the very field a killed page was editing.
  await page.getByRole("button", { name: "Edit Product" }).click();
  await notes.fill("Third kettle note");
  await expect(unsaved).toHaveText("Unsaved · Notes");
  const contested = await entityApi(page.request).update("product", kettle.id, {
    notes: "Their kettle note",
  });
  expect(contested.ok(), await contested.text()).toBeTruthy();
  await page.reload();
  await expect(notes).toHaveValue("Third kettle note");
  await expect(
    page.getByText(/^Notes changed since you started this edit/u),
  ).toBeVisible();
  await editor.getByRole("button", { name: "Save" }).click();
  await expect(editor).toHaveCount(0);

  const recordURL = page.url();
  await page.getByRole("button", { name: "More actions" }).first().click();
  await page
    .getByRole("dialog", { name: "More actions" })
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await page
    .getByRole("dialog", { name: /^Delete/u })
    .or(page.getByRole("alertdialog"))
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await expect
    .poll(() => workspaceMessages(page))
    .toContainEqual({ version: 1, type: "close" });
  expect(page.url()).toBe(recordURL);

  // An empty list and a failed read both still report.
  await page.goto("/products?nativeWorkspace=records&searchQuery=zzqxnomatch");
  await expect
    .poll(() => workspaceMessages(page))
    .toContainEqual(expect.objectContaining({ type: "page" }));
  expect(await firstPageText()).toMatch(/no .*products|no matching|nothing/iu);
  await open(lanternPath);
  await expect(
    page.getByRole("heading", { level: 1, name: "Woven lantern" }),
  ).toBeVisible();
  const listPages = async () =>
    (await workspaceMessages(page)).filter(
      (message) => message.type === "page" && message.path === "/products",
    ).length;
  expect(await listPages()).toBe(1);
  await page.route(/\/api\//u, (route) => route.abort());
  await open("/products?searchQuery=unreachable");
  await expect.poll(listPages, { timeout: 15_000 }).toBe(2);
  await page.unroute(/\/api\//u);

  await page.goto("/expenses?nativeWorkspace=records");
  await expect(page.locator("html[data-hosted-records]")).toHaveCount(0);
});

test("A hosted record opens from the empty start page with one read", async ({
  page,
}) => {
  const { seedProductPrerequisite } = await catalogFixtures();
  const product = await seedProductPrerequisite(page, {
    name: "Copper kettle",
  });
  await installWorkspaceBridge(page);
  // A preloaded web view is hidden until native shows it.
  await page.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
  });
  const reads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (/entity\.(?:detail|list)/u.test(pathname)) reads.push(pathname);
  });
  await page.goto("/hosted-records?nativeWorkspace=records");
  await expect
    .poll(() => workspaceMessages(page))
    .toEqual([{ version: 1, type: "ready" }]);
  await page.waitForLoadState("networkidle");
  expect(reads).toEqual([]);

  await page.evaluate((path) => {
    Object.defineProperty(document, "visibilityState", { value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(
      new CustomEvent("cubby-workspace-open", { detail: { path } }),
    );
  }, `/products/${product.id}`);
  await expect
    .poll(() => workspaceMessages(page))
    .toContainEqual(
      expect.objectContaining({ type: "page", title: "Copper kettle" }),
    );
  // Live updates connect after this read; connecting must not repeat it.
  await page.waitForTimeout(2000);
  expect(
    reads.filter((path) => /(?:[~,/])entity\.detail(?:,|$)/u.test(path)),
  ).toHaveLength(1);

  await page.goto("/hosted-records");
  await expect(page).toHaveURL(/\/$/u);
});

test("Other hosted workspaces still report ready", async ({ page }) => {
  await installWorkspaceBridge(page);
  for (const [path, surface] of [
    ["/graph", "connections"],
    ["/work", "work"],
    ["/explore", "explore"],
  ] as const) {
    await page.goto(`${path}?nativeWorkspace=${surface}`);
    await expect(page.locator("html")).toHaveAttribute(
      "data-hosted-workspace",
      surface,
    );
    await expect
      .poll(() => workspaceMessages(page))
      .toContainEqual({ version: 1, type: "ready" });
    expect(
      (await workspaceMessages(page)).filter(({ type }) => type === "page"),
    ).toEqual([]);
  }
});

test("Hosted Explore stays embedded as a report changes", async ({ page }) => {
  await installWorkspaceBridge(page);
  await page.goto(
    "/explore?nativeWorkspace=explore&preset=shipments-carrier-volume",
  );
  const inspector = page.getByRole("region", {
    name: "Synchronized inspector",
  });
  await inspector.getByRole("button", { name: "Rows", exact: true }).click();
  await expect(page).toHaveURL(/view=rows/);
  expect(new URL(page.url()).searchParams.getAll("nativeWorkspace")).toEqual([
    "explore",
  ]);

  // A page native does not host stays shut and says where to find it.
  await page.evaluate(() => {
    const link = document.createElement("a");
    link.href = "/shipments/insights";
    link.textContent = "Leave the report";
    document.querySelector("main")?.prepend(link);
  });
  await page.getByRole("link", { name: "Leave the report" }).click();
  await expect(
    page.getByText("Open this page from Cubby's navigation."),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/explore\?/);
});
