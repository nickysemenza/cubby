import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import { tradeSchema } from "@cubby/schemas/project";
import { purchaseSpendingCategoryOrigin } from "@cubby/schemas/purchase-fields";
import {
  spendingCategoryMappingMode,
  vendorSpendingProfile,
} from "@cubby/schemas/spending-classification";
import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { updatePurchaseEventRecords } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { sqlEnumConstant } from "~/server/db/sql-enum";

import {
  effectiveExpenseSpendingCategorySql,
  expenseCategoryRepeatsSql,
  expenseRepeatPeersSql,
  loadExpenseSpendingCategoryEvidence,
  expenseSpendingCategoryResolutionSql,
  purchaseDefaultSpendingCategorySql,
} from "./expense-category-resolution";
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
const principalLine = sqlEnumConstant(
  expenseLineKindSchema,
  expenseLineKindSchema.enum.principal,
);
const sourceOrigin = sqlEnumConstant(
  purchaseSpendingCategoryOrigin,
  purchaseSpendingCategoryOrigin.enum.source,
);

const categoryPlanNode = z.object({
  "Relation Name": z.string().optional(),
  Alias: z.string().optional(),
  "Actual Loops": z.number().optional(),
  get Plans() {
    return z.array(categoryPlanNode).optional();
  },
});

const categoryPlan = z.array(z.object({ Plan: categoryPlanNode }));

