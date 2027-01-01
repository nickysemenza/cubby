import { cookbookShortcode } from "@cubby/schemas/identifiers";
import { request, type Page } from "@playwright/test";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { browserOperationPath } from "~/lib/browser-operation-path";
import { getDb } from "~/server/db/helpers/core";
import { auditLog, cookbook } from "~/server/db/schema";

import { syntheticBundle } from "../../tooling/test/cookbook-bundle-fixture";
import { fixtureUserId, getFixtureDb } from "./fixtures/core";
import {
  dispatchesOperation,
  dispatchOperations,
} from "./support/dispatch-wire";
import {
  gotoAuthenticatedPage,
  openWholeRecordEditor,
  uniqueName,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { entityApi } from "./support/entity-api";
import { operationCall } from "./support/operation";

const author = "Synthetic Author";
const subject = "Synthetic Subject";

async function importBook(page: Page, name: string) {
  const { cookbook } = syntheticBundle(name);
  const imported = await operationCall(page.request, "recipe.upsertCookbook", {
    name,
    sourceLabel: cookbook.source.label,
    rawJson: cookbook,
    author: [author],
    subjects: [subject],
  });
  expect(imported.ok(), await imported.text()).toBe(true);
  return z.object({ id: cookbookShortcode }).parse(imported.body).id;
}

test("edits an imported cookbook with audited readback and no generic create", async ({
  page,
  baseURL,
}, testInfo) => {
  const tableName = uniqueName(testInfo, "Synthetic cookbook");
  const duplicate = `${tableName} duplicate`;
  const renamed = `${tableName} revised`;
  const id = await importBook(page, tableName);
  await importBook(page, duplicate);
  const api = entityApi(page.request);
  const stored = async () => {
    const result = await api.get("cookbook", id);
    expect(result.ok(), await result.text()).toBe(true);
    return result.parsedBody;
  };
  const refuse = async (
    call: Promise<{ status(): number; text(): Promise<string> }>,
    status: number,
  ) => {
    const response = await call;
    expect(response.status(), await response.text()).toBe(status);
  };
  await refuse(api.create("cookbook", { name: renamed }), 400);
  const anonymous = await request.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  try {
    await refuse(
      entityApi(anonymous).update("cookbook", id, { name: renamed }),
      401,
    );
  } finally {
    await anonymous.dispose();
  }
  // Array columns are cleared with [], and null remains invalid.
  await refuse(
    api.update("cookbook", id, { author: null, subjects: null }),
    400,
  );
  await refuse(api.update("cookbook", id, { name: "   " }), 400);
  expect(await stored()).toMatchObject({
    name: tableName,
    author: [author],
    subjects: [subject],
  });

  await gotoAuthenticatedPage(page, `/cookbooks/${id}`);
  const dialog = page.getByRole("dialog", {
    name: "Edit Cookbook",
    exact: true,
  });
  const title = dialog.getByRole("textbox", { name: "Name", exact: true });
  const authors = dialog.getByRole("textbox", { name: "Author", exact: true });
  const subjects = dialog.getByRole("textbox", {
    name: "Subjects",
    exact: true,
  });
  const save = dialog.getByRole("button", {
    name: "Save changes",
    exact: true,
  });
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await openWholeRecordEditor(page);
  await expect(title).toHaveValue(tableName);
  await expect(authors).toBeVisible();
  await expect(subjects).toBeVisible();
  await expect(dialog.getByRole("textbox")).toHaveCount(3);
  await title.fill("   ");
  await save.click();
  await expect(title).toHaveAttribute("aria-invalid", "true");
  await cancel.click();
  const discard = page.getByRole("alertdialog", {
    name: "Discard unsaved edits?",
  });
  await discard.getByRole("button", { name: "Keep editing" }).click();
  await expect(title).toHaveValue("   ");
  await cancel.click();
  await discard.getByRole("button", { name: "Discard edits" }).click();
  await expect(dialog).toBeHidden();
  expect(await stored()).toMatchObject({ name: tableName });

  await openWholeRecordEditor(page);
  await title.fill(duplicate);
  await authors.fill(" Synthetic Coauthor ");
  await authors.press("Enter");
  await dialog
    .getByRole("button", { name: `Remove ${author}`, exact: true })
    .click();
  await subjects.fill(" Synthetic Follow-up,");
  await dialog
    .getByRole("button", { name: `Remove ${subject}`, exact: true })
    .click();
  let release: () => void = () => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    `**${browserOperationPath("entity.mutate")}`,
    async (route) => {
      await hold;
      await route.continue();
    },
    { times: 1 },
  );
  const failed = page.waitForResponse((response) =>
    dispatchesOperation(response.request(), "entity.mutate"),
  );
  await save.click();
  try {
    await expect(
      dialog.getByRole("button", { name: /saving/i }),
    ).toBeDisabled();
  } finally {
    release();
  }
  expect((await failed).ok()).toBe(false);
  await expect(page.getByText(/is already used by/).first()).toBeVisible();
  await expect(title).toHaveValue(duplicate);
  await expect(
    dialog.getByRole("button", {
      name: "Remove Synthetic Coauthor",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    dialog.getByRole("button", {
      name: "Remove Synthetic Follow-up",
      exact: true,
    }),
  ).toBeVisible();
  expect(await stored()).toMatchObject({
    name: tableName,
    author: [author],
    subjects: [subject],
  });

  await title.fill(`  ${renamed}  `);
  const [saved] = await Promise.all([
    page.waitForResponse((response) =>
      dispatchesOperation(response.request(), "entity.mutate"),
    ),
    save.click(),
  ]);
  expect(saved.ok(), await saved.text()).toBe(true);
  await expect(dialog).toBeHidden();
  await expect(
    page.getByRole("heading", { name: renamed, exact: true, level: 1 }),
  ).toBeVisible();
  expect(await stored()).toMatchObject({
    name: renamed,
    author: ["Synthetic Coauthor"],
    subjects: ["Synthetic Follow-up"],
  });

  // The title write commits before the derived search document catches up.
  await expect
    .poll(
      async () => {
        const result = await operationCall(page.request, "search.find", {
          query: id,
          entityKinds: ["cookbook"],
        });
        expect(result.ok(), await result.text()).toBe(true);
        return z
          .array(z.object({ id: cookbookShortcode, title: z.string() }))
          .parse(result.body)
          .find((hit) => hit.id === id)?.title;
      },
      { message: "Search indexes the renamed cookbook" },
    )
    .toBe(renamed);

  await gotoAuthenticatedPage(
    page,
    `/cookbooks?searchQuery=${encodeURIComponent(renamed)}`,
  );
  const table = page.getByRole("table", { name: "Cookbooks table" });
  const cookbookRow = table.getByRole("row").filter({
    has: page.getByRole("link", { name: renamed, exact: true }),
  });
  const checkCascadeConfirmation = async () => {
    const deleteAction = page.getByRole("menuitem", {
      name: "Delete",
      exact: true,
    });
    await expect(deleteAction).toBeEnabled();
    await deleteAction.click();
    const confirmation = page.getByRole("dialog", {
      name: "Delete 1 Cookbook?",
    });
    await expect(confirmation).toContainText(renamed);
    await expect(confirmation).toContainText(/also deletes every recipe/);
    await confirmation
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(confirmation).toBeHidden();
  };
  await cookbookRow.getByRole("button", { name: "Row actions" }).click();
  await checkCascadeConfirmation();

  await cookbookRow.getByRole("link", { name: renamed, exact: true }).click();
  await page
    .getByRole("dialog", { name: "Cookbook peek" })
    .getByRole("button", { name: /^Expand sheet/ })
    .click();
  const sheet = page.getByRole("dialog", { name: `Cookbook ${id}` });
  await sheet
    .getByRole("button", { name: "More actions", exact: true })
    .click();
  await checkCascadeConfirmation();
  await sheet.getByRole("button", { name: "Edit record", exact: true }).click();
  const inspector = page.getByRole("complementary", {
    name: "Cookbook inspector",
  });
  const editor = inspector.getByRole("region", { name: "Edit Cookbook" });
  const inspectorSave = editor.getByRole("button", {
    name: "Save changes",
    exact: true,
  });
  const removeAuthor = editor.getByRole("button", {
    name: "Remove Synthetic Coauthor",
    exact: true,
  });
  const removeSubject = editor.getByRole("button", {
    name: "Remove Synthetic Follow-up",
    exact: true,
  });
  await removeAuthor.click();
  await removeSubject.click();

  // Fail both the initial request and the bounded automatic retry before PostgreSQL sees them.
  let drops = 0;
  await page.route(
    `**${browserOperationPath("entity.mutate")}`,
    async (route) => {
      drops += 1;
      await route.abort("failed");
    },
    { times: 2 },
  );
  await inspectorSave.click();
  await expect.poll(() => drops).toBe(2);
  await expect(inspectorSave).toBeEnabled();
  expect(await stored()).toMatchObject({
    name: renamed,
    author: ["Synthetic Coauthor"],
    subjects: ["Synthetic Follow-up"],
  });
  await expect(removeAuthor).toHaveCount(0);
  await expect(removeSubject).toHaveCount(0);

  const [cleared] = await Promise.all([
    page.waitForResponse((response) =>
      dispatchesOperation(response.request(), "entity.mutate"),
    ),
    inspectorSave.click(),
  ]);
  expect(cleared.ok(), await cleared.text()).toBe(true);
  const write = dispatchOperations(cleared.request())[0]?.input;
  expect(write).toMatchObject({
    entity: "cookbook",
    action: "update",
    data: { author: [], subjects: [] },
  });
  expect(write).not.toHaveProperty("data.name");
  await expect(editor).toBeHidden();
  expect(await stored()).toMatchObject({
    name: renamed,
    author: [],
    subjects: [],
  });
  const db = getDb(getFixtureDb());
  const audits = await db
    .select({ userId: auditLog.userId, changes: auditLog.changes })
    .from(auditLog)
    .innerJoin(cookbook, eq(cookbook.id, auditLog.entityId))
    .where(and(eq(cookbook.shortcode, id), eq(auditLog.action, "update")));
  const actor = await fixtureUserId(page);
  expect(audits).toEqual(
    expect.arrayContaining([
      {
        userId: actor,
        changes: expect.objectContaining({
          name: { from: tableName, to: renamed },
        }),
      },
      {
        userId: actor,
        changes: {
          author: { from: ["Synthetic Coauthor"], to: [] },
          subjects: { from: ["Synthetic Follow-up"], to: [] },
        },
      },
    ]),
  );
});
