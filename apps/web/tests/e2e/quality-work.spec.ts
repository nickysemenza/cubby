import { createProduct, gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("Work keeps decisions and other queues reachable across reloads", async ({
  page,
}) => {
  await gotoAuthenticatedPage(page, "/work?tab=decide");
  await expect(
    page.getByRole("heading", { name: "Needs you", level: 2 }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Chrome", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: /Retailer visits/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Browser Companion/ }),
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

test("Quality drills into a type's rules, checks a record and returns to the scorecard", async ({
  page,
}) => {
  await createProduct(page, "Rubric kettle");
  await gotoAuthenticatedPage(page, "/system/quality");
  const table = page.getByRole("table", { name: "Entity scorecard" });
  const night = page.getByText("No quality snapshot was retained for tonight.");
  await expect(night.or(table)).toBeVisible();
  if (await night.isVisible()) {
    await page.getByRole("button", { name: /Refresh/ }).click();
    await expect(table).toBeVisible();
  }
  // A background refresh can reorder the virtualized rows before the click.
  const filter = page.getByRole("textbox", { name: /Filter entities/ });
  await filter.fill("Product");
  await expect(
    table.getByRole("link", { name: "Cookbook", exact: true }),
  ).toHaveCount(0);
  await table.getByRole("link", { name: /^products?$/i }).click();
  const rules = page.getByRole("table", { name: "Products quality checks" });
  await expect(rules).toContainText("Applies");
  await page.getByRole("combobox", { name: "Check a record" }).click();
  await page.getByRole("option", { name: /Rubric kettle/ }).click();
  await expect(page).toHaveURL(/record=PRD-/);
  await expect(
    rules.getByRole("columnheader", { name: "Result" }),
  ).toBeVisible();
  await page.getByText("Scorecard", { exact: true }).click();
  await expect(table).toBeVisible();
});
