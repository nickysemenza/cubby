import { tradeSchema } from "@cubby/schemas/project";
import {
  spendingCategoryMappingMode,
  vendorSpendingProfile,
} from "@cubby/schemas/spending-classification";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { effectiveExpenseSpendingCategorySql } from "~/server/domains/expense/repo/expense-category-resolution";
import { updatePurchaseEventRecords } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";

import { expenseSpendingCategoryResolutionSql } from "./expense-category-resolution";
import { effectiveExpenseTradeSql } from "./expense-inheritance";
import { expenseSpendingAllocationSql } from "./expense-spending-allocation";

const blockedMode = sqlEnumConstant(
  spendingCategoryMappingMode,
  spendingCategoryMappingMode.enum.blocked,
);
const mappedMode = sqlEnumConstant(
  spendingCategoryMappingMode,
  spendingCategoryMappingMode.enum.mapped,
);
const mixedRetail = sqlEnumConstant(
  vendorSpendingProfile,
  vendorSpendingProfile.enum.mixed_retail,
);

const categoryPlanNode = z.object({
  "Relation Name": z.string().optional(),
  Alias: z.string().optional(),
  "Actual Loops": z.number().optional(),
  get Plans() {
    return z.array(categoryPlanNode).optional();
  },
});

// Real SQL regressions: mixed retailer purchases must not flatten Product
// classifications, blocked ancestors must remain unknown, and restaurant
// context must classify Food without classifying unrelated merchandise. Bulk
// allocations must not repeat taxonomy or category-catalog lookups for every
// principal Expense.
describe("Expense category resolution", () => {
  const ctx = withTestDb();
  async function fixture() {
    const clothing = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Fixture clothing",
    });
    const electronics = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Fixture electronics",
    });
    const gifts = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Fixture gifts",
    });
    const root = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Fixture apparel",
    });
    const child = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Fixture shoes",
      parentId: root.id,
    });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Fixture shoes",
      brandId: await findOrCreateVendor(ctx.db, "Fixture"),
      categoryId: child.id,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Fixture mixed shop",
    });
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-01",
      vendorId: vendor.id,
      spendingCategoryId: electronics.id,
    });
    const expense = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Fixture shoes",
      date: "2026-09-01",
      cost: 6000n,
      costType: "materials",
      lineKind: "principal",
      productId: product.id,
      purchaseId: purchase.id,
    });
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryMode"=${mappedMode},"spendingCategoryId"=${clothing.id} WHERE id=${root.id}`,
    );
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Vendor" SET "spendingProfile"=${mixedRetail} WHERE id=${vendor.id}`,
    );
    return {
      clothing,
      electronics,
      gifts,
      root,
      child,
      product,
      vendor,
      purchase,
      expense,
    };
  }
  async function effective(id: string) {
    const rows = await unwrapDb(ctx.db).execute(
      sql`SELECT ${effectiveExpenseSpendingCategorySql("e")} AS category,
        ${expenseSpendingCategoryResolutionSql("e")}->>'categoryId' AS explained_category
        FROM "Expense" e WHERE e.id=${id}`,
      "objects",
    );
    expect(rows[0]?.category).toBe(rows[0]?.explained_category);
    return rows[0]?.category;
  }
  it("resolves category IDs without executing provenance projections", async () => {
    const f = await fixture();
    const result = await unwrapDb(ctx.db).execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON)
      SELECT ${effectiveExpenseSpendingCategorySql("e")} AS category FROM "Expense" e`,
      "objects",
    );
    const plan = z
      .array(z.object({ Plan: categoryPlanNode }))
      .parse(result[0]?.["QUERY PLAN"])[0]!.Plan;
    let catalogLookups = 0;
    const inspect = (node: z.infer<typeof categoryPlanNode>) => {
      if (node["Relation Name"] === "SpendingCategory")
        catalogLookups += node["Actual Loops"] ?? 0;
      node.Plans?.forEach(inspect);
    };
    inspect(plan);
    // The four candidate catalog checks validate overrides and inherited IDs;
    // scalar reads must not also load labels and fallback provenance.
    expect(catalogLookups).toBeLessThanOrEqual(4);
    expect(await effective(f.expense.id)).toBe(f.clothing.id);
  });
  it("groups derived category and trade by the same database expression", async () => {
    await fixture();
    const category = effectiveExpenseSpendingCategorySql("e");
    const trade = effectiveExpenseTradeSql("e");
    const rows = await unwrapDb(ctx.db).execute(
      sql`SELECT ${category} AS category, ${trade} AS trade, COUNT(*) AS count
      FROM "Expense" e GROUP BY ${category}, ${trade}`,
      "objects",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe("1");
  });

  it("shares category ancestry across principal allocations and draft mappings", async () => {
    const f = await fixture();
    const ids = [f.expense.id];
    for (let index = 0; index < 12; index++) {
      const line = await createPurchaseEventRecord(ctx.db, "expense", {
        name: `Shared taxonomy fixture ${index}`,
        cost: 100n,
        date: "2026-09-01",
        costType: "materials",
        lineKind: "principal",
        productId: f.product.id,
        purchaseId: f.purchase.id,
      });
      ids.push(line.id);
    }
    const otherRoot = await insertWithShortcode(ctx.db, "productCategory", {
      name: "Shared taxonomy electronics",
      spendingCategoryMode: "mapped",
      spendingCategoryId: f.electronics.id,
    });
    const otherProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Shared taxonomy radio",
      brandId: await findOrCreateVendor(ctx.db, "Fixture"),
      categoryId: otherRoot.id,
    });
    const otherLine = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Shared taxonomy unrelated root",
      cost: 300n,
      date: "2026-09-01",
      costType: "materials",
      lineKind: "principal",
      productId: otherProduct.id,
      purchaseId: f.purchase.id,
    });
    ids.push(otherLine.id);
    const allocation = expenseSpendingAllocationSql(ids);
    const result = await unwrapDb(ctx.db).execute(
      sql`EXPLAIN (ANALYZE, FORMAT JSON) ${allocation}`,
      "objects",
    );
    const plan = z
      .array(z.object({ Plan: categoryPlanNode }))
      .parse(result[0]?.["QUERY PLAN"])[0]!.Plan;
    let taxonomyScans = 0;
    let categoryLookups = 0;
    const inspect = (node: z.infer<typeof categoryPlanNode>) => {
      if (node["Relation Name"] === "ProductCategory")
        taxonomyScans += node["Actual Loops"] ?? 0;
      // Output labels may use indexed per-share reads; the four validation
      // joins must resolve policy across the batch rather than per principal.
      if (
        node["Relation Name"] === "SpendingCategory" &&
        [
          "override_category",
          "purchase_category",
          "mapped_category",
          "vendor_category",
        ].includes(node.Alias ?? "")
      ) {
        categoryLookups += node["Actual Loops"] ?? 0;
      }
      node.Plans?.forEach(inspect);
    };
    inspect(plan);
    expect(taxonomyScans).toBeLessThanOrEqual(8);
    expect(categoryLookups).toBeLessThanOrEqual(12);
    const stored = await unwrapDb(ctx.db).execute(allocation, "objects");
    expect(stored).toHaveLength(ids.length);
    expect(
      stored.every(
        (row) =>
          row.spendingCategoryId ===
          (row.expenseId === otherLine.id ? f.electronics.id : f.clothing.id),
      ),
    ).toBe(true);
    const preview = await unwrapDb(ctx.db).execute(
      expenseSpendingAllocationSql(ids, {
        productCategories: [
          {
            id: f.root.id,
            parentId: f.child.id,
            spendingCategoryMode: "mapped",
            spendingCategoryId: f.gifts.id,
          },
        ],
      }),
      "objects",
    );
    expect(preview).toHaveLength(ids.length);
    expect(
      preview.every(
        (row) =>
          row.spendingCategoryId ===
          (row.expenseId === otherLine.id ? f.electronics.id : f.gifts.id),
      ),
    ).toBe(true);
  });

  it("does not inherit Purchase category or trade for an unresolved receipt role", async () => {
    const f = await fixture();
    await updatePurchaseEventRecords(
      ctx.db,
      "purchase",
      [{ id: f.purchase.id, values: { defaultTrade: tradeSchema.enum.other } }],
      ctx.actor,
    );
    const unresolved = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Unresolved adjustment evidence",
      date: "2026-09-01",
      cost: 125n,
      costType: "services",
      lineKind: "unclassified",
      trade: null,
      future: false,
      purchaseId: f.purchase.id,
    });
    const rows = await unwrapDb(ctx.db).execute(
      sql`
      SELECT ${effectiveExpenseSpendingCategorySql("e")} AS category,
        ${effectiveExpenseTradeSql("e")} AS trade
      FROM "Expense" e WHERE e.id=${unresolved.id}
    `,
      "objects",
    );
    expect(rows[0]).toEqual({ category: null, trade: null });
  });
  it("uses live nearest Product mapping before Purchase fallback and preserves explicit purpose", async () => {
    const f = await fixture();
    expect(await effective(f.expense.id)).toBe(f.clothing.id);
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryId"=${f.electronics.id} WHERE id=${f.root.id}`,
    );
    expect(await effective(f.expense.id)).toBe(f.electronics.id);
    await updatePurchaseEventRecords(
      ctx.db,
      "expense",
      [{ id: f.expense.id, values: { spendingCategoryId: f.gifts.id } }],
      ctx.actor,
    );
    expect(await effective(f.expense.id)).toBe(f.gifts.id);
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryId"=${f.clothing.id} WHERE id=${f.root.id}`,
    );
    expect(await effective(f.expense.id)).toBe(f.gifts.id);
  });
  it("lets a reviewed block stop ancestor defaults while retaining deliberate Purchase fallback", async () => {
    const f = await fixture();
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryMode"=${blockedMode} WHERE id=${f.child.id}`,
    );
    await updatePurchaseEventRecords(
      ctx.db,
      "purchase",
      [{ id: f.purchase.id, values: { spendingCategoryId: null } }],
      ctx.actor,
    );
    expect(await effective(f.expense.id)).toBeNull();
    await updatePurchaseEventRecords(
      ctx.db,
      "purchase",
      [{ id: f.purchase.id, values: { spendingCategoryId: f.gifts.id } }],
      ctx.actor,
    );
    expect(await effective(f.expense.id)).toBe(f.gifts.id);
  });
  it("applies a single-category Vendor default to Product lines below mapping and Purchase fallback", async () => {
    const f = await fixture();
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Vendor" SET "defaultSpendingCategoryId"=${f.gifts.id} WHERE id=${f.vendor.id}`,
    );
    await updatePurchaseEventRecords(
      ctx.db,
      "purchase",
      [{ id: f.purchase.id, values: { spendingCategoryId: null } }],
      ctx.actor,
    );
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryMode"=${spendingCategoryMappingMode.enum.inherit},"spendingCategoryId"=NULL WHERE id=${f.root.id}`,
    );
    expect(await effective(f.expense.id)).toBeNull();
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Vendor" SET "spendingProfile"=${vendorSpendingProfile.enum.single_category} WHERE id=${f.vendor.id}`,
    );
    expect(await effective(f.expense.id)).toBe(f.gifts.id);
    const [allocation] = await unwrapDb(ctx.db).execute(
      sql`SELECT allocation.* FROM (${expenseSpendingAllocationSql(sql`ARRAY[${f.expense.id}]::uuid[]`)}) allocation`,
      "objects",
    );
    expect(allocation).toMatchObject({
      spendingCategoryId: f.gifts.id,
      amount: 60,
    });
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryMode"=${spendingCategoryMappingMode.enum.mapped},"spendingCategoryId"=${f.clothing.id} WHERE id=${f.root.id}`,
    );
    expect(await effective(f.expense.id)).toBe(f.clothing.id);
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryMode"=${spendingCategoryMappingMode.enum.inherit},"spendingCategoryId"=NULL WHERE id=${f.root.id}`,
    );
    await updatePurchaseEventRecords(
      ctx.db,
      "purchase",
      [{ id: f.purchase.id, values: { spendingCategoryId: f.electronics.id } }],
      ctx.actor,
    );
    expect(await effective(f.expense.id)).toBe(f.electronics.id);
    await updatePurchaseEventRecords(
      ctx.db,
      "purchase",
      [{ id: f.purchase.id, values: { spendingCategoryId: null } }],
      ctx.actor,
    );
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "ProductCategory" SET "spendingCategoryMode"=${spendingCategoryMappingMode.enum.blocked} WHERE id=${f.child.id}`,
    );
    expect(await effective(f.expense.id)).toBeNull();
  });
  it("scopes correlated category quality reads to the selected Expense basket", async () => {
    const f = await fixture();
    const rows = await unwrapDb(ctx.db).execute(
      sql`
      SELECT allocation.* FROM "Expense" selected
      CROSS JOIN LATERAL (${expenseSpendingAllocationSql(sql`ARRAY[selected.id]::uuid[]`)}) allocation
      WHERE selected.id=${f.expense.id}
    `,
      "objects",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      expenseId: f.expense.id,
      spendingCategoryId: f.clothing.id,
      amount: 60,
    });
  });
});
