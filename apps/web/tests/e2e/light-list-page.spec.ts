import { LIGHT_LIST_PAGE_COOKIE } from "~/entity/entity-list/light-list-page";

import { entityApi } from "./support/entity-api";
import { expect, test } from "./support/e2e-test";

// The trial's two arms must differ only in who renders the list: same rows and
// title, no repeated Products read, and sign-in still decided on the server.
test("the light Products page renders its list in the browser", async ({
  page,
  baseURL,
  browser,
}) => {
  const created = await entityApi(page.request).create("product", {
    name: "Light page kettle",
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  let productReads = 0;
  page.on("request", (request) => {
    const body = request.postData();
    if (!body?.includes('"entity.list"')) return;
    const sent = JSON.parse(body);
    for (const call of sent.batch ?? [sent]) {
      if (call.operation === "entity.list" && call.input.entity === "product")
        productReads += 1;
    }
  });
  const row = page.getByRole("link", { name: "Light page kettle" }).first();

  const full = await page.goto("/products");
  expect(await full?.text()).toContain("Light page kettle");
  await expect(row).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(productReads).toBe(0);

  const cookie = { name: LIGHT_LIST_PAGE_COOKIE, value: "1", url: baseURL! };
  await page.context().addCookies([cookie]);
  const light = await page.goto("/products");
  const html = (await light?.text()) ?? "";
  expect(html).not.toContain("Light page kettle");
  expect(html).toMatch(/<title>[^<]*Products/u);
  await expect(row).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(productReads).toBe(1);

  const visitor = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  await visitor.addCookies([cookie]);
  const guarded = await visitor.request.get("/products", { maxRedirects: 0 });
  expect(guarded.status()).toBe(307);
  await visitor.close();
});
