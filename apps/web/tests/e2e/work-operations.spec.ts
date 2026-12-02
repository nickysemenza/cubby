import { buildEntity } from "#web/tooling/factories/build.ts";
import { ingredientShortcode } from "@cubby/schemas/identifiers";
import { workCauseQueueOutput } from "@cubby/schemas/work-queue";
import { z } from "zod";

import { entityApi } from "./support/entity-api";
import { createEntityFixture, ensureMemberParty } from "./fixtures/core";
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
  const task = await api.create(
    "task",
    buildEntity("task", {
      name: `Synthetic overdue task ${suffix}`,
      trade: "other",
      due: { start: "2000-01-01", end: null },
    }),
  );
  expect(task.status(), await task.text()).toBe(200);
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

  await workPages.getByRole("link", { name: "Queue" }).click();
  await expect(
    page.getByRole("button", { name: "Load more causes" }),
  ).toBeVisible();

  await gotoAuthenticatedPage(page, "/work/queue?reason=overdueTasks");
  const summary = page
    .locator('[data-detail-section][id^="work-cause-"]')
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
        causePage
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
  await gotoAuthenticatedPage(
    page,
    "/work/queue?layout=pivot&reason=overdueTasks",
  );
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

test("reviews and removes standing rules without changing accepted records", async ({
  page,
}, testInfo) => {
  const api = entityApi(page.request);
  const member = await ensureMemberParty(page, "Synthetic rules");
  const other = await createEntityFixture(page, "ledgerParty", {
    kind: "member",
    name: "Synthetic other mailbox",
  });
  const account = await createEntityFixture(page, "financialAccount", {
    name: "Synthetic operating account",
  });
  const vendor = await createEntityFixture(page, "vendor", {
    name: "Synthetic corner shop",
  });
  const privateVendor = await createEntityFixture(page, "vendor", {
    name: "Synthetic private shop",
  });
  const purchase = await createEntityFixture(page, "purchase", {
    vendorId: vendor.id,
  });
  const mailAccount = await createEntityFixture(page, "vendorAccount", {
    vendorId: vendor.id,
    ledgerPartyId: member.shortcode,
  });
  const otherMailAccount = await createEntityFixture(page, "vendorAccount", {
    vendorId: privateVendor.id,
    ledgerPartyId: other.id,
  });
  const descriptor = "SYNTHETIC OPERATING";
  const alias = "SYNTHETIC CORNER";
  for (const response of [
    await api.update("financialAccount", account.id, {
      sourceAliases: [
        { source: "csv", alias: descriptor, externalAccountId: null },
      ],
    }),
    await api.update("vendor", vendor.id, { aliases: [alias] }),
    await api.update("vendorAccount", mailAccount.id, {
      standingMailPurchaser: true,
    }),
    await api.update("vendorAccount", otherMailAccount.id, {
      standingMailPurchaser: true,
    }),
  ])
    expect(response.status(), await response.text()).toBe(200);
  const before = (await api.get("purchase", purchase.id)).parsedBody;
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 950 });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await gotoAuthenticatedPage(page, "/work/standing-rules");
      for (const title of [
        "Account source aliases",
        "Vendor aliases",
        "Standing mail purchasers",
      ])
        await expect(page.getByRole("heading", { name: title })).toBeVisible();
      await expect(
        page.getByText(`csv · ${descriptor}`, { exact: false }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: `Remove rule for ${alias}` }),
      ).toBeVisible();
      await expect(
        page.getByText("Synthetic private shop", { exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByText("Set by", { exact: false }).first(),
      ).toBeVisible();
      await page.screenshot({
        path: testInfo.outputPath(`standing-rules-${width}-${colorScheme}.png`),
        fullPage: true,
      });
    }
  }
  for (const name of [descriptor, alias, member.name]) {
    const button = page.getByRole("button", {
      name: `Remove rule for ${name}`,
    });
    await button.click();
    await expect(button).toHaveCount(0);
  }
  expect((await api.get("purchase", purchase.id)).parsedBody).toEqual(before);
});
