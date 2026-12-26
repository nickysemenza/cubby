import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("a destination keeps its owner across desktop shortcuts, phone tabs and reload", async ({
  page,
}) => {
  await gotoAuthenticatedPage(page, "/work");
  const main = page.getByRole("list", { name: "Main", exact: true });
  const shortcuts = page.getByRole("list", { name: "Shortcuts" });
  await expect(main.getByRole("link")).toHaveCount(5);
  await expect(shortcuts.getByRole("link")).toHaveCount(7);
  await shortcuts.getByRole("link", { name: /^Tasks/ }).click();
  await expect(page).toHaveURL(/\/tasks(\?|$)/);
  await page.setViewportSize({ width: 390, height: 844 });
  const tabs = page.getByRole("navigation", { name: "Main navigation" });
  await expect(tabs.getByRole("link")).toHaveCount(5);
  await expect(tabs.getByRole("link", { name: "Plan" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await tabs.getByRole("link", { name: "Records" }).click();
  await page
    .getByRole("searchbox", { name: "Find a list or page" })
    .fill("Garden plan");
  await page
    .getByRole("list", { name: "Matching pages" })
    .getByRole("link", { name: /Garden year/ })
    .click();
  await expect(page).toHaveURL(/\/garden\?.*mode=plan/);
  await page.reload();
  await expect(tabs.getByRole("link", { name: "Plan" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("phone Plan opens this week and keeps an explicit month on reload", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoAuthenticatedPage(page, "/work");
  const tabs = page.getByRole("navigation", { name: "Main navigation" });
  await tabs.getByRole("link", { name: "Plan" }).click();
  await expect(page).toHaveURL(/\/calendar(\?|$)/);
  await expect(page.getByRole("button", { name: "Next week" })).toBeVisible();
  await page.getByRole("button", { name: "Month", exact: true }).click();
  await expect(page).toHaveURL(/period=month/);
  await page.reload();
  await expect(page.getByRole("button", { name: "Next month" })).toBeVisible();
  await page.getByRole("button", { name: "Week", exact: true }).click();
  await expect(page).not.toHaveURL(/period=/);
  await expect(page.getByRole("button", { name: "Next week" })).toBeVisible();
});
