import { browserOperationPath } from "~/lib/browser-operation-path";
import { seedMealNutritionPrerequisite } from "./fixtures/recipes";
import {
  openDetailActions,
  selectComboboxItem,
  gotoAuthenticatedPage,
  showDetailSection,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("meal product nutrition preserves entered amounts through creation, edits and removal", async ({
  page,
}, testInfo) => {
  const name = `Nutrition ${Date.now().toString(36).slice(-5)}-${testInfo.workerIndex}`;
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
  await expect(guest.getByLabel(/^Carbs: 0 g\./)).toHaveCount(2);
  await expect(guest.getByLabel(/^Fat: —\./)).toHaveCount(2);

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
  await dialog.getByLabel("Amount").fill("1 1/2");
  await dialog.getByLabel("Unit").fill("serving");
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
  await expect(member.getByLabel(/^Calories: 180 kcal\./)).toHaveCount(2);
  await expect(member.getByLabel(/^Protein: 4\.5 g\./)).toHaveCount(2);
  await expect(member.getByLabel(/^Carbs: 30 g\./)).toHaveCount(2);
  await expect(member.getByLabel(/^Fat: 6 g\./)).toHaveCount(2);
  await productRow.getByText("Details and editing", { exact: true }).click();
  await productRow.getByRole("button", { name: "Edit amount" }).click();
  const editDialog = page.getByRole("dialog", { name: "Edit food" });
  await expect(editDialog.getByLabel("Amount")).toHaveValue("1 1/2");
  await expect(editDialog.getByLabel("Unit")).toHaveValue("serving");
  await editDialog.getByLabel("Amount").fill("2");
  await editDialog.getByRole("button", { name: "Save changes" }).click();
  await expect(editDialog).not.toBeVisible();
  await expect(productRow.getByText(/2 servings?/)).toBeVisible();
  await expect(member.getByText("Estimated weight 60 g")).toBeVisible();
  await expect(member.getByLabel(/^Calories: 240 kcal\./)).toHaveCount(2);
  await expect(member.getByLabel(/^Protein: 6 g\./)).toHaveCount(2);
  await expect(member.getByLabel(/^Carbs: 40 g\./)).toHaveCount(2);
  await expect(member.getByLabel(/^Fat: 8 g\./)).toHaveCount(2);

  await productRow.getByRole("button", { name: "Remove food" }).click();
  await expect(productRow).toHaveCount(0);
});
