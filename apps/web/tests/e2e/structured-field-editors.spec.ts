import { and, asc, eq } from "drizzle-orm";
import { entityExternalId } from "~/server/db/schema";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  gotoAuthenticatedPage,
  openWholeRecordEditor,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { createEntityFixture, getFixtureDb } from "./fixtures/core";

// The generic structured-value editor crosses the generated schema, the form, and the server's
// own validation: each flow below fails if any of the three drifts.
test("Product identifier edits preserve additions and apply explicit identity actions", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  const source = `editor-${Date.now()}`;
  const product = await createEntityFixture(page, "product", {
    name: "Synthetic identifier editor sample",
    externalIds: [
      { source, kind: "catalog_number", externalId: "A", isPrimary: true },
    ],
  });
  const stored = () =>
    getDb(getFixtureDb())
      .select({
        code: entityExternalId.externalId,
        primary: entityExternalId.isPrimary,
      })
      .from(entityExternalId)
      .where(
        and(eq(entityExternalId.source, source), notDeleted(entityExternalId)),
      )
      .orderBy(asc(entityExternalId.externalId));
  await gotoAuthenticatedPage(page, `/products/${product.id}`);
  const edit = { click: () => openWholeRecordEditor(page) };
  const dialog = page.getByRole("dialog", { name: "Edit Product" });
  const identifiers = dialog.getByRole("group", {
    name: "External IDs",
    exact: true,
  });
  const named = (code: string) => `${source} · Catalog number ${code}`;
  const save = async () => {
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog).toBeHidden();
  };

  await edit.click();
  await expect(dialog).toBeVisible();
  expect(pageErrors).toEqual([]);
  await dialog
    .getByRole("button", { name: "Add store or maker ID", exact: true })
    .click();
  await dialog
    .getByRole("textbox", { name: "Source", exact: true })
    .fill(source);
  await identifiers
    .getByRole("combobox", { name: "Kind", exact: true })
    .click();
  await page
    .getByRole("option", { name: "Catalog number", exact: true })
    .click();
  // One-character catalog codes keep this editor journey independent of AI hints.
  await dialog
    .getByRole("textbox", { name: "Identifier", exact: true })
    .fill("B");
  await dialog.getByRole("button", { name: "Add ID", exact: true }).click();
  // One draft can add a secondary, select it as primary and replace the saved
  // identifier. SQL owns the intermediate add-preserves-primary state.
  await dialog
    .getByRole("button", { name: `Make ${named("B")} primary`, exact: true })
    .click();
  await dialog
    .getByRole("button", { name: `Replace ${named("A")}`, exact: true })
    .click();
  await dialog
    .getByRole("group", { name: `Replacement for ${named("A")}`, exact: true })
    .getByRole("textbox", { name: "Identifier", exact: true })
    .fill("C");
  await save();
  expect(await stored()).toEqual([
    { code: "B", primary: true },
    { code: "C", primary: false },
  ]);

  await edit.click();
  await identifiers
    .getByRole("button", { name: `Remove ${named("C")}`, exact: true })
    .click();
  await save();
  expect(await stored()).toEqual([{ code: "B", primary: true }]);
});

test("Project site pills preserve linked locations and deliberate None across edits", async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 844 });
  const location = await createEntityFixture(page, "location", {
    name: "East greenhouse",
    type: "room",
  });
  const parent = await createEntityFixture(page, "project", {
    name: "Garden",
    locations: [location.id],
    locationsMode: "explicit",
  });
  const child = await createEntityFixture(page, "project", {
    name: "Irrigation",
    parentProjectId: parent.id,
    locations: [],
    locationsMode: "inherit",
  });
  await gotoAuthenticatedPage(page, `/projects/${child.id}`);
  const dialog = page.getByRole("dialog", { name: "Edit Project" });
  const sites = dialog.getByRole("group", { name: "Sites", exact: true });
  const button = (name: string) =>
    sites.getByRole("button", { name, exact: true });
  const open = async () => {
    await openWholeRecordEditor(page);
    await expect(dialog).toBeVisible();
    const defaults = dialog.getByText("Defaults", { exact: true }).first();
    await expect(defaults).toBeVisible();
    if (!(await sites.isVisible())) await defaults.click();
    await expect(sites).toBeVisible();
  };
  const save = async () => {
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog).toBeHidden();
    await page.reload();
    await open();
  };
  await open();
  await button("Change here").click();
  await expect(button("Remove East greenhouse")).toBeVisible();
  await expect(sites).not.toContainText(location.id);
  await sites.getByPlaceholder("Add a site name").fill("Upper bench");
  await save();
  await expect(button("Remove Upper bench")).toBeVisible();
  await expect(
    sites.getByRole("link", { name: "East greenhouse" }).first(),
  ).toHaveAttribute("href", `/locations/${location.id}`);
  await button("Set to none").click();
  await save();
  const input = sites.getByPlaceholder("Add a site name");
  await input.fill("Temporary");
  await input.press("Enter");
  await button("Remove Temporary").click();
  await expect(sites).toContainText("None, even if the parent has sites");
  await button("Use parent sites").click();
  await save();
  await expect(button("Change here")).toBeVisible();
});
