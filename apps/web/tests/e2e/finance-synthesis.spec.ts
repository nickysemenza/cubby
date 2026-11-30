import { createEntityFixture } from "./fixtures/core";
import {
  escapeRegExp,
  gotoAuthenticatedPage,
  uniqueName,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("expense analytics breaks spend down by root Spending Category and charts money flow", async ({
  page,
}, testInfo) => {
  const name = uniqueName(testInfo, "Synthetic synthesis");
  const root = await createEntityFixture(page, "spendingCategory", {
    name: `${name} home`,
  });
  const child = await createEntityFixture(page, "spendingCategory", {
    name: `${name} home linens`,
    parentId: root.id,
  });
  const project = await createEntityFixture(page, "project", { name });
  const expense = (label: string, cost: number, spendingCategoryId?: string) =>
    createEntityFixture(page, "expense", {
      name: `${name} ${label}`,
      projectId: project.id,
      date: "2026-09-01",
      cost,
      trade: "other",
      costType: "materials",
      ...(spendingCategoryId ? { spendingCategoryId } : {}),
    });
  await expense("sheets", 60.25, child.id);
  await expense("towels", 15.5, root.id);
  await expense("unsorted", 25.1);

  await gotoAuthenticatedPage(
    page,
    `/finance/expenses?view=analytics&project=${project.id}`,
  );
  await expect(
    page.getByRole("heading", { name: "Spending by Cost Type" }),
  ).toBeVisible();

  await page
    .getByRole("navigation", { name: "Section index" })
    .getByRole("link", { name: "Money flow", exact: true })
    .click();
  await expect(page.locator("#money-flow")).toBeFocused();
  await expect(page).toHaveURL(new RegExp(`project=${project.id}#money-flow$`));

  // Child spend rolls up to its root; no-category spend stays its own bucket.
  const breakdown = page.getByRole("figure", {
    name: /Net spend by root spending category/,
  });
  await expect(breakdown).toHaveAccessibleName(
    new RegExp(`${escapeRegExp(`${name} home`)} \\$75\\.75(,|$)`),
  );
  await expect(breakdown).toHaveAccessibleName(/Uncategorized \$25\.10(,|$)/);

  const flow = page.getByRole("figure", { name: /^Money flow of/ });
  await expect(flow).toHaveAccessibleName(/\$100\.85/);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /^Jump to:/ }).click();
  await page
    .getByRole("menuitem", { name: "Monthly Spend", exact: true })
    .click();
  await expect(page.locator("#monthly-spend")).toBeFocused();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});
