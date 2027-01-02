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
};

async function installWorkspaceBridge(page: Page) {
  await page.addInitScript(() => {
    const messages: NativeWorkspaceMessage[] = [];
    Object.defineProperty(window, "workspaceTestMessages", { value: messages });
    Object.defineProperty(window, "webkit", {
      value: {
        messageHandlers: {
          cubbyWorkspace: {
            postMessage: (message: NativeWorkspaceMessage) => {
              messages.push(message);
            },
          },
        },
      },
    });
  });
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
