import { ensureMemberParty } from "./fixtures/core";
import { createProduct, gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("Work keeps decisions and other queues reachable across reloads", async ({
  page,
}) => {
  await ensureMemberParty(page, "Synthetic work member");
  await gotoAuthenticatedPage(page, "/work");
  await expect(page.getByRole("table", { name: "Work queue" })).toBeVisible();
  await page.getByRole("link", { name: "Capture review and files" }).click();
  await expect(
    page.getByRole("heading", { name: /Retailer visits/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Browser Companion/ }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("heading", { name: /Retailer visits/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Extraction review" }).click();
  await expect(
    page.getByRole("heading", { name: /Extraction review/ }),
  ).toBeVisible();
  await gotoAuthenticatedPage(page, "/work?tab=records");
  await expect(
    page.getByRole("search", { name: "Search All records" }),
  ).toBeVisible();
});

test("Retired quality and reconciliation views redirect to Work Checklists and Purchases while keeping system tools", async ({
  page,
}) => {
  await ensureMemberParty(page, "Synthetic checklist member");
  await createProduct(page, "Checklist kettle");
  await gotoAuthenticatedPage(page, "/system/quality?view=scorecard");
  await expect(page).toHaveURL(/\/work\?tab=checklists/);
  const productsToggle = page.getByRole("button", { name: /^Products$/ });
  await expect(productsToggle).toBeVisible();
  await productsToggle.click();
  await expect(page.getByText("View products in All records")).toBeVisible();

  await gotoAuthenticatedPage(page, "/system/quality?view=rubric");
  await expect(page).toHaveURL(/\/work\?tab=checklists/);

  await gotoAuthenticatedPage(page, "/system/quality");
  await expect(page.getByRole("button", { name: "Integrity" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "External IDs" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Lineage" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Scorecard" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Rubric" })).toHaveCount(0);

  await gotoAuthenticatedPage(page, "/system/background?view=reconciliation");
  await expect(page).toHaveURL(/\/purchases/);
});
