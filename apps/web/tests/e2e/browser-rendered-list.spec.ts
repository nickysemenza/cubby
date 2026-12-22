import type { Request } from "@playwright/test";

import { entityApi } from "./support/entity-api";
import { expect, test } from "./support/e2e-test";

function productListReads(request: Request): number {
  const body = request.postData();
  if (!body?.includes('"entity.list"')) return 0;
  const sent = JSON.parse(body);
  return (sent.batch ?? [sent]).filter(
    (call: { operation: string; input: { entity?: string } }) =>
      call.operation === "entity.list" && call.input.entity === "product",
  ).length;
}

test("Products sends a light page and reads its list once, before its code loads", async ({
  page,
  baseURL,
  browser,
}) => {
  const created = await entityApi(page.request).create("product", {
    name: "Light page kettle",
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  let reads = 0;
  page.on("request", (request) => {
    reads += productListReads(request);
  });
  const row = page.getByRole("link", { name: "Light page kettle" }).first();

  const response = await page.goto("/products");
  const html = (await response?.text()) ?? "";
  expect(html).not.toContain("Light page kettle");
  expect(html).toMatch(/<title>[^<]*Products/u);
  await expect(row).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(reads).toBe(1);

  // A filtered list must not be answered by the plain list's early read.
  await page.goto("/products?searchQuery=zzqxnomatch");
  await expect(
    page.getByRole("heading", { level: 1, name: "Products" }).first(),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await expect(row).toHaveCount(0);

  // With every script blocked, only the inline read can reach the server.
  await page.route(/\.js(?:\?|$)/u, (route) => route.abort());
  const early = page.waitForRequest((request) => productListReads(request) > 0);
  await page.goto("/products");
  expect((await (await early).response())?.status()).toBe(200);

  const visitor = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  const guarded = await visitor.request.get("/products", { maxRedirects: 0 });
  expect(guarded.status()).toBe(307);
  await visitor.close();
});
