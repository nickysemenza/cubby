import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { moneyToMinor } from "@cubby/schemas/values/money";
import { sql } from "drizzle-orm";

import { getDb } from "~/server/db/helpers/core";

import { createEvidenceHarnessContext } from "./fixtures/core";
import { gotoDetailActions } from "./support/e2e-helpers";
import { expect, test } from "./support/e2e-test";
import { deferredImport } from "./support/deferred-import";

const financeFixtures = await deferredImport(
  () => import("./fixtures/finance"),
);

// Review preserves accepted residual allocations and writes only the chosen split.
// The SQL candidate owner covers ranking, exclusions and the broad population cap.
test("preserves residual allocations and saves a reviewed split without booking Expenses", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const merchant = `Synthetic Outfitters ${Date.now()}`;
  const { seedSplitSettlementPrerequisite } = await financeFixtures();
  const seed = await seedSplitSettlementPrerequisite(page, merchant);
  const { db } = await createEvidenceHarnessContext(page);
  const partial = await insertFieldsFixture(db, "financialTransaction", {
    accountId: seed.transaction.accountId,
    kind: "purchase",
    status: "posted",
    amount: moneyToMinor(57.5),
    merchant: "Synthetic processor alias",
    postedDate: "2026-10-20",
  });
  await getDb(db).execute(
    sql`
    INSERT INTO "FinancialTransactionAllocation" ("transactionId", "purchaseId", "amountMinor")
    VALUES (${partial.id}, ${seed.second.id}, 1500)
  `,
    "objects",
  );
  const acceptedAllocations = () =>
    getDb(db).execute(
      sql`
    SELECT "transactionId", "purchaseId", ("amountMinor"::numeric/100)::float8 AS amount FROM "FinancialTransactionAllocation"
    WHERE "transactionId" IN (${partial.id}) AND "deletedAt" IS NULL
    ORDER BY "transactionId", "purchaseId"
  `,
      "objects",
    );
  const acceptedBefore = await acceptedAllocations();
  await gotoDetailActions(
    page,
    `/purchases/${seed.first.shortcode}`,
    page.getByRole("button", { name: "Match statement activity" }),
  );
  const actions = page.getByRole("group", {
    name: "Entity actions",
    exact: true,
  });
  await expect(
    actions.getByRole("button", {
      name: "Match statement activity",
      exact: true,
    }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Match statement activity" }).click();
  const dialog = page.getByRole("dialog", { name: "Match statement activity" });
  await expect(dialog.getByText(/\$91(?!\.)/).first()).toBeVisible();
  // Reviewing residual money keeps the already accepted allocation intact.
  await dialog
    .getByRole("button", { name: /Synthetic processor alias/ })
    .click();
  await expect(
    dialog.getByRole("combobox", { name: "Purchase 1", exact: true }),
  ).toHaveValue(new RegExp(`${seed.second.shortcode}|SYN-SPLIT-2|${merchant}`));
  await expect(
    dialog.getByRole("textbox", { name: "Amount 1", exact: true }),
  ).toHaveValue("15.00");
  await expect(
    dialog.getByRole("combobox", { name: "Purchase 2", exact: true }),
  ).toHaveValue(new RegExp(`${seed.first.shortcode}|SYN-SPLIT-1|${merchant}`));
  await expect(
    dialog.getByRole("textbox", { name: "Amount 2", exact: true }),
  ).toHaveValue("42.50");
  expect(await acceptedAllocations()).toEqual(acceptedBefore);
  const allocationsBeforeApproval = await getDb(db).execute(
    sql`
    SELECT count(*)::int AS count FROM "FinancialTransactionAllocation"
    WHERE "transactionId" IN (${seed.transaction.id})
      AND "deletedAt" IS NULL
  `,
    "objects",
  );
  expect(allocationsBeforeApproval).toEqual([{ count: 0 }]);
  const ledgerBeforeApproval = await getDb(db).execute(
    sql`
    SELECT count(*)::int AS count FROM "Expense"
    WHERE "purchaseId" IN (${seed.first.id}, ${seed.second.id})
      AND "deletedAt" IS NULL
  `,
    "objects",
  );
  expect(ledgerBeforeApproval).toEqual([{ count: 0 }]);
  await dialog
    .getByRole("button")
    .filter({ hasText: /\$91(?!\.)/ })
    .click();
  await expect(
    dialog.getByRole("combobox", { name: "Purchase 1", exact: true }),
  ).toHaveValue(new RegExp(`${seed.first.shortcode}|SYN-SPLIT-1|${merchant}`));
  const purchase2 = dialog.getByRole("combobox", {
    name: "Purchase 2",
    exact: true,
  });
  await purchase2.click();
  await purchase2.fill(seed.second.shortcode);
  await page
    .getByRole("option", {
      name: /\$48\.50/,
    })
    .first()
    .click();
  await dialog.getByRole("button", { name: "Save allocation" }).click();
  await expect(dialog).toHaveCount(0);
  const reviewedAllocations = await getDb(db).execute(
    sql`
    SELECT "purchaseId", ("amountMinor"::numeric/100)::float8 AS amount FROM "FinancialTransactionAllocation"
    WHERE "transactionId" = ${seed.transaction.id} AND "deletedAt" IS NULL
    ORDER BY amount
  `,
    "objects",
  );
  expect(reviewedAllocations).toEqual([
    { purchaseId: seed.first.id, amount: 42.5 },
    { purchaseId: seed.second.id, amount: 48.5 },
  ]);
  const ledgerAfterApproval = await getDb(db).execute(
    sql`
    SELECT count(*)::int AS count FROM "Expense"
    WHERE "purchaseId" IN (${seed.first.id}, ${seed.second.id})
      AND "deletedAt" IS NULL
  `,
    "objects",
  );
  expect(ledgerAfterApproval).toEqual(ledgerBeforeApproval);
  expect(await acceptedAllocations()).toEqual(acceptedBefore);
});
