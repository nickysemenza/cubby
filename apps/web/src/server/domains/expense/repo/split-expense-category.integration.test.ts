import { splitExpenseInput } from "@cubby/schemas/purchase";
import { and, eq } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { expenseCostDollarsSql } from "~/server/db/computed/expense-aggregate-sql";
import { getDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { expense } from "~/server/db/schema";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { splitExpense } from "~/server/domains/purchase/repo/purchase";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";
import { rowKey } from "~/server/kernel/keys";
import { dependentScope } from "~/server/kernel/testing/dependent-scope.fixtures";

describe("atomic split classification intent", () => {
  const ctx = withTestDb();
  async function fixture() {
    const originalCategory = await insertWithShortcode(
      ctx.db,
      "spendingCategory",
      { name: "Original split classification" },
    );
    const reviewedCategory = await insertWithShortcode(
      ctx.db,
      "spendingCategory",
      { name: "Reviewed split classification" },
    );
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic split vendor",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
    });
    const original = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Unitemized fixture charge",
      cost: 6000n,
      date: "2026-09-01",
      purchaseId: purchase.id,
      spendingCategoryId: originalCategory.id,
      lineBasis: "allocation",
      lineKind: "principal",
      economicRole: "vendor",
      costType: "materials",
      trade: "other",
    });
    return { originalCategory, reviewedCategory, purchase, original };
  }
  it("atomically preserves omitted intent, resets null, and stores only explicitly reviewed categories", async () => {
    const { originalCategory, reviewedCategory, purchase, original } =
      await fixture();
    // The split removes the original itself before its cascade; a scope that
    // read the original is dirtied by that removal.
    const originalReader = await dependentScope(
      ctx.db,
      "transferPair",
      rowKey("Expense", original.id),
    );
    await splitExpense(
      ctx.db,
      splitExpenseInput.parse({
        expenseId: original.shortcode,
        parts: [
          {
            name: "Kept override",
            cost: 10,
            lineKind: "principal",
            costType: "materials",
            trade: "other",
          },
          {
            name: "Inherited classification",
            cost: 20,
            lineKind: "principal",
            costType: "materials",
            trade: "other",
            spendingCategoryId: null,
          },
          {
            name: "Reviewed override",
            cost: 30,
            lineKind: "principal",
            costType: "services",
            trade: "other",
            spendingCategoryId: reviewedCategory.shortcode,
          },
        ],
      }),
      ctx.actor,
    );
    const rows = await getDb(ctx.db)
      .select({
        name: expense.name,
        cost: expenseCostDollarsSql(),
        category: expense.spendingCategoryId,
        basis: expense.lineBasis,
      })
      .from(expense)
      .where(and(eq(expense.purchaseId, purchase.id), notDeleted(expense)))
      .orderBy(expense.cost);
    expect(rows).toEqual([
      {
        name: "Kept override",
        cost: 10,
        category: originalCategory.id,
        basis: "allocation",
      },
      {
        name: "Inherited classification",
        cost: 20,
        category: null,
        basis: "allocation",
      },
      {
        name: "Reviewed override",
        cost: 30,
        category: reviewedCategory.id,
        basis: "allocation",
      },
    ]);
    expect(rows.reduce((sum, row) => sum + (row.cost ?? 0), 0)).toBe(60);
    expect(
      (
        await getDb(ctx.db).query.expense.findFirst({
          where: {
            RAW: (table: PgTable) =>
              relationalSql(table, eq(expense.id, original.id)),
          },
        })
      )?.deletedAt,
    ).not.toBeNull();
    expect(await originalReader.dirty()).toBe(true);
  });
  it("refuses a Product on an unitemized allocation before retiring the source", async () => {
    const { original, purchase } = await fixture();
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic split product",
      brandId: await findOrCreateVendor(ctx.db, "Synthetic fixture"),
    });
    await expect(
      splitExpense(
        ctx.db,
        splitExpenseInput.parse({
          expenseId: original.shortcode,
          parts: [
            {
              name: "Unsupported allocation Product",
              cost: 30,
              lineKind: "principal",
              costType: "materials",
              trade: "other",
              productId: product.shortcode,
            },
            {
              name: "Other allocation",
              cost: 30,
              lineKind: "principal",
              costType: "services",
              trade: "other",
            },
          ],
        }),
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CLASSIFICATION_POLICY_REFUSED" });
    const live = await getDb(ctx.db)
      .select({ id: expense.id, cost: expenseCostDollarsSql() })
      .from(expense)
      .where(and(eq(expense.purchaseId, purchase.id), notDeleted(expense)));
    expect(live).toEqual([{ id: original.id, cost: 60 }]);
  });
});
