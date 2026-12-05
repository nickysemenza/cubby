import { buildEntity } from "#web/tooling/factories/build.ts";
import { ingredientShortcode } from "@cubby/schemas/identifiers";
import { workCauseQueueOutput } from "@cubby/schemas/work-queue";
import { z } from "zod";

import { entityApi } from "./support/entity-api";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { dispatchesOperation, operationResult } from "./support/dispatch-wire";

const createdIdentity = z.object({ item: z.object({ id: z.string() }) });
const causePage = z.object({
  cause: z.string().min(1),
  limit: z.number().positive(),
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
  const product = await api.create(
    "product",
    buildEntity("product", {
      name: `Synthetic work product ${suffix}`,
      categoryId: null,
    }),
  );
  expect(product.status(), await product.text()).toBe(200);
  const storedRecipe = async () =>
    (await api.get("recipe", recipeId)).parsedBody;

  await page.setViewportSize({ width: 1440, height: 1100 });
  await gotoAuthenticatedPage(page, "/work");
  await expect(
    page.getByRole("heading", { name: "Needs you", exact: false }),
  ).toBeVisible();
  await expect(page.getByTestId("work-health")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
  const workPages = page.getByRole("navigation", { name: "Needs you pages" });
  await expect(
    workPages.getByRole("link", { name: "Needs you" }),
  ).toBeVisible();
  await expect(workPages.getByRole("link", { name: "Rules" })).toBeVisible();

  await workPages.getByRole("link", { name: "Handled" }).click();
  await expect(page).toHaveURL(/\/work\/handled/);

  await gotoAuthenticatedPage(page, "/system/pipelines");
  await expect(page.getByTestId("work-health")).toContainText(
    /stuck|Catching up/i,
  );

  await gotoAuthenticatedPage(
    page,
    "/system/pipelines?pane=queue&reason=product_category",
  );
  const summary = page
    .locator('[data-detail-section][id^="work-cause-"]')
    .first();
  await expect(summary).toBeVisible();
  const expectedCount = Number(
    (await summary.locator(".record-band-count").innerText()).replaceAll(
      ",",
      "",
    ),
  );
  const selected = page.waitForResponse((response) =>
    dispatchesOperation(
      response.request(),
      "workQueue.queue",
      ({ input }) => causePage.safeParse(input).success,
    ),
  );
  await summary.getByRole("button", { name: "Open in Records" }).click();
  expect(
    (
      await operationResult(
        await selected,
        "workQueue.queue",
        workCauseQueueOutput,
      )
    ).items,
  ).toHaveLength(expectedCount);
  await expect(page).toHaveURL(/layout=table/);
  const cause = new URL(page.url()).searchParams.get("cause");
  expect(cause).toEqual(expect.any(String));
  await page.getByRole("button", { name: "Summary", exact: true }).click();
  await expect(summary).toBeVisible();
  await page.getByRole("button", { name: "Pivot", exact: true }).click();
  const cell = page
    .locator("[data-pivot-cell]:not([aria-disabled=true])")
    .first();
  await expect(cell).toBeVisible();
  await cell.focus();
  await page.keyboard.press("ArrowRight");
  await cell.focus();
  const expectedCellCount = Number(
    (await cell.innerText()).replaceAll(",", ""),
  );
  const pivotDrilled = page.waitForRequest((request) =>
    dispatchesOperation(
      request,
      "workQueue.queue",
      ({ input }) => causePage.safeParse(input).success,
    ),
  );
  await cell.click();
  const drillRequest = await pivotDrilled;
  expect(
    dispatchesOperation(
      drillRequest,
      "workQueue.queue",
      ({ input }) =>
        causePage
          .extend({ entity: z.array(z.string()).nonempty() })
          .safeParse(input).success,
    ),
  ).toBe(true);
  const drillResponse = await drillRequest.response();
  if (!drillResponse) throw new Error("Records request produced no response");
  expect(
    (
      await operationResult(
        drillResponse,
        "workQueue.queue",
        workCauseQueueOutput,
      )
    ).items,
  ).toHaveLength(expectedCellCount);
  await expect(page).toHaveURL(/layout=table/);
  await expect
    .poll(() => new URL(page.url()).searchParams.get("entity"))
    .toBeTruthy();
  expect(new URL(page.url()).searchParams.get("cause")).toBe(cause);
  await page.reload();
  await expect(
    page
      .getByRole("group", { name: "Work queue layout" })
      .getByRole("button", { name: "Records", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");

  await page.goto("/JOB-SYNTH12345");
  await expect(page).toHaveURL(/\/work\?from=jobs/);
  await expect(
    page.getByText(
      "Open a record's machinery to inspect its scopes, Asks and Passes.",
    ),
  ).toBeVisible();

  await gotoAuthenticatedPage(page, "/settings#maintenance");
  await expect(
    page.getByRole("heading", { name: "Daily maintenance", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Email original disposal", { exact: true }),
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
