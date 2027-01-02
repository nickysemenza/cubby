import { fieldValueOf } from "@cubby/schemas/field-envelope";
import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
const expenseOut = entityFieldEnvelopeSchemas.expense.detail;
import { z } from "zod";
import { buildEntity } from "tooling/factories/build";

import { entityApi } from "./support/entity-api";
import {
  gotoAuthenticatedPage,
  readExpense,
  selectComboboxItem,
  uniqueName,
  waitForFormHydration,
} from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";

// Pending inference must not block the Product assignment that establishes principal.
test("capture keeps pending role controls available and saves an explicitly selected Product", async ({
  page,
}) => {
  const name = uniqueName(test.info(), "Captured principal item");
  const productName = uniqueName(test.info(), "Synthetic capture product");
  const created = await entityApi(page.request).create(
    "product",
    buildEntity("product", { name: productName }),
  );
  expect(created.ok(), await created.text()).toBe(true);
  const product = z
    .object({ item: z.object({ id: z.string() }) })
    .parse(await created.json()).item;
  await gotoAuthenticatedPage(
    page,
    `/finance/expenses?create=true&searchQuery=${encodeURIComponent(name)}`,
  );
  await waitForFormHydration(page);
  const dialog = page.getByRole("dialog");
  const role = dialog.getByRole("combobox", {
    name: /Line kind|Receipt role/i,
  });
  const productPicker = dialog.getByRole("combobox", {
    name: "Product",
    exact: true,
  });
  await expect(productPicker).toBeVisible();
  await expect(
    dialog.getByRole("combobox", { name: "Project", exact: true }),
  ).toBeVisible();
  await role.click();
  await page.getByRole("option", { name: /^Tax(?:$| )/ }).click();
  await expect(productPicker).toHaveCount(0);
  await role.click();
  await page
    .getByRole("option", { name: "Decide from receipt evidence", exact: true })
    .click();
  await selectComboboxItem(page, productPicker, productName);
  await dialog.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  await dialog.getByLabel("Cost", { exact: true }).fill("2.13");
  await dialog.getByLabel("Date", { exact: true }).fill("2026-01-02");
  await dialog.getByRole("combobox", { name: "Trade", exact: true }).click();
  await page.getByRole("option", { name: /^Other(?:$| )/ }).click();
  await dialog.getByRole("button", { name: /^Create$/ }).click();
  await expect(dialog).not.toBeVisible();
  // Search reads a projection that a background drain publishes after the save.
  const readSaved = async () => {
    const listed = await entityApi(page.request).list("expense", {
      filters: { searchQuery: name },
    });
    expect(listed.ok(), await listed.text()).toBe(true);
    const rows = z
      .object({
        items: z.array(
          expenseOut
            .pick({ id: true, name: true, cost: true, future: true })
            .extend({
              fields: expenseOut.shape.fields.pick({
                lineKind: true,
                productId: true,
              }),
            }),
        ),
      })
      .parse(await listed.json()).items;
    return rows.find((row) => row.name === name);
  };
  await expect.poll(readSaved, { timeout: 15_000 }).toBeDefined();
  const saved = await readSaved();
  if (!saved) throw new Error("Created principal Expense missing");
  expect(fieldValueOf(saved.fields.lineKind)).toBe("principal");
  expect(fieldValueOf(saved.fields.productId)).toBe(product.id);
  expect(saved.cost).toBe(2.13);

  const planned = await entityApi(page.request).update("expense", saved.id, {
    future: true,
  });
  expect(planned.ok(), await planned.text()).toBe(true);
  // The search projection can lag the update; the row offers "Mark purchased"
  // only once it reads as planned.
  await expect
    .poll(async () => (await readSaved())?.future, { timeout: 15_000 })
    .toBe(true);
  await gotoAuthenticatedPage(
    page,
    `/finance/expenses?q=${encodeURIComponent(name)}`,
  );
  const row = page.getByRole("row").filter({ hasText: name });
  await row.getByRole("button", { name: "Row actions" }).click();
  await page
    .getByRole("menuitem", { name: "Mark purchased", exact: true })
    .click();
  await expect(dialog.getByLabel("Cost", { exact: true })).toHaveValue("2.13");
  await dialog.getByLabel("Cost", { exact: true }).fill("3.27");
  await dialog
    .getByRole("button", { name: "Mark purchased", exact: true })
    .click();
  await expect(dialog).not.toBeVisible();
  const purchased = await readExpense(
    page,
    saved.id,
    expenseOut.pick({ cost: true, future: true }).extend({
      fields: expenseOut.shape.fields.pick({ productId: true }),
    }),
  );
  expect(purchased.cost).toBe(3.27);
  expect(purchased.future).toBe(false);
  expect(fieldValueOf(purchased.fields.productId)).toBe(product.id);
});
