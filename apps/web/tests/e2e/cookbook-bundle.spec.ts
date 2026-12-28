import { syntheticCookbookArchive } from "../../tooling/test/cookbook-bundle-fixture";
import { BROWSER_OPERATION_PATH } from "~/lib/browser-operation-path";
import { dispatchesOperation, unbatchFor } from "./support/dispatch-wire";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

test("imports an incomplete cookbook bundle, retries its staged photo, and preserves success on reselection", async ({
  page,
}) => {
  const name = `Synthetic bundle ${Date.now()}`;
  const fixture = syntheticCookbookArchive(name, undefined, true);
  const file = {
    name: "synthetic.cookbook",
    mimeType: "application/octet-stream",
    buffer: fixture.bytes,
  };
  // Browser mutations automatically retry once on an uncertain network drop
  // with the same Idempotency-Key; fail both the initial send and that bounded
  // automatic retry so the card surfaces the manual "Retry photo" button.
  let remainingPhotoFailures = 2;
  await page.route(`**${BROWSER_OPERATION_PATH}/*`, async (route) => {
    if (await unbatchFor(route, ["recipe.attachCookbookRecipePhoto"])) return;
    if (
      remainingPhotoFailures > 0 &&
      dispatchesOperation(route.request(), "recipe.attachCookbookRecipePhoto")
    ) {
      remainingPhotoFailures -= 1;
      await route.abort("failed");
    } else await route.continue();
  });
  await gotoAuthenticatedPage(page, "/recipes/import");
  const input = page.locator('input[type="file"][accept*=".cookbook"]').first();
  await input.setInputFiles(file);
  await expect(
    page.getByText(
      "This extraction is incomplete. Review the available recipes and the run report before importing.",
      { exact: true },
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Import 1", exact: true }).click();
  const imported = page.getByRole("link", { name: "Imported", exact: true });
  await expect(imported).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Retry photo", exact: true }),
  ).toBeVisible();
  const destination = await imported.getAttribute("href");
  if (!destination) throw new Error("Imported recipe has no destination");
  await page.getByRole("button", { name: "Retry photo", exact: true }).click();
  await expect(page.getByText(/^Photo (?:already )?attached$/)).toBeVisible({
    timeout: 30000,
  });
  await input.setInputFiles({ ...file, name: "reselected.cookbook" });
  await expect(imported).toHaveAttribute("href", destination);
  await page.getByRole("button", { name: "Import 1", exact: true }).click();
  await expect(
    page.getByText("Existing photo preserved", { exact: true }),
  ).toBeVisible();
  await expect(imported).toHaveAttribute("href", destination);
  // A recipe's result shows before the run's stream closes; leaving earlier
  // is (correctly) blocked by the "Leave and lose this run?" dialog.
  await expect(
    page.getByText("Keep this page open", { exact: false }),
  ).toHaveCount(0);
  await imported.click();
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: `${name} carrots`,
      exact: true,
    }),
  ).toBeVisible();
  // The cover beside the title, and the photo it came from.
  for (const photo of [
    page.locator('[data-slot="record-identity"] img').first(),
    page
      .getByRole("region", { name: "Photos", exact: true })
      .getByRole("img", { name: "shared.png", exact: true }),
  ]) {
    await expect(photo).toBeVisible();
    await expect
      .poll(() =>
        photo.evaluate((element: HTMLImageElement) => element.naturalWidth),
      )
      .toBeGreaterThan(0);
  }
});
