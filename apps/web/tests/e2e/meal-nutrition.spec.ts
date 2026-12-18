import type { Locator } from "@playwright/test";
import { browserOperationPath } from "~/lib/browser-operation-path";
import {
  openDetailActions,
  selectComboboxItem,
  gotoAuthenticatedPage,
  showDetailSection,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { deferredImport } from "./support/deferred-import";

const recipesFixtures = await deferredImport(
  () => import("./fixtures/recipes"),
);

async function expectMacro(
  person: Locator,
  label: string,
  visible: string,
  spoken: string,
) {
  // Check the person total and the single food separately, even with details expanded.
  for (const scope of [person, person.getByRole("listitem")]) {
    const value = scope
      .locator("dl")
      .first()
      .locator("dt")
      .filter({ hasText: label })
      .locator("+ dd");
    await expect(value.locator('[aria-hidden="true"]')).toHaveText(visible);
    await expect(value.locator(".sr-only")).toHaveText(spoken);
  }
}

test("meal product nutrition preserves entered amounts through creation, edits and removal", async ({
  page,
}, testInfo) => {
  const name = `Nutrition ${Date.now().toString(36).slice(-5)}-${testInfo.workerIndex}`;
  const { seedMealNutritionPrerequisite } = await recipesFixtures();
  const fixture = await seedMealNutritionPrerequisite(page, name);
  await gotoAuthenticatedPage(page, `/meals/${fixture.meal.id}`);

  await expect(
    page.getByRole("heading", { name: `${name} meal`, exact: true }),
  ).toBeVisible();
  const guest = (await showDetailSection(page, "nutrition")).getByRole(
    "region",
    { name: `${name} guest nutrition` },
  );
  await expect(guest.getByText(fixture.manualFoodName)).toBeVisible();
  await expectMacro(guest, "Carbs", "0 g", "0 grams");
  await expectMacro(guest, "Fat", "No data", "No data");

  await openDetailActions(page);
  await page.getByRole("button", { name: "Add food", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add food" });
  await selectComboboxItem(
    page,
    dialog.getByRole("combobox", { name: "Person" }),
    `${name} member`,
  );
  await selectComboboxItem(
    page,
    dialog.getByRole("combobox", { name: "Product" }),
    `${name} snack`,
  );
  const unit = dialog.getByRole("combobox", { name: "Unit" });
  await expect(unit).toContainText("serving");
  await unit.click();
  await page.getByRole("option", { name: "g", exact: true }).click();
  await expect(dialog.getByLabel("Amount")).toHaveValue("30");
  await unit.click();
  await page.getByRole("option", { name: /^serving · 30 g$/ }).click();
  await dialog.getByLabel("Amount").fill("1 1/2");
  await expect(dialog).toContainText("Estimated weight 45 g");
  const firstSaveRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.headers()["x-cubby-operation"] === "meal.saveFood",
  );
  await dialog.getByRole("button", { name: "Add food" }).click();
  const dispatcherUrl = (await firstSaveRequest).url();
  expect(new URL(dispatcherUrl).pathname).toBe(
    browserOperationPath("meal.saveFood"),
  );
  expect(new URL(dispatcherUrl).search).toBe("");
  await expect(dialog).not.toBeVisible();

  const member = page.getByRole("region", {
    name: `${name} member nutrition`,
  });
  const productRow = member.getByRole("listitem").filter({
    has: page.getByText(`${name} snack`, { exact: true }),
  });
  await expect(
    member.getByText(`${name} snack`, { exact: true }),
  ).toBeVisible();
  await expect(productRow.getByText(/servings?/)).toBeVisible();
  await expect(productRow.getByText("Estimated weight 45 g")).toBeVisible();
  await expectMacro(member, "Calories", "180 kcal", "180 kilocalories");
  await expectMacro(member, "Protein", "4.5 g", "4.5 grams");
  await expectMacro(member, "Carbs", "30 g", "30 grams");
  await expectMacro(member, "Fat", "6 g", "6 grams");
  await productRow.getByText("Details and editing", { exact: true }).click();
  await productRow.getByRole("button", { name: "Edit amount" }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit food" });
  await expect(editDialog.getByLabel("Amount")).toHaveValue("1 1/2");
  await expect(
    editDialog.getByRole("combobox", { name: "Unit" }),
  ).toContainText("serving");
  await editDialog.getByLabel("Amount").fill("2");
  await editDialog.getByRole("button", { name: "Save changes" }).click();
  await expect(editDialog).not.toBeVisible();
  await expect(productRow.getByText(/2 servings?/)).toBeVisible();
  await expect(member.getByText("Estimated weight 60 g")).toBeVisible();
  await expectMacro(member, "Calories", "240 kcal", "240 kilocalories");
  await expectMacro(member, "Protein", "6 g", "6 grams");
  await expectMacro(member, "Carbs", "40 g", "40 grams");
  await expectMacro(member, "Fat", "8 g", "8 grams");

  await productRow.getByRole("button", { name: "Remove food" }).click();
  await expect(productRow).toHaveCount(0);
});
