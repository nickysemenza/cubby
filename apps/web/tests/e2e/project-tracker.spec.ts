import {
  gotoAuthenticatedPage,
  openCommandPalette,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { deferredImport } from "./support/deferred-import";

const catalogFixtures = await deferredImport(
  () => import("./fixtures/catalog"),
);

test("command palette search deep-links a task straight to its detail page", async ({
  page,
}) => {
  const name = `e2e palette task ${Date.now()}`;
  const { seedTaskPrerequisite } = await catalogFixtures();
  const task = await seedTaskPrerequisite(page, { name });
  await gotoAuthenticatedPage(page, "/tasks");

  const palette = await openCommandPalette(page);
  await palette.getByPlaceholder("Search, go, or add…").fill(`tasks:${name}`);
  const resultName = palette
    .locator("div.truncate.text-sm", { hasText: name })
    .first();
  await expect(resultName).toBeVisible();
  await resultName.click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}$`));
  await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
});
