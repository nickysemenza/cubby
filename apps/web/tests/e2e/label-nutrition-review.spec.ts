import type { Page } from "@playwright/test";
import {
  gotoAuthenticatedPage,
  showDetailSection,
} from "./support/e2e-helpers";
import { createEntityFixture } from "./fixtures/core";
import { expect, test } from "./support/e2e-test";
import { deferredImport } from "./support/deferred-import";

const photosFixtures = await deferredImport(() => import("./fixtures/photos"));
const labelNutritionFixtures = await deferredImport(
  () => import("./fixtures/label-nutrition"),
);

async function seedLabelReview(page: Page, objectStorageUrl: string) {
  const name = `E2E label panel ${Date.now()}`;
  // Product/photo creation is covered by photo-group-review.spec.ts.
  const product = await createEntityFixture(page, "product", {
    name,
    labelNutrition: {
      servingGrams: 30,
      nutrients: { kcal: 90, fat: 2 },
      source: "Synthetic prior label",
    },
  });
  const { seedImagePrerequisite, attachProductImagePrerequisite } =
    await photosFixtures();
  const label = await seedImagePrerequisite(
    "synthetic-wardrobe-label",
    objectStorageUrl,
  );
  await attachProductImagePrerequisite(page, label.id, product.id, "label");
  const { seedDetectedLabelNutrition } = await labelNutritionFixtures();
  const imageCode = await seedDetectedLabelNutrition(name);
  await gotoAuthenticatedPage(page, `/products/${product.id}`);
  await showDetailSection(page, "labels");
  const dialog = page.getByRole("dialog");
  const review = page.getByRole("button", {
    name: "Review detected nutrition",
    exact: true,
  });
  return { name, imageCode, dialog, review };
}

test("detected label nutrition stays editable and Save persists the panel evidence", async ({
  page,
  e2eRuntime,
}) => {
  const { name, imageCode, dialog, review } = await seedLabelReview(
    page,
    e2eRuntime.objectStorageUrl,
  );
  await review.click();
  const nutrition = dialog.getByRole("button", {
    name: "Nutrition",
    exact: true,
  });
  await expect(nutrition).toBeVisible();
  if ((await nutrition.getAttribute("aria-expanded")) === "false") {
    await nutrition.click();
  }
  await expect(nutrition).toHaveAttribute("aria-expanded", "true");
  await dialog.getByLabel("Serving size, as printed (g)").fill("45");
  await dialog
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  await expect(dialog).not.toBeVisible();
  const { readStoredLabelNutrition } = await labelNutritionFixtures();
  const saved = await readStoredLabelNutrition(name);
  expect(saved?.servingGrams).toBe(45);
  expect(saved?.nutrients).toEqual({ kcal: 120, protein: 4, sodium: 0 });
  expect(saved?.source).toContain(imageCode);
  expect(saved?.inferredZeroNutrients).toEqual(["fat"]);
  expect(saved?.inferenceEvidence).toBe(
    "Not a significant source of total fat.",
  );
  await showDetailSection(page, "nutrition");
  await expect(page.getByText(/inferred zero/).first()).toBeVisible();
  await expect(review).toHaveCount(0);
});
