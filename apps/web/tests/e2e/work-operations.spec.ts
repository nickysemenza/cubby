import { buildEntity } from "#web/tooling/factories/build.ts";
import { ingredientShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { entityApi } from "./support/entity-api";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

const createdIdentity = z.object({ item: z.object({ id: z.string() }) });

test("open the Work ledger and follow a record's Work link", async ({
  page,
}) => {
  const product = await entityApi(page.request).create(
    "product",
    buildEntity("product", {
      name: `Synthetic Work ledger product ${Date.now()}`,
    }),
  );
  expect(product.status(), await product.text()).toBe(200);
  const productId = createdIdentity.parse(product.parsedBody).item.id;
  await gotoAuthenticatedPage(page, "/work");
  await expect(
    page.getByRole("heading", { name: "Work", level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Needs you", level: 2 }),
  ).toHaveCount(0);

  await gotoAuthenticatedPage(page, `/products/${productId}`);
  await page.getByRole("button", { name: "How Cubby knows this" }).click();
  await page.getByRole("link", { name: "View work for this record" }).click();
  await expect(page).toHaveURL(new RegExp(`/work\\?record=${productId}$`));
  await expect(
    page.getByRole("heading", { name: "Work", level: 1 }),
  ).toBeVisible();
});

test("understand maintenance, preview a manual recipe repair, and verify its stored outcome", async ({
  page,
}) => {
  const api = entityApi(page.request);
  const suffix = Date.now();
  const name = `Synthetic repair flour ${suffix}`;
  const ingredient = await api.create(
    "ingredient",
    buildEntity("ingredient", { name }),
  );
  expect(ingredient.status(), await ingredient.text()).toBe(200);
  const ingredientId = ingredientShortcode.parse(
    createdIdentity.parse(ingredient.parsedBody).item.id,
  );
  const recipe = await api.create(
    "recipe",
    buildEntity("recipe", {
      name: `Synthetic repair tart ${suffix}`,
      sections: [
        {
          name: "Crust",
          ingredients: [
            {
              type: "ingredient",
              ingredientId,
              recipeId: null,
              amounts: [{ value: 999, unit: "g" }],
              rawLine: `2 cups ${name}`,
            },
          ],
          instructions: [{ instruction: "Mix." }],
        },
      ],
    }),
  );
  expect(recipe.status(), await recipe.text()).toBe(200);
  const recipeId = createdIdentity.parse(recipe.parsedBody).item.id;
  const storedRecipe = async () =>
    (await api.get("recipe", recipeId)).parsedBody;

  await page.setViewportSize({ width: 1440, height: 1100 });
  await gotoAuthenticatedPage(page, "/work?tab=decide");
  await expect(
    page.getByRole("heading", { name: "Needs you", level: 2 }),
  ).toBeVisible();
  await expect(page.getByTestId("work-health")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
  await gotoAuthenticatedPage(page, "/system/background");
  const goalsList = page.getByRole("list", { name: "Background work goals" });
  const quietHoursEmpty = page.getByText(/No quiet-hours copy was retained/i);
  await expect(goalsList.or(quietHoursEmpty)).toBeVisible();
  if (await goalsList.isVisible()) {
    await expect(
      page.getByRole("region", { name: "Shared limits" }),
    ).toBeVisible();
  } else {
    await expect(page.getByRole("button", { name: /Refresh/i })).toHaveCount(0);
  }

  await page.goto("/JOB-SYNTH12345");
  await expect(page).toHaveURL(/\/work\?from=jobs/);
  await expect(
    page.getByText(
      "Jobs moved to Work. See Maintenance for recurring jobs and their last results.",
    ),
  ).toBeVisible();

  await gotoAuthenticatedPage(page, "/settings/maintenance");
  await expect(
    page.getByRole("heading", { name: "Daily maintenance", exact: true }),
  ).toBeVisible();
  const apply = page.getByRole("button", { name: "Apply reparse repair" });
  await expect(apply).toBeDisabled();
  const reparse = page.getByRole("group", {
    name: "Re-parse lines",
    exact: true,
  });
  await reparse.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(apply).toBeEnabled();
  await expect(
    page.getByRole("table").filter({
      has: page.getByRole("columnheader", { name: "Proposed", exact: true }),
    }),
  ).toContainText("999 g");
  await expect.poll(storedRecipe).toMatchObject({
    sections: [{ ingredients: [{ amounts: [{ value: 999, unit: "g" }] }] }],
  });

  await apply.click();
  await expect.poll(storedRecipe).toMatchObject({
    sections: [{ ingredients: [{ amounts: [{ value: 2, unit: "cup" }] }] }],
  });
  await expect(apply).toBeDisabled();
});

test("navigate Background work, accessible SystemMap list, Infra Database, and Quality Lineage across desktop and mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await gotoAuthenticatedPage(page, "/system/background");
  const goalsList = page.getByRole("list", { name: "Background work goals" });
  const quietHoursEmpty = page.getByText(/No quiet-hours copy was retained/i);
  await expect(goalsList.or(quietHoursEmpty)).toBeVisible();
  if (await goalsList.isVisible()) {
    await expect(
      page.getByRole("heading", { name: "Stuck items", level: 2 }),
    ).toBeVisible();
  } else {
    await expect(page.getByRole("button", { name: /Refresh/i })).toHaveCount(0);
  }

  await gotoAuthenticatedPage(page, "/system/pipelines?view=map");
  await expect(page).toHaveURL(/\/system\/background\?.*view=map/);
  await page.getByRole("button", { name: "Component list" }).click();
  await page.getByRole("button", { name: /Neon Postgres/i }).click();
  await expect(
    page.getByRole("heading", { name: "Neon Postgres", level: 2 }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Connected edges/i, level: 3 }),
  ).toBeVisible();

  await gotoAuthenticatedPage(page, "/system/infra?view=database");
  await expect(
    page.getByRole("button", { name: "Database", pressed: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Database operations (24h)", level: 2 }),
  ).toBeVisible();

  await gotoAuthenticatedPage(page, "/system/quality?view=lineage");
  await expect(
    page.getByText(
      /Read-only observation · never triggers repair on navigation|Derived projection check skipped during quiet hours/,
    ),
  ).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await gotoAuthenticatedPage(page, "/system/background");
  await expect(goalsList.or(quietHoursEmpty)).toBeVisible();
  const mobilePageOverflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(mobilePageOverflow).toBe(false);

  await gotoAuthenticatedPage(page, "/system/background?view=map");
  await page.getByRole("button", { name: "Component list" }).click();
  await page.getByRole("button", { name: /Neon Postgres/i }).click();
  await expect(
    page.getByRole("heading", { name: "Neon Postgres", level: 2 }),
  ).toBeVisible();
  const hasHorizontalOverflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth >
      document.documentElement.clientWidth,
  );
  expect(hasHorizontalOverflow).toBe(false);
});
