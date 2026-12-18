import { eq } from "drizzle-orm";
import * as schema from "~/server/db/schema";
import { getDb } from "~/server/db/helpers/core";
import { getFixtureDb } from "./fixtures/core";
import {
  gotoAuthenticatedPage,
  showDetailSection,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { deferredImport } from "./support/deferred-import";

const householdFixtures = await deferredImport(
  () => import("./fixtures/household"),
);

test.beforeAll(async ({ e2eRuntime }) => {
  test.setTimeout(120_000);
  const { seedHouseholdRuntime } = await householdFixtures();
  await seedHouseholdRuntime(e2eRuntime);
});

// Stored-graph, idempotence and external-storage failures belong to the
// PostgreSQL fixture contract. This journey covers the browser read boundary.
test("connected household supports wardrobe screenshots and garden exploration", async ({
  page,
}, testInfo) => {
  const db = getDb(getFixtureDb());
  const [shirt] = await db
    .select()
    .from(schema.product)
    .where(eq(schema.product.name, "Cotton field shirt"))
    .limit(1);
  const [garden] = await db
    .select()
    .from(schema.location)
    .where(eq(schema.location.name, "Raised beds"))
    .limit(1);
  if (!shirt || !garden)
    throw new Error("Shared exploration household is missing curated records");
  await gotoAuthenticatedPage(page, `/products/${shirt.shortcode}`);
  await expect(
    page.getByRole("heading", { name: shirt.name, exact: true }).first(),
  ).toBeVisible({ timeout: 30_000 });
  await showDetailSection(page, "stocked-at");
  await expect(
    page
      .getByRole("link", {
        name: `${shirt.name} · Wardrobe`,
        exact: true,
      })
      .first(),
  ).toBeVisible({ timeout: 30_000 });
  const screenshot = testInfo.outputPath("synthetic-household-wardrobe.png");
  await page.screenshot({ path: screenshot, fullPage: true });
  await testInfo.attach("Synthetic household wardrobe", {
    path: screenshot,
    contentType: "image/png",
  });
  await gotoAuthenticatedPage(page, `/locations/${garden.shortcode}#plantings`);
  await expect(page.locator("#plantings")).toBeVisible();
  await expect(
    page
      .locator("#plantings")
      .getByRole("link", {
        name: "Buttercrunch · Lettuce",
        exact: true,
      })
      .first(),
  ).toBeVisible();
  await showDetailSection(page, "garden-entries");
});

for (const name of ["Rolled oats", "Crunchy granola"]) {
  test(`${name} shows Nutrition Facts and source coverage on Overview`, async ({
    page,
  }, testInfo) => {
    if (name === "Crunchy granola")
      await page.setViewportSize({ width: 390, height: 844 });
    const db = getDb(getFixtureDb());
    const [ingredient] = await db
      .select({ shortcode: schema.ingredient.shortcode })
      .from(schema.ingredient)
      .where(eq(schema.ingredient.name, name));
    if (!ingredient) throw new Error(`Missing breakfast ingredient: ${name}`);
    await gotoAuthenticatedPage(page, `/ingredients/${ingredient.shortcode}`);
    await expect(
      page.getByRole("heading", { name: "Nutrition Facts" }),
    ).toBeVisible();
    const calories = page.getByRole("button", { name: /^Calories/ });
    await expect(calories).toContainText(
      name === "Rolled oats" ? "360–380 kcal" : "proxy 1/4",
    );
    await testInfo.attach(`${name} overview`, {
      body: await page.screenshot({ fullPage: true, animations: "disabled" }),
      contentType: "image/png",
    });
    await calories.click();
    const sources = page.getByRole("dialog", { name: "Calories" });
    await expect(sources).toBeVisible();
    await testInfo.attach(`${name} sources`, {
      body: await page.screenshot({ animations: "disabled" }),
      contentType: "image/png",
    });
    if (name === "Rolled oats") {
      await expect(sources.getByText("Low · 360 kcal")).toHaveCount(2);
      await expect(
        page.getByText("3 of 3 formulations report this nutrient."),
      ).toBeVisible();
      await expect(
        sources.getByRole("button", { name: "2 packages" }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: /Compare products/ }).click();
      await expect(page.getByText("In stock", { exact: true })).toHaveCount(2);
      await expect(
        page.getByRole("button", { name: /Label and sources/ }),
      ).toHaveCount(4);
    } else {
      await expect(sources.getByText("Not counted")).toHaveCount(3);
      await expect(
        sources.getByText("Maple oat clusters", { exact: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(calories).toBeVisible();
      await expect(page.getByText(/A serving size alone/)).toBeVisible();
    }
    await testInfo.attach(name, {
      body: await page.screenshot({ fullPage: true, animations: "disabled" }),
      contentType: "image/png",
    });
  });
}
