import { ingredientShortcode } from "@cubby/schemas/identifiers";
import { z } from "zod";

import { buildEntityFixture } from "./fixtures/core";
import { entityApi } from "./support/entity-api";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

const createdIdentity = z.object({ item: z.object({ id: z.string() }) });

test("understand maintenance, preview a manual recipe repair, and verify its stored outcome", async ({
  page,
}) => {
  const api = entityApi(page.request);
  const suffix = Date.now();
  const name = `Synthetic repair flour ${suffix}`;
  const ingredient = await api.create(
    "ingredient",
    await buildEntityFixture("ingredient", { name }),
  );
  expect(ingredient.status(), await ingredient.text()).toBe(200);
  const ingredientId = ingredientShortcode.parse(
    createdIdentity.parse(ingredient.parsedBody).item.id,
  );
  const recipe = await api.create(
    "recipe",
    await buildEntityFixture("recipe", {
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
  await gotoAuthenticatedPage(page, "/work");
  await expect(
    page.getByRole("heading", { name: "Needs you", level: 2 }),
  ).toBeVisible();
  await expect(page.getByTestId("work-health")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
  await gotoAuthenticatedPage(page, "/system/pipelines");
  await expect(page.getByTestId("work-health")).toContainText(
    /stuck|Catching up/i,
  );

  await page.goto("/JOB-SYNTH12345");
  await expect(page).toHaveURL(/\/work\?from=jobs/);
  await expect(
    page.getByText(
      "Jobs moved: each record now shows its own background work.",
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

test("navigate A · Impact Ledger, accessible SystemMap list, Infra Database, and Quality Lineage across desktop and mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await gotoAuthenticatedPage(page, "/system/pipelines");
  await expect(
    page.getByRole("heading", { name: "Impact ledger", level: 2 }),
  ).toBeVisible();

  await gotoAuthenticatedPage(page, "/system/pipelines?view=map");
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
  const api = entityApi(page.request);
  const mobileIng = await api.create(
    "ingredient",
    await buildEntityFixture("ingredient", {
      name: `Synthetic mobile ledger ${Date.now()}`,
    }),
  );
  expect(mobileIng.status(), await mobileIng.text()).toBe(200);
  await gotoAuthenticatedPage(page, "/system/pipelines");
  const ledgerRow = page
    .getByRole("button", { name: /Derived projections/i })
    .first();
  await expect(ledgerRow).toBeVisible();
  await ledgerRow.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const sheetLayout = await page.evaluate(() => {
    const dialog = document.querySelector("[role='dialog']");
    const scrollBody = dialog?.querySelector<HTMLElement>(
      "[data-side-panel] > .overflow-y-auto",
    );
    if (!dialog || !scrollBody) {
      return {
        horizontalOverflow: true,
        hasScrollBody: false,
        fitsWithinDialog: false,
        canScrollTallContent: false,
      };
    }
    const spacer = document.createElement("div");
    spacer.style.height = "1600px";
    scrollBody.append(spacer);
    const dialogRect = dialog.getBoundingClientRect();
    const scrollRect = scrollBody.getBoundingClientRect();
    scrollBody.scrollTop = 200;
    const scrolled = scrollBody.scrollTop > 0;
    const fits =
      scrollRect.height > 0 && scrollRect.height <= dialogRect.height + 1;
    spacer.remove();
    return {
      horizontalOverflow:
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
      hasScrollBody: true,
      fitsWithinDialog: fits,
      canScrollTallContent: scrolled,
    };
  });
  expect(sheetLayout).toEqual({
    horizontalOverflow: false,
    hasScrollBody: true,
    fitsWithinDialog: true,
    canScrollTallContent: true,
  });
  await page.getByRole("button", { name: "Close panel" }).click();

  await gotoAuthenticatedPage(page, "/system/pipelines?view=map");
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