function visitCategoryPlan(
  rows: readonly Record<string, unknown>[],
  inspect: (node: z.infer<typeof categoryPlanNode>) => void,
) {
  const visit = (node: z.infer<typeof categoryPlanNode>) => {
    inspect(node);
    node.Plans?.forEach(visit);
  };
  visit(categoryPlan.parse(rows[0]?.["QUERY PLAN"])[0]!.Plan);
}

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
  it("reuses only unanimous direct principal matches and projects all resets together", async () => {
    const f = await fixture();
    const line = (
      name: string,
      category: typeof f.gifts.id | null,
      productId: typeof f.product.id | null = null,
      cost = 100n,
      offsetsExpenseId: typeof f.expense.id | null = null,
      flags: { future?: boolean; economicRole?: "reimbursement" } = {},
    ) =>
      insertWithShortcode(ctx.db, "expense", {
        name,
        spendingCategoryId: category,
        productId,
        purchaseId: f.purchase.id,
        date: "2026-09-01",
        cost,
        offsetsExpenseId,
        ...flags,
        costType: "materials",
        lineKind: "principal",
      });
    const first = await line("Fixture sneaker", f.gifts.id, f.product.id);
    const second = await line("Different wording", f.gifts.id, f.product.id);
    const label = await line("Steel-bolt, 1.5 mm", f.clothing.id);
    const same = await line(" STEEL   BOLT 1.5 mm ", null);
    const different = await line("Steel bolt 15 mm", null);
    const refund = await line("Steel bolt 1.5 mm", f.gifts.id, null, -100n);
    const productRefund = await line(
      "Returned item",
      f.electronics.id,
      f.product.id,
      -100n,
    );
    const offset = await line(
      "Reversal",
      f.electronics.id,
      f.product.id,
      100n,
      productRefund.id,
    );
    const planned = await line(
      "Steel bolt 1.5 mm",
      f.gifts.id,
      null,
      100n,
      null,
      { future: true },
    );
    const reimbursement = await line(
      "Fixture sneaker",
      f.electronics.id,
      f.product.id,
      100n,
      null,
      { economicRole: "reimbursement" },
    );
    const productSample = await line("Free sample", null, f.product.id, 0n);
    const noCharge = await line("Steel bolt 1.5 mm", null, null, 0n);
    await line("POS PURCHASE", f.electronics.id);
    const generic = await line("pos purchase", null);
    await line("Fixture mixed shop - payment 123", f.gifts.id);
    const vendorOnly = await line("Fixture mixed shop payment 123", null);
    const peers = await unwrapDb(ctx.db).execute(
      expenseRepeatPeersSql([label.id, first.id, generic.id]),
      "objects",
    );
    expect(peers).toHaveLength(3);
    expect(new Set(peers.map((row) => row.id))).toEqual(
      new Set([same.id, second.id, f.expense.id]),
    );
    const matches = async (reset: (typeof first.id)[] = []) => {
      const rows = await unwrapDb(ctx.db).execute(
        expenseCategoryRepeatsSql({
          expenses: reset.map((id) => ({ id, spendingCategoryId: null })),
        }),
        "objects",
      );
      return new Map(rows.map((row) => [row.expenseId, row]));
    };
    expect(
      (await loadExpenseSpendingCategoryEvidence(ctx.db, same.shortcode))
        ?.repeat,
    ).toMatchObject({
      source: { entityId: label.shortcode },
      category: f.clothing.shortcode,
      count: 1,
    });
    expect(
      (await loadExpenseSpendingCategoryEvidence(ctx.db, f.expense.shortcode))
        ?.repeat?.category,
    ).toBe(f.gifts.shortcode);
    expect(await effective(f.expense.id)).toBe(f.clothing.id);
    const initial = await matches();
    expect(initial.get(f.expense.id)).toMatchObject({
      spendingCategoryId: f.gifts.id,
    });
    expect(initial.get(first.id)).toMatchObject({
      sourceCode: second.shortcode,
    });
    expect(initial.get(same.id)).toMatchObject({
      sourceCode: label.shortcode,
      spendingCategoryId: f.clothing.id,
    });
    for (const row of [
      label,
      different,
      generic,
      vendorOnly,
      refund,
      noCharge,
      productRefund,
      offset,
      planned,
      reimbursement,
      productSample,
    ])
      expect(initial.has(row.id)).toBe(false);
    expect((await matches([first.id, second.id])).has(f.expense.id)).toBe(
      false,
    );
    const competing = await line(
      "Conflicting item",
      f.electronics.id,
      f.product.id,
    );
    expect(
      (await loadExpenseSpendingCategoryEvidence(ctx.db, f.expense.shortcode))
        ?.repeat,
    ).toEqual({ source: null, category: null, count: 2 });
    const conflicted = await matches();
    expect(conflicted.get(f.expense.id)).toMatchObject({
      spendingCategoryId: null,
      sourceCode: null,
    });
    expect(conflicted.get(competing.id)).toMatchObject({
      spendingCategoryId: f.gifts.id,
    });
  });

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
    let catalogLookups = 0;
    visitCategoryPlan(result, (node) => {
      if (node["Relation Name"] === "SpendingCategory")
        catalogLookups += node["Actual Loops"] ?? 0;
    });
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
    let taxonomyScans = 0;
    let categoryLookups = 0;
    visitCategoryPlan(result, (node) => {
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
    });
    expect(taxonomyScans).toBeLessThanOrEqual(8);
    expect(categoryLookups).toBeLessThanOrEqual(12);
    const stored = await unwrapDb(ctx.db).execute(allocation, "objects");
    const byExpense = (left: readonly unknown[], right: readonly unknown[]) =>
      String(left[0]).localeCompare(String(right[0]));
    const expectedPairs = (categoryId: string) =>
      ids
        .map((id) => [id, id === otherLine.id ? f.electronics.id : categoryId])
        .sort(byExpense);
    expect(
      stored
        .map((row) => [row.expenseId, row.spendingCategoryId])
        .sort(byExpense),
    ).toEqual(expectedPairs(f.clothing.id));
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
    expect(
      preview
        .map((row) => [row.expenseId, row.spendingCategoryId])
        .sort(byExpense),
    ).toEqual(expectedPairs(f.gifts.id));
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

  it("previews resetting multiple purchases together without affecting others, overrides, or stored values", async () => {
    const f = await fixture();
    const second = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-02",
      vendorId: f.vendor.id,
      spendingCategoryId: f.gifts.id,
    });
    const third = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-03",
      vendorId: f.vendor.id,
      spendingCategoryId: f.clothing.id,
    });
    const firstInherited = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "First inherited line",
      date: "2026-09-01",
      cost: 1000n,
      costType: "materials",
      lineKind: "principal",
      purchaseId: f.purchase.id,
    });
    const firstOverridden = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "First overridden line",
      date: "2026-09-01",
      cost: 1200n,
      costType: "materials",
      lineKind: "principal",
      purchaseId: f.purchase.id,
      spendingCategoryId: f.gifts.id,
    });
    const secondInherited = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Second inherited line",
      date: "2026-09-02",
      cost: 1500n,
      costType: "materials",
      lineKind: "principal",
      purchaseId: second.id,
    });
    const thirdInherited = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Third inherited line",
      date: "2026-09-03",
      cost: 1800n,
      costType: "materials",
      lineKind: "principal",
      purchaseId: third.id,
    });

    const draft = {
      purchases: [
        { id: f.purchase.id, spendingCategoryId: null },
        { id: second.id, spendingCategoryId: null },
      ],
    };

    const previewRows = await unwrapDb(ctx.db).execute<{
      id: string;
      category: string | null;
      explained: string | null;
    }>(
      sql`SELECT e.id,
        ${effectiveExpenseSpendingCategorySql("e", draft)} AS category,
        ${expenseSpendingCategoryResolutionSql("e", draft)}->>'categoryId' AS explained
      FROM "Expense" e
      WHERE e.id IN (${firstInherited.id}, ${firstOverridden.id}, ${secondInherited.id}, ${thirdInherited.id})`,
      "objects",
    );
    const byId = new Map(previewRows.map((row) => [row.id, row]));
    expect(byId.get(firstInherited.id)).toEqual({
      id: firstInherited.id,
      category: null,
      explained: null,
    });
    expect(byId.get(firstOverridden.id)).toEqual({
      id: firstOverridden.id,
      category: f.gifts.id,
      explained: f.gifts.id,
    });
    expect(byId.get(secondInherited.id)).toEqual({
      id: secondInherited.id,
      category: null,
      explained: null,
    });
    expect(byId.get(thirdInherited.id)).toEqual({
      id: thirdInherited.id,
      category: f.clothing.id,
      explained: f.clothing.id,
    });

    const fallbackRows = await unwrapDb(ctx.db).execute<{
      id: string;
      defaultCategory: string | null;
    }>(
      sql`SELECT p.id, ${purchaseDefaultSpendingCategorySql("p", draft)} AS "defaultCategory"
      FROM "Purchase" p
      WHERE p.id IN (${f.purchase.id}, ${second.id}, ${third.id})`,
      "objects",
    );
    expect(
      new Map(fallbackRows.map((row) => [row.id, row.defaultCategory])),
    ).toEqual(
      new Map([
        [f.purchase.id, null],
        [second.id, null],
        [third.id, f.clothing.id],
      ]),
    );

    const storedPurchases = await unwrapDb(ctx.db).execute<{
      id: string;
      spendingCategoryId: string | null;
    }>(
      sql`SELECT id, "spendingCategoryId" FROM "Purchase"
      WHERE id IN (${f.purchase.id}, ${second.id}, ${third.id})`,
      "objects",
    );
    expect(
      new Map(storedPurchases.map((row) => [row.id, row.spendingCategoryId])),
    ).toEqual(
      new Map([
        [f.purchase.id, f.electronics.id],
        [second.id, f.gifts.id],
        [third.id, f.clothing.id],
      ]),
    );
    expect(await effective(firstInherited.id)).toBe(f.electronics.id);
    expect(await effective(secondInherited.id)).toBe(f.gifts.id);
    expect(await effective(thirdInherited.id)).toBe(f.clothing.id);
  });

  it("preserves source origin authority and prospective purchase resolution with purchase drafts", async () => {
    const f = await fixture();
    const sourced = await createPurchaseEventRecord(ctx.db, "purchase", {
      date: "2026-09-02",
      vendorId: f.vendor.id,
      spendingCategoryId: f.electronics.id,
    });
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Purchase" SET "spendingCategoryOrigin"=${sourceOrigin} WHERE id=${sourced.id}`,
    );
    const sourcedLine = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Sourced purchase line",
      date: "2026-09-02",
      cost: 900n,
      costType: "materials",
      lineKind: "principal",
      purchaseId: sourced.id,
    });
    const draft = {
      purchases: [{ id: sourced.id, spendingCategoryId: f.gifts.id }],
    };
    const [sourcedRow] = await unwrapDb(ctx.db).execute<{
      category: string | null;
    }>(
      sql`SELECT ${effectiveExpenseSpendingCategorySql("e", draft)} AS category
      FROM "Expense" e WHERE e.id=${sourcedLine.id}`,
      "objects",
    );
    expect(sourcedRow?.category).toBeNull();

    const singleVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Fixture single vendor",
    });
    await unwrapDb(ctx.db).execute(
      sql`UPDATE "Vendor" SET "spendingProfile"=${vendorSpendingProfile.enum.single_category}, "defaultSpendingCategoryId"=${f.clothing.id} WHERE id=${singleVendor.id}`,
    );
    const [prospective] = await unwrapDb(ctx.db).execute<{
      category: string | null;
    }>(
      sql`SELECT ${effectiveExpenseSpendingCategorySql("candidate", {
        prospectivePurchase: {
          vendorId: singleVendor.id,
          name: "Prospective fixture purchase",
        },
        purchases: [{ id: f.purchase.id, spendingCategoryId: f.gifts.id }],
      })} AS category
      FROM (SELECT ${principalLine}::text AS "lineKind", NULL::uuid AS "productId", NULL::uuid AS "purchaseId", NULL::uuid AS "spendingCategoryId") candidate`,
      "objects",
    );
    expect(prospective?.category).toBe(f.clothing.id);
  });
});
