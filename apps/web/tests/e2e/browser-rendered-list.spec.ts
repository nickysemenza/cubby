import type { Request } from "@playwright/test";
import { z } from "zod";

import {
  dispatchOperations,
  dispatchesOperation,
  operationResult,
  type DispatchedOperation,
} from "./support/dispatch-wire";

import { entityApi } from "./support/entity-api";
import { expect, test } from "./support/e2e-test";

const listInput = z.object({
  entity: z.string(),
  filters: z.object({ searchQuery: z.string().optional() }).optional(),
});

function productListReads(request: Request): number {
  return dispatchOperations(request).filter(
    ({ operation, input }) =>
      operation === "entity.list" &&
      listInput.safeParse(input).data?.entity === "product",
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
  const query = "zzqxnomatch";
  const matchesFilteredProductList = (item: DispatchedOperation) => {
    const input = listInput.safeParse(item.input).data;
    return input?.entity === "product" && input.filters?.searchQuery === query;
  };
  const filtered = page.waitForResponse((response) =>
    dispatchesOperation(
      response.request(),
      "entity.list",
      matchesFilteredProductList,
    ),
  );
  await page.goto(`/products?searchQuery=${query}`);
  await expect(
    page.getByRole("heading", { level: 1, name: "Products" }).first(),
  ).toBeVisible();
  const filteredResponse = await filtered;
  expect(filteredResponse.ok(), await filteredResponse.text()).toBe(true);
  const { items } = await operationResult(
    filteredResponse,
    "entity.list",
    z.object({ items: z.array(z.unknown()) }),
    matchesFilteredProductList,
  );
  expect(items).toEqual([]);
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
