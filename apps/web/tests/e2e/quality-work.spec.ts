import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("Work opens on decisions and preserves the active queue across reloads", async ({
  page,
}) => {
  await gotoAuthenticatedPage(page, "/work");
  await expect(
    page.getByRole("heading", { name: "Needs you", level: 2 }),
  ).toBeVisible();
  await page.getByText("Laptop", { exact: true }).click();
  await expect(
    page.getByRole("heading", { name: /Retailer visits/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Desktop order capture/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Import retailer files" }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: /Retailer visits/ }),
  ).toBeVisible();
  await page.getByText("Engineering", { exact: true }).click();
  await expect(
    page.getByRole("heading", { name: /Extraction review/ }),
  ).toBeVisible();
  await page.getByText("Decide", { exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Needs you", level: 2 }),
  ).toBeVisible();
});

test("Quality drills into published checks and returns to the same scorecard", async ({
  page,
}) => {
  await gotoAuthenticatedPage(page, "/system/quality");
  const table = page.getByRole("table", { name: "Entity scorecard" });
  const night = page.getByText("No quality snapshot was retained for tonight.");
  await expect(night.or(table)).toBeVisible();
  if (await night.isVisible()) {
    await expect(page.getByRole("button", { name: /Refresh/ })).toBeDisabled();
    await expect(page.getByText(/Neon is asleep/)).toBeVisible();
    return;
  }
  // A background refresh can reorder the virtualized rows during comparison.
  const filter = page.getByRole("textbox", { name: /Filter entities/ });
  await filter.fill("Product");
  await expect(
    table.getByRole("button", { name: "Cookbook", exact: true }),
  ).toHaveCount(0);
  const product = table.getByRole("button", { name: /^products?$/i });
  await product.click();
  await expect(
    page.getByRole("heading", { name: /^product checks$/i }),
  ).toBeVisible();
  await page.getByRole("button", { name: "With open checks" }).click();
  await expect(
    page
      .getByRole("table", { name: /product comparison/i })
      .locator("tbody tr")
      .first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Back to scorecard" }).click();
  await expect(filter).toHaveValue("Product");
  await expect(product).toBeVisible();
});
