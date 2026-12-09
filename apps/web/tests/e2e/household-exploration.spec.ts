import type { PgTable } from "drizzle-orm/pg-core";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { eq } from "drizzle-orm";
import * as schema from "~/server/db/schema";
import { getDb } from "~/server/db/helpers/core";
import { getRelationalDb } from "~/server/db/relational";
import { getFixtureDb } from "./fixtures/core";
import {
  gotoAuthenticatedPage,
  showDetailSection,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { seedHouseholdRuntime } from "./fixtures/household";

test.beforeAll(async ({ e2eRuntime }) => {
  test.setTimeout(120_000);
  await seedHouseholdRuntime(e2eRuntime);
});

// Stored-graph, idempotence and external-storage failures belong to the
// PostgreSQL fixture contract. This journey covers the browser read boundary.
test("connected household supports wardrobe screenshots and garden exploration", async ({
  page,
}, testInfo) => {
  const db = getDb(getFixtureDb());
  const shirt = await getRelationalDb(db).query.product.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(
          table,
          eq(schema.product.name, "Cedar Cotton Field Shirt"),
        ),
    },
  });
  const garden = await getRelationalDb(db).query.location.findFirst({
    where: {
      RAW: (table: PgTable) =>
        relationalSql(table, eq(schema.location.name, "Cedar Raised Beds")),
    },
  });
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
        name: `${shirt.name} · Cedar Wardrobe`,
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
        name: "Cedar Lettuce cultivar · Lettuce",
        exact: true,
      })
      .first(),
  ).toBeVisible();
  await showDetailSection(page, "garden-entries");
});
