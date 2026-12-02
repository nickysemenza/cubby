import { buildEntity } from "#web/tooling/factories/build.ts";
import { workScheduleSchema } from "@cubby/schemas/kernel/work-windows";
import { ingredientShortcode } from "@cubby/schemas/identifiers";
import { workQueueOutSchema } from "@cubby/schemas/work-queue";
import type { Response } from "@playwright/test";
import { z } from "zod";

import { ensureMemberParty } from "./fixtures/core";
import { entityApi } from "./support/entity-api";
import { gotoAuthenticatedPage } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import {
  type DispatchedOperation,
  dispatchesOperation,
  operationResult,
} from "./support/dispatch-wire";

const createdIdentity = z.object({ item: z.object({ id: z.string() }) });
/** A records page filtered by Reason, as a summary or pivot drill requests it. */
const drilledPage = z.object({
  pageSize: z.number().positive(),
  reason: z.array(z.string()).nonempty(),
});

test("understand maintenance, preview a manual recipe repair, and verify its stored outcome", async ({
  page,
}, testInfo) => {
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
  await gotoAuthenticatedPage(page, "/work");
  await expect(
    page.getByRole("heading", { name: "Needs you", exact: false }),
  ).toBeVisible();
  await expect(page.getByTestId("work-health")).toContainText(
    /stuck|Catching up/i,
  );
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Queue by kind" }),
  ).toBeVisible();
  const workPages = page.getByRole("navigation", { name: "Work pages" });
  await expect(
    workPages.getByRole("link", { name: "Changes by Cubby" }),
  ).toBeVisible();
  await expect(workPages.getByRole("link", { name: "Queue" })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("work-desktop.png"),
    fullPage: true,
  });

  // Overview counts open the same full population in Records, then the
  // shared pivot narrows it by Type without dropping the Reason predicate.
  // Every reason's band reads its records in place as the Summary loads.
  const reasonReads: Response[] = [];
  const collectReasonRead = (response: Response) => {
    if (
      dispatchesOperation(
        response.request(),
        "workQueue.queue",
        ({ input }) => drilledPage.safeParse(input).success,
      )
    )
      reasonReads.push(response);
  };
  page.on("response", collectReasonRead);
  await workPages.getByRole("link", { name: "Queue" }).click();
  const summary = page
    .locator('[data-detail-section][id^="work-reason-"]')
    .first();
  await expect(summary).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("work-summary.png"),
    fullPage: true,
  });
  const expectedCount = Number(
    (await summary.locator(".record-band-count").innerText()).replaceAll(
      ",",
      "",
    ),
  );
  // The band's own read covers its reason's full population.
  const bandId = await summary.getAttribute("id");
  const readsBand = ({ input }: DispatchedOperation) => {
    const parsed = drilledPage.safeParse(input);
    return (
      parsed.success &&
      `work-reason-${(parsed.data.reason[0] ?? "").replaceAll(/[^\w-]/gu, "-")}` ===
        bandId
    );
  };
  await expect
    .poll(() =>
      reasonReads.some((response) =>
        dispatchesOperation(response.request(), "workQueue.queue", readsBand),
      ),
    )
    .toBe(true);
  page.off("response", collectReasonRead);
  const bandRead = reasonReads.find((response) =>
    dispatchesOperation(response.request(), "workQueue.queue", readsBand),
  );
  if (!bandRead) throw new Error(`No records read for ${bandId}`);
  expect(
    (
      await operationResult(
        bandRead,
        "workQueue.queue",
        workQueueOutSchema,
        readsBand,
      )
    ).meta.totalCount,
  ).toBe(expectedCount);
  // Open in Records shows the same reason as a table.
  await summary.getByRole("button", { name: "Open in Records" }).click();
  await expect(page).toHaveURL(/layout=table/);
  await expect
    .poll(() => new URL(page.url()).searchParams.get("reason"))
    .toBeTruthy();
  const reason = new URL(page.url()).searchParams.get("reason");
  await page.getByRole("button", { name: "Summary", exact: true }).click();
  await expect(summary).toBeVisible();
  await page.getByRole("button", { name: "Pivot", exact: true }).click();
  const cell = page
    .locator("[data-pivot-cell]:not([aria-disabled=true])")
    .first();
  await expect(cell).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("work-pivot.png"),
    fullPage: true,
  });
  await cell.focus();
  await page.keyboard.press("ArrowRight");
  await cell.focus();
  const expectedCellCount = Number(
    (await cell.innerText()).replaceAll(",", ""),
  );
  const pivotDrilled = page.waitForResponse((response) =>
    dispatchesOperation(
      response.request(),
      "workQueue.queue",
      ({ input }) =>
        drilledPage
          .extend({ entity: z.array(z.string()).nonempty() })
          .safeParse(input).success,
    ),
  );
  await cell.click();
  expect(
    (
      await operationResult(
        await pivotDrilled,
        "workQueue.queue",
        workQueueOutSchema,
      )
    ).meta.totalCount,
  ).toBe(expectedCellCount);
  await expect(page).toHaveURL(/layout=table/);
  await expect
    .poll(() => new URL(page.url()).searchParams.get("entity"))
    .toBeTruthy();
  expect(new URL(page.url()).searchParams.get("reason")).toBe(reason);
  await page.reload();
  await expect(
    page
      .getByRole("group", { name: "Work queue layout" })
      .getByRole("button", { name: "Records", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await gotoAuthenticatedPage(page, "/work");

  // Automatic AI work has no Run to stop, so a member stops and resumes it here.
  await page.getByRole("button", { name: "Stop automatic AI work" }).click();
  const stopped = page.getByTestId("automatic-work-stopped");
  await expect(stopped).toContainText("waits until you resume");
  await page.screenshot({
    path: testInfo.outputPath("work-automatic-stopped.png"),
    fullPage: true,
  });
  await page.reload();
  await expect(stopped).toBeVisible();
  await stopped.getByRole("button", { name: "Resume" }).click();
  await expect(stopped).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Stop automatic AI work" }),
  ).toBeVisible();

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
  await page
    .getByRole("button", { name: "The maintenance pass, step by step" })
    .click();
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
  await page.screenshot({
    path: testInfo.outputPath("settings-maintenance-desktop.png"),
    fullPage: true,
  });

  await apply.click();
  await expect.poll(storedRecipe).toMatchObject({
    sections: [{ ingredients: [{ amounts: [{ value: 2, unit: "cup" }] }] }],
  });
  await expect(apply).toBeDisabled();

  await page.setViewportSize({ width: 390, height: 844 });
  await gotoAuthenticatedPage(page, "/work");
  await expect(page.getByTestId("work-health")).toContainText(
    /stuck|Catching up/i,
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("work-phone.png"),
    fullPage: true,
  });
  await gotoAuthenticatedPage(page, "/work/queue?layout=pivot");
  await expect(page.locator("[data-pivot-cell]").first()).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("work-pivot-phone.png"),
    fullPage: true,
  });
  await gotoAuthenticatedPage(page, "/settings#maintenance");
  await expect(
    page.getByRole("heading", { name: "Daily maintenance", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await gotoAuthenticatedPage(page, "/work/history");
  await expect(
    page.getByRole("heading", { name: "Run history", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test("a member can move the evening work window and see it after reload", async ({
  page,
}) => {
  await gotoAuthenticatedPage(page, "/work/background");
  await ensureMemberParty(page, "Synthetic scheduler");
  const edit = page.getByRole("button", { name: "Edit schedule" });
  await edit.click();
  const evening = page.getByLabel("Start time").last();
  const original = await evening.inputValue();
  const save = async (value: string) => {
    await evening.fill(value);
    const response = page.waitForResponse((result) =>
      dispatchesOperation(result.request(), "machinery.updateWorkSchedule"),
    );
    await page.getByRole("button", { name: "Save schedule" }).click();
    return operationResult(
      await response,
      "machinery.updateWorkSchedule",
      workScheduleSchema,
    );
  };
  try {
    const saved = await save("19:17");
    expect(saved.windows).toContainEqual(
      expect.objectContaining({ startHour: 19, startMinute: 17 }),
    );
    await page.reload();
    await edit.click();
    await expect(evening).toHaveValue("19:17");
  } finally {
    if (await edit.isVisible()) await edit.click();
    await save(original);
  }
});
