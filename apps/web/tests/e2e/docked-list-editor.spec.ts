import { createFixtureGraph } from "./fixtures/core";
import { dispatchesOperation } from "./support/dispatch-wire";
import { gotoAuthenticatedPage, uniqueName } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { entityApi } from "./support/entity-api";

// Vendors use the generic list and generated editor with no overrides.
test("a list record edits in a dock beside the live list and guards its draft", async ({
  page,
}, testInfo) => {
  const query = uniqueName(testInfo, "Docked editor");
  const firstName = `${query} alpha`;
  const secondName = `${query} beta`;
  const savedName = `${secondName} renamed`;
  const { first, second } = await createFixtureGraph(page, async (create) => ({
    first: await create("vendor", { name: firstName }),
    second: await create("vendor", { name: secondName }),
  }));
  const expectStoredName = async (id: string, name: string) => {
    const response = await entityApi(page.request).get("vendor", id, {});
    expect(response.ok(), await response.text()).toBe(true);
    expect(await response.json()).toMatchObject({ id, name });
  };

  await gotoAuthenticatedPage(
    page,
    `/vendors?searchQuery=${encodeURIComponent(query)}`,
  );
  const table = page.getByRole("table", { name: "Vendors table" });
  const rowLink = (name: string) =>
    table.getByRole("link", { name, exact: true });
  const row = (name: string) =>
    table.getByRole("row").filter({ hasText: name });
  const inspector = page.getByRole("complementary", {
    name: "Vendor inspector",
  });
  const recordHeading = (name: string) =>
    inspector.getByRole("heading", { level: 2, name, exact: true });
  const editor = inspector.getByRole("region", { name: "Edit Vendor" });
  const nameField = editor.getByRole("textbox", { name: "Name", exact: true });
  const closeInspector = inspector.getByRole("button", {
    name: "Close inspector",
    exact: true,
  });
  const backdrop = page.locator(
    '[data-slot="sheet-overlay"], [data-slot="dialog-overlay"]',
  );
  const discardPrompt = page.getByRole("alertdialog", {
    name: "Discard unsaved edits?",
  });

  // Peek, then the modal sheet, then Edit moves the record into the dock.
  await rowLink(firstName).click();
  await page
    .getByRole("dialog", { name: "Vendor peek" })
    .getByRole("button", { name: /^Expand sheet/ })
    .click();
  const sheet = page.getByRole("dialog", { name: `Vendor ${first.id}` });
  await sheet.getByRole("button", { name: "Edit record", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(backdrop).toHaveCount(0);
  await expect(editor).toBeVisible();
  await expect(nameField).toHaveValue(firstName);
  await expect(row(firstName)).toHaveAttribute("aria-current", "true");

  const draft = `${firstName} draft`;
  await nameField.fill(draft);

  // The list still takes input while the draft is open.
  const secondCheckbox = row(secondName).getByRole("checkbox", {
    name: "Select row",
  });
  await secondCheckbox.click();
  await expect(secondCheckbox).toBeChecked();
  await secondCheckbox.click();
  await expect(secondCheckbox).not.toBeChecked();
  await expect(nameField).toHaveValue(draft);

  const attempts = [
    () => rowLink(secondName).click(),
    () => nameField.press("Escape"),
    () => closeInspector.click(),
  ];
  for (const attempt of attempts) {
    await attempt();
    await expect(discardPrompt).toBeVisible();
    await discardPrompt.getByRole("button", { name: "Keep editing" }).click();
    await expect(discardPrompt).toHaveCount(0);
    await expect(nameField).toHaveValue(draft);
    await expect(row(firstName)).toHaveAttribute("aria-current", "true");
  }

  // Discarding finishes the held switch and writes nothing.
  await rowLink(secondName).click();
  await discardPrompt.getByRole("button", { name: "Discard edits" }).click();
  await expect(discardPrompt).toHaveCount(0);
  await expect(editor).toHaveCount(0);
  await expect(recordHeading(secondName)).toBeVisible();
  await expect(row(secondName)).toHaveAttribute("aria-current", "true");
  await expectStoredName(first.id, firstName);

  // The next record starts from its own values, not the discarded draft.
  await inspector
    .getByRole("button", { name: "Edit record", exact: true })
    .click();
  await expect(nameField).toHaveValue(secondName);
  await nameField.fill(savedName);
  const [saved] = await Promise.all([
    page.waitForResponse((response) =>
      dispatchesOperation(response.request(), "entity.mutate"),
    ),
    editor.getByRole("button", { name: "Save changes", exact: true }).click(),
  ]);
  expect(saved.ok()).toBe(true);
  await expect(editor).toHaveCount(0);
  await expect(recordHeading(savedName)).toBeVisible();
  await expect(rowLink(savedName)).toBeVisible();
  await expect(rowLink(firstName)).toBeVisible();
  await expectStoredName(second.id, savedName);

  // With nothing unsaved, closing asks nothing.
  await closeInspector.click();
  await expect(inspector).toHaveCount(0);
  await expect(discardPrompt).toHaveCount(0);
});
