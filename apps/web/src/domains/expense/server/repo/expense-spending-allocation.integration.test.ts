import type { ExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import type { PurchaseId } from "@cubby/schemas/identifiers";
import { expenseFiltersSchema } from "@cubby/schemas/project";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { eq, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  loadExpenseAnalysisPeriod,
  loadExpenseFacetCounts,
} from "~/domains/expense/server/repo/analyze";
import {
  expenseDerivedValueSql,
  loadExpenseJointAllocations,
  loadExpenseProjectAllocations,
} from "~/domains/expense/server/repo/expense-derived-read";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { declaredListReadProjectionFromMetadata } from "~/entity/entity-list/list-read-demand-core";
import { readDisplayReferenceField } from "~/entity/entity-references";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { unwrapDb } from "~/server/db/helpers/core";
import { expense } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { listOperations } from "~/server/entity-kernel/list-operations";
import { loadEntityMetadata } from "~/server/entity-kernel/metadata/read.boundary";
import {
  createProductIdentityFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { loadExpenseSpendingAllocations } from "./expense-spending-allocation";

const ctx = withTestDb("mcp");
const line = (
  name: string,
  cost: number | null,
  lineKind: ExpenseLineKind,
  links: Pick<
    typeof expense.$inferInsert,
    "purchaseId" | "projectId" | "spendingCategoryId"
  > &
    Partial<
      Pick<typeof expense.$inferInsert, "trade" | "costType" | "productId">
    >,
) =>
  createPurchaseEventRecord(ctx.db, "expense", {
    name,
    cost: nullableWholeCentToMinor(cost),
    lineKind,
    date: "2026-09-20",
    costType: "materials",
    trade: "other",
    future: false,
    ...links,
  });
const fixture = async () => {
  const projects = await Promise.all(
    ["One", "Two"].map((part) =>
      insertWithShortcode(ctx.db, "project", {
        name: `Synthetic ${part} project`,
      }),
    ),
  );
  const categories = await Promise.all(
    ["One", "Two"].map((part) =>
      insertWithShortcode(ctx.db, "spendingCategory", {
        name: `Synthetic ${part} category`,
      }),
    ),
  );
  const vendor = await insertWithShortcode(ctx.db, "vendor", {
    name: "Synthetic allocation vendor",
  });
  const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
    vendorId: vendor.id,
    date: "2026-09-20",
    defaultProjectId: projects[0]!.id,
  });
  return { projects, categories, purchase, vendor };
};

const productFixture = async (name: string) => {
  const category = await createRepoEntity(ctx, "productCategory", {
    name: `Synthetic ${name} category`,
  });
  const product = await createProductIdentityFixture(
    ctx.db,
    makeProductInput({
      name: `Synthetic ${name} Product`,
      categoryId: category.output.id,
    }),
    ctx.actor,
  );
  return { category, product };
};

describe("joint expense spending allocation", () => {
  it("publishes category and project shares through the selected expense table read", async () => {
    const { projects, categories, purchase } = await fixture();
    const [firstCategory, secondCategory] = categories;
    const [firstProject, secondProject] = projects;
    await line("Synthetic first item", 60, "principal", {
      purchaseId: purchase.id,
      projectId: firstProject!.id,
      spendingCategoryId: firstCategory!.id,
    });
    const tax = await line("Synthetic tax", 10, "tax", {
      purchaseId: purchase.id,
    });

    const { primary } = await loadEntityMetadata("expense");
    const columns = { spendingCategoryId: true, projectId: true };
    const fields = declaredListReadProjectionFromMetadata(
      primary,
      "expense",
      columns,
    );
    const model = primary.fields;
    const categoryField = model.fields.find(
      (field) => field.key === "spendingCategoryId",
    )!;
    const projectField = model.fields.find(
      (field) => field.key === "projectId",
    )!;
    const operations = await listOperations("expense");
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const readTax = async () => {
      const { items } = await operations.listFields(
        context,
        {
          filters: { ids: [tax.shortcode], purchaseId: purchase.shortcode },
        },
        fields,
      );
      expect(items).toHaveLength(1);
      return items[0]!;
    };

    const single = await readTax();
    expect(readDisplayReferenceField(single, categoryField)).toMatchObject({
      items: [
        { id: firstCategory!.shortcode, name: firstCategory!.name, amount: 10 },
      ],
      incomplete: false,
    });
    expect(readDisplayReferenceField(single, projectField)).toMatchObject({
      items: [
        { id: firstProject!.shortcode, name: firstProject!.name, amount: 10 },
      ],
      incomplete: false,
    });

    await line("Synthetic second item", 30, "principal", {
      purchaseId: purchase.id,
      projectId: secondProject!.id,
      spendingCategoryId: secondCategory!.id,
    });
    await line("Synthetic uncategorized item", 10, "principal", {
      purchaseId: purchase.id,
    });
    const mixed = await readTax();
    expect(readDisplayReferenceField(mixed, categoryField)).toMatchObject({
      items: expect.arrayContaining([
        { id: firstCategory!.shortcode, name: firstCategory!.name, amount: 6 },
        {
          id: secondCategory!.shortcode,
          name: secondCategory!.name,
          amount: 3,
        },
      ]),
      unclassifiedAllocations: [{ amount: 1 }],
      incomplete: true,
    });
    expect(readDisplayReferenceField(mixed, projectField)).toMatchObject({
      items: expect.arrayContaining([
        { id: firstProject!.shortcode, name: firstProject!.name, amount: 7 },
        { id: secondProject!.shortcode, name: secondProject!.name, amount: 3 },
      ]),
      incomplete: false,
    });
  });

  it("rounds once by stable principal IDs and groups a Project/category grid without fanout", async () => {
    const { projects, categories, purchase } = await fixture();
    const identities = await Promise.all([
      productFixture("tool"),
      productFixture("book"),
    ]);
    const principal = await Promise.all(
      [0, 1, 2, 3].map((index) =>
        line(`Synthetic item ${index}`, 1, "principal", {
          purchaseId: purchase.id,
          projectId: projects[Math.floor(index / 2)]!.id,
          spendingCategoryId: categories[index % 2]!.id,
          productId: identities[index % 2]!.product.entityId,
        }),
      ),
    );
    const fee = await line("Synthetic one-cent fee", 0.01, "fee", {
      purchaseId: purchase.id,
    });
    const rows = await loadExpenseJointAllocations(ctx.db, [fee.id]);
    expect(rows).toHaveLength(4);
    const winner = [...principal].sort((a, b) => a.id.localeCompare(b.id))[0]!;
    expect(
      rows
        .filter((row) => row.attributedCents === 1n)
        .map((row) => row.principalExpenseId),
    ).toEqual([winner.id]);
    expect(
      rows.reduce((sum, row) => sum + (row.attributedCents ?? 0n), 0n),
    ).toBe(1n);
    const projectRows = await loadExpenseProjectAllocations(ctx.db, [fee.id]);
    for (const project of projects) {
      expect(
        projectRows.find((row) => row.projectId === project.id)
          ?.attributedCents,
      ).toBe(
        rows
          .filter((row) => row.projectId === project.id)
          .reduce((sum, row) => sum + (row.attributedCents ?? 0n), 0n),
      );
    }
    const scoped = await unwrapDb(ctx.db).execute<{ amount: number }>(
      sql`SELECT ${expenseDerivedValueSql("cost", sql`${fee.id}::uuid`, {
        projectIds: [winner.projectId!],
        spendingCategoryIds: [winner.spendingCategoryId!],
      })} AS amount`,
    );
    expect(scoped.rows[0]?.amount).toBe(0.01);
    const where = eq(expense.purchaseId, purchase.id);
    const grid = await loadExpenseAnalysisPeriod(
      ctx.db,
      where,
      "project",
      "spendingCategory",
    );
    expect(grid.cells).toHaveLength(4);
    expect(
      new Set(grid.cells.map((cell) => `${cell.rowKey}:${cell.columnKey}`))
        .size,
    ).toBe(4);
    expect(grid.cells.reduce((sum, cell) => sum + cell.net, 0)).toBeCloseTo(
      4.01,
    );
    expect(grid.scope.net).toBeCloseTo(4.01);
    const productGrid = await loadExpenseAnalysisPeriod(
      ctx.db,
      where,
      "productCategory",
      "spendingCategory",
    );
    expect(productGrid.cells).toHaveLength(2);
    expect(
      productGrid.cells
        .map((cell) => cell.columnKey)
        .sort((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(categories.map((category) => category.shortcode).sort());
    expect(
      productGrid.cells.reduce(
        (sum, cell) => sum + Math.round(cell.net * 100),
        0,
      ),
    ).toBe(401);
    expect(
      rows.every(
        (row) =>
          row.productCategoryId !== null &&
          row.productCategoryRemainder === null,
      ),
    ).toBe(true);

    const otherProject = projects.find(
      (project) => project.id !== winner.projectId,
    )!;
    const otherCategory = categories.find(
      (category) => category.id !== winner.spendingCategoryId,
    )!;
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      {
        projectId: otherProject.id,
        spendingCategoryId: otherCategory.id,
      },
      eq(expense.id, winner.id),
    );
    const changed = await loadExpenseJointAllocations(ctx.db, [fee.id]);
    expect(
      changed
        .filter((row) => row.attributedCents === 1n)
        .map((row) => row.principalExpenseId),
    ).toEqual([winner.id]);
    expect(
      changed.find((row) => row.principalExpenseId === winner.id),
    ).toMatchObject({
      projectId: otherProject.id,
      spendingCategoryId: otherCategory.id,
    });
  });

  it("routes negative adjustments to returned principals or unambiguous single-category orders while keeping ambiguous refunds uncategorized", async () => {
    const { projects, categories, purchase, vendor } = await fixture();
    const retainedProduct = await productFixture("retained");
    const returnedProduct = await productFixture("returned");
    await line("Synthetic retained item", 10, "principal", {
      productId: retainedProduct.product.entityId,
      purchaseId: purchase.id,
      projectId: projects[0]!.id,
      spendingCategoryId: categories[0]!.id,
    });
    await line("Synthetic refund item", -5, "principal", {
      productId: returnedProduct.product.entityId,
      purchaseId: purchase.id,
      projectId: projects[1]!.id,
      spendingCategoryId: categories[1]!.id,
    });
    const tax = await line("Synthetic refund tax", -0.03, "tax", {
      purchaseId: purchase.id,
    });
    const otherAdj = await line(
      "Synthetic negative other adjustment",
      -0.02,
      "other_adjustment",
      { purchaseId: purchase.id },
    );
    const discount = await line(
      "Synthetic basket discount",
      -0.01,
      "discount",
      { purchaseId: purchase.id },
    );
    const map = await loadExpenseSpendingAllocations(ctx.db, [
      tax.id,
      otherAdj.id,
      discount.id,
    ]);
    // On a mixed order with returned principals, negative non-discount tax & other_adjustment follow the return.
    expect(map.get(tax.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[1]!.id,
        amount: -0.03,
        basis: "refund",
        incomplete: false,
      }),
    ]);
    expect(map.get(otherAdj.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[1]!.id,
        amount: -0.02,
        basis: "refund",
        incomplete: false,
      }),
    ]);
    // Ordinary discounts still follow the positive principals.
    expect(map.get(discount.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[0]!.id,
        amount: -0.01,
        basis: "positive",
        incomplete: false,
      }),
    ]);
    const joint = await loadExpenseJointAllocations(ctx.db, [
      tax.id,
      otherAdj.id,
      discount.id,
    ]);
    expect(joint.find((row) => row.expenseId === tax.id)).toMatchObject({
      projectId: projects[1]!.id,
      spendingCategoryId: categories[1]!.id,
      productCategoryId: returnedProduct.category.entityId,
      productCategoryRemainder: null,
      basis: "refund",
      attributedCents: -3n,
    });
    expect(joint.find((row) => row.expenseId === otherAdj.id)).toMatchObject({
      projectId: projects[1]!.id,
      spendingCategoryId: categories[1]!.id,
      productCategoryId: returnedProduct.category.entityId,
      productCategoryRemainder: null,
      basis: "refund",
      attributedCents: -2n,
    });
    expect(joint.find((row) => row.expenseId === discount.id)).toMatchObject({
      projectId: projects[0]!.id,
      spendingCategoryId: categories[0]!.id,
      productCategoryId: retainedProduct.category.entityId,
      productCategoryRemainder: null,
      basis: "positive",
      attributedCents: -1n,
    });

    // Positive-only order where every principal shares one spending category AND one product category:
    // both spendingCategory and productCategory survive the negative tax refund.
    const unanimousPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: vendor.id, date: "2026-09-20" },
    );
    const vatProductA = await productFixture("vat-a");
    await line("Synthetic kept item A1", 20, "principal", {
      productId: vatProductA.product.entityId,
      purchaseId: unanimousPurchase.id,
      projectId: projects[0]!.id,
      spendingCategoryId: categories[0]!.id,
    });
    await line("Synthetic kept item A2", 10, "principal", {
      productId: vatProductA.product.entityId,
      purchaseId: unanimousPurchase.id,
      projectId: projects[0]!.id,
      spendingCategoryId: categories[0]!.id,
    });
    const unanimousVat = await line(
      "Synthetic unanimous VAT refund",
      -3,
      "tax",
      {
        purchaseId: unanimousPurchase.id,
      },
    );
    const unanimousJoint = await loadExpenseJointAllocations(ctx.db, [
      unanimousVat.id,
    ]);
    expect(unanimousJoint).toHaveLength(2);
    expect(
      unanimousJoint.every(
        (row) =>
          row.spendingCategoryId === categories[0]!.id &&
          row.productCategoryId === vatProductA.category.entityId &&
          row.productCategoryRemainder === null &&
          row.basis === "positive" &&
          !row.categoryIncomplete,
      ),
    ).toBe(true);

    // Positive-only order where every principal shares one spending category across TWO product categories:
    // spendingCategory resolves cleanly while productCategory stays unknown_refund.
    const vatPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    const vatProductB = await productFixture("vat-b");
    await line("Synthetic kept item A", 20, "principal", {
      productId: vatProductA.product.entityId,
      purchaseId: vatPurchase.id,
      projectId: projects[0]!.id,
      spendingCategoryId: categories[0]!.id,
    });
    await line("Synthetic kept item B", 10, "principal", {
      productId: vatProductB.product.entityId,
      purchaseId: vatPurchase.id,
      projectId: projects[0]!.id,
      spendingCategoryId: categories[0]!.id,
    });
    const vatRefund = await line("Synthetic VAT refund", -3, "tax", {
      purchaseId: vatPurchase.id,
    });
    const vatMap = await loadExpenseSpendingAllocations(ctx.db, [vatRefund.id]);
    expect(vatMap.get(vatRefund.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[0]!.id,
        amount: -3,
        basis: "positive",
        incomplete: false,
      }),
    ]);
    const vatJoint = await loadExpenseJointAllocations(ctx.db, [vatRefund.id]);
    expect(vatJoint).toHaveLength(2);
    expect(
      vatJoint.every(
        (row) =>
          row.spendingCategoryId === categories[0]!.id &&
          row.productCategoryId === null &&
          row.productCategoryRemainder === "unknown_refund",
      ),
    ).toBe(true);

    // Inverse: two distinct spending categories sharing ONE product category keeps spendingCategory null
    // while productCategory survives cleanly.
    const splitSpendingSameProduct = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: vendor.id, date: "2026-09-20" },
    );
    await line("Synthetic split-spend A", 10, "principal", {
      productId: vatProductA.product.entityId,
      purchaseId: splitSpendingSameProduct.id,
      projectId: projects[0]!.id,
      spendingCategoryId: categories[0]!.id,
    });
    await line("Synthetic split-spend B", 10, "principal", {
      productId: vatProductA.product.entityId,
      purchaseId: splitSpendingSameProduct.id,
      projectId: projects[0]!.id,
      spendingCategoryId: categories[1]!.id,
    });
    const splitSpendTax = await line(
      "Synthetic split-spend tax",
      -0.04,
      "tax",
      {
        purchaseId: splitSpendingSameProduct.id,
      },
    );
    const splitSpendJoint = await loadExpenseJointAllocations(ctx.db, [
      splitSpendTax.id,
    ]);
    expect(splitSpendJoint).toHaveLength(2);
    expect(
      splitSpendJoint.every(
        (row) =>
          row.spendingCategoryId === null &&
          row.categoryIncomplete &&
          row.productCategoryId === vatProductA.category.entityId &&
          row.productCategoryRemainder === null,
      ),
    ).toBe(true);

    // Positive-only multi-spending-category order with no negative principals stays uncategorized (unknown_refund).
    const ambiguousPurchase = await createPurchaseEventRecord(
      ctx.db,
      "purchase",
      { vendorId: vendor.id, date: "2026-09-20" },
    );
    await line("Synthetic multi-cat item A", 10, "principal", {
      productId: retainedProduct.product.entityId,
      purchaseId: ambiguousPurchase.id,
      projectId: projects[0]!.id,
      spendingCategoryId: categories[0]!.id,
    });
    await line("Synthetic multi-cat item B", 10, "principal", {
      productId: returnedProduct.product.entityId,
      purchaseId: ambiguousPurchase.id,
      projectId: projects[1]!.id,
      spendingCategoryId: categories[1]!.id,
    });
    const ambiguousTax = await line(
      "Synthetic ambiguous tax refund",
      -0.04,
      "tax",
      {
        purchaseId: ambiguousPurchase.id,
      },
    );
    const ambiguousMap = await loadExpenseSpendingAllocations(ctx.db, [
      ambiguousTax.id,
    ]);
    expect(ambiguousMap.get(ambiguousTax.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: null,
        amount: -0.04,
        basis: "positive",
        incomplete: true,
      }),
    ]);
    const ambiguousJoint = await loadExpenseJointAllocations(ctx.db, [
      ambiguousTax.id,
    ]);
    expect(ambiguousJoint).toHaveLength(2);
    expect(
      ambiguousJoint.every(
        (row) =>
          row.spendingCategoryId === null &&
          row.productCategoryId === null &&
          row.productCategoryRemainder === "unknown_refund",
      ),
    ).toBe(true);

    // Veto cases on positive-only refunds: null category, zero-cent different-category sibling,
    // unpriced principal, and unclassified sibling all prevent single-category promotion.
    const vetoCases: {
      label: string;
      addVetoLine: (purchaseId: PurchaseId) => Promise<unknown>;
    }[] = [
      {
        label: "null spending category",
        addVetoLine: (purchaseId) =>
          line("Synthetic uncategorized sibling", 5, "principal", {
            purchaseId,
            projectId: projects[0]!.id,
            spendingCategoryId: null,
          }),
      },
      {
        label: "zero-cent different-category sibling",
        addVetoLine: (purchaseId) =>
          line("Synthetic zero-cent sibling", 0, "principal", {
            purchaseId,
            projectId: projects[0]!.id,
            spendingCategoryId: categories[1]!.id,
          }),
      },
      {
        label: "unpriced principal",
        addVetoLine: (purchaseId) =>
          line("Synthetic unpriced sibling", null, "principal", {
            purchaseId,
            projectId: projects[0]!.id,
            spendingCategoryId: categories[0]!.id,
          }),
      },
      {
        label: "unclassified sibling",
        addVetoLine: (purchaseId) =>
          line("Synthetic unclassified sibling", 5, "unclassified", {
            purchaseId,
          }),
      },
    ];
    for (const veto of vetoCases) {
      const vetoPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-09-20",
      });
      await line(`Synthetic kept (${veto.label})`, 10, "principal", {
        productId: vatProductA.product.entityId,
        purchaseId: vetoPurchase.id,
        projectId: projects[0]!.id,
        spendingCategoryId: categories[0]!.id,
      });
      await veto.addVetoLine(vetoPurchase.id);
      const vetoTax = await line(
        `Synthetic veto tax (${veto.label})`,
        -0.05,
        "tax",
        { purchaseId: vetoPurchase.id },
      );
      const vetoRows = (
        await loadExpenseSpendingAllocations(ctx.db, [vetoTax.id])
      ).get(vetoTax.id)!;
      expect(vetoRows.length).toBeGreaterThan(0);
      expect(
        vetoRows.every(
          (row) => row.spendingCategoryId === null && row.incomplete,
        ),
      ).toBe(true);
    }

    const refundPurchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    for (const [index, cost] of [-1, -2].entries())
      await line(`Synthetic refund-only item ${index}`, cost, "principal", {
        purchaseId: refundPurchase.id,
        projectId: projects[index]!.id,
        spendingCategoryId: categories[index]!.id,
      });
    const refundFee = await line("Synthetic refund-only fee", -0.05, "fee", {
      purchaseId: refundPurchase.id,
    });
    const refundRows = (
      await loadExpenseSpendingAllocations(ctx.db, [refundFee.id])
    ).get(refundFee.id)!;
    expect(
      refundRows.map((row) => row.amount).sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([-0.03, -0.02]);
    expect(
      refundRows.every((row) => row.basis === "refund" && !row.incomplete),
    ).toBe(true);
  });

  it("retains unknown, zero, unpriced and standalone shares without inventing a denominator", async () => {
    const { projects, categories, purchase } = await fixture();
    await line("Synthetic zero item", 0, "principal", {
      purchaseId: purchase.id,
      spendingCategoryId: categories[0]!.id,
    });
    const identity = await productFixture("unpriced");
    const unpriced = await line("Synthetic unpriced item", null, "principal", {
      productId: identity.product.entityId,
      purchaseId: purchase.id,
    });
    const fee = await line("Synthetic unweighted fee", 0.07, "fee", {
      purchaseId: purchase.id,
    });
    const standalone = await line(
      "Synthetic standalone credit",
      -0.02,
      "principal",
      { projectId: projects[1]!.id },
    );
    const rows = await loadExpenseJointAllocations(ctx.db, [
      fee.id,
      standalone.id,
      unpriced.id,
    ]);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          expenseId: fee.id,
          principalExpenseId: null,
          productCategoryId: null,
          productCategoryRemainder: "unknown_allocation",
          sourceCents: 7n,
          attributedCents: 7n,
          projectId: projects[0]!.id,
          spendingCategoryId: null,
          basis: "default",
          incomplete: true,
        }),
        expect.objectContaining({
          expenseId: standalone.id,
          principalExpenseId: standalone.id,
          attributedCents: -2n,
          projectId: projects[1]!.id,
          spendingCategoryId: null,
        }),
        expect.objectContaining({
          expenseId: unpriced.id,
          productCategoryId: identity.category.entityId,
          productCategoryRemainder: null,
          principalExpenseId: unpriced.id,
          attributedCents: null,
          incomplete: true,
        }),
      ]),
    );
    expect(rows).toHaveLength(3);
    const where = eq(expense.id, unpriced.id);
    const unpricedGrid = await loadExpenseAnalysisPeriod(
      ctx.db,
      where,
      "productCategory",
      null,
    );
    expect(unpricedGrid.rows).toMatchObject([
      { key: identity.category.output.id, net: 0, unpricedCount: 1 },
    ]);
    expect(unpricedGrid.scope.unpricedCount).toBe(1);

    const map = await loadExpenseSpendingAllocations(ctx.db, [
      fee.id,
      standalone.id,
      unpriced.id,
    ]);
    expect(map.get(unpriced.id)).toEqual([
      expect.objectContaining({ amount: null, incomplete: true }),
    ]);
    expect(await loadExpenseJointAllocations(ctx.db, [])).toEqual([]);
    expect((await loadExpenseSpendingAllocations(ctx.db, [])).size).toBe(0);

    const pricedIdentity = await productFixture("priced");
    const priced = await line("Synthetic priced item", 100, "principal", {
      purchaseId: purchase.id,
      productId: pricedIdentity.product.entityId,
      projectId: projects[1]!.id,
      spendingCategoryId: categories[1]!.id,
    });
    const tax = await line("Synthetic mixed unpriced tax", 8, "tax", {
      purchaseId: purchase.id,
    });
    const mixed = await loadExpenseJointAllocations(ctx.db, [
      priced.id,
      unpriced.id,
      fee.id,
      tax.id,
    ]);
    expect(mixed.find((row) => row.expenseId === tax.id)).toMatchObject({
      principalExpenseId: priced.id,
      productCategoryId: null,
      productCategoryRemainder: "unknown_allocation",
      attributedCents: 800n,
      projectId: projects[1]!.id,
      spendingCategoryId: categories[1]!.id,
      trade: "other",
      costType: "materials",
      basis: "positive",
    });
    expect(
      mixed.reduce((sum, row) => sum + (row.attributedCents ?? 0n), 0n),
    ).toBe(10807n);
    const mixedWhere = eq(expense.purchaseId, purchase.id);
    const mixedGrid = await loadExpenseAnalysisPeriod(
      ctx.db,
      mixedWhere,
      "productCategory",
      null,
    );
    expect(mixedGrid.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key: pricedIdentity.category.output.id,
          net: 100,
        }),
        expect.objectContaining({
          key: identity.category.output.id,
          net: 0,
          unpricedCount: 1,
        }),
        expect.objectContaining({ key: "__unknown_allocation__", net: 8.07 }),
      ]),
    );
    expect(mixedGrid.scope.net).toBe(108.07);
  });
  it("gives adjustments on an order with no item line the order's own non-statement category", async () => {
    const { categories, vendor } = await fixture();
    const order = (spendingCategoryOrigin: "manual" | "source") =>
      createPurchaseEventRecord(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-09-20",
        spendingCategoryId: categories[0]!.id,
        spendingCategoryOrigin,
      });
    const chosen = await order("manual");
    const statement = await order("source");
    const refund = await line(
      "Synthetic refund-only credit",
      -5,
      "other_adjustment",
      {
        purchaseId: chosen.id,
      },
    );
    const shipping = await line("Synthetic return shipping", 1.25, "shipping", {
      purchaseId: chosen.id,
    });
    const sourced = await line(
      "Synthetic sourced credit",
      -3,
      "other_adjustment",
      {
        purchaseId: statement.id,
      },
    );
    const map = await loadExpenseSpendingAllocations(ctx.db, [
      refund.id,
      shipping.id,
      sourced.id,
    ]);
    for (const [id, amount] of [
      [refund.id, -5],
      [shipping.id, 1.25],
    ] as const)
      expect(map.get(id)).toEqual([
        expect.objectContaining({
          spendingCategoryId: categories[0]!.id,
          amount,
          basis: "default",
          incomplete: false,
        }),
      ]);
    const unresolved = await order("manual");
    await line("Synthetic unresolved line", 2, "unclassified", {
      purchaseId: unresolved.id,
    });
    const unresolvedFee = await line(
      "Synthetic unresolved-order fee",
      0.5,
      "fee",
      {
        purchaseId: unresolved.id,
      },
    );
    // The order's category applies, but an unresolved role keeps it incomplete.
    expect(
      (await loadExpenseSpendingAllocations(ctx.db, [unresolvedFee.id])).get(
        unresolvedFee.id,
      ),
    ).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[0]!.id,
        basis: "default",
        incomplete: true,
      }),
    ]);

    const identity = await productFixture("unresolved role");
    const principal = await line(
      "Synthetic known item beside unresolved role",
      100,
      "principal",
      {
        purchaseId: unresolved.id,
        productId: identity.product.entityId,
        spendingCategoryId: categories[0]!.id,
      },
    );
    const roleShares = await loadExpenseJointAllocations(ctx.db, [
      unresolvedFee.id,
    ]);
    expect(roleShares).toMatchObject([
      {
        principalExpenseId: principal.id,
        productCategoryId: null,
        productCategoryRemainder: "unknown_allocation",
        attributedCents: 50n,
        spendingCategoryId: categories[0]!.id,
        basis: "positive",
      },
    ]);
    const roleWhere = eq(expense.purchaseId, unresolved.id);
    const roleGrid = await loadExpenseAnalysisPeriod(
      ctx.db,
      roleWhere,
      "productCategory",
      null,
    );
    expect(roleGrid.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: identity.category.output.id, net: 100 }),
        expect.objectContaining({ key: "__unknown_allocation__", net: 0.5 }),
        expect.objectContaining({ key: "__unclassified__", net: 2 }),
      ]),
    );
    expect(roleGrid.scope.net).toBe(102.5);
    // A statement-sourced Purchase category is evidence, never an input.
    expect(map.get(sourced.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: null,
        amount: -3,
        basis: "default",
        incomplete: true,
      }),
    ]);
  });

  it("carries each principal's trade and cost type onto adjustment shares", async () => {
    const { projects, purchase } = await fixture();
    await line("Synthetic wire", 1, "principal", {
      purchaseId: purchase.id,
      projectId: projects[0]!.id,
      trade: "electrical",
      costType: "materials",
    });
    await line("Synthetic saw", 3, "principal", {
      purchaseId: purchase.id,
      projectId: projects[0]!.id,
      trade: "plumbing",
      costType: "tools",
    });
    const tax = await line("Synthetic tax", 0.04, "tax", {
      purchaseId: purchase.id,
      trade: null,
      costType: "services",
    });
    // A trade typed onto the adjustment keeps the whole charge, at its own
    // cost type, while its Project and category shares still split.
    const delivery = await line("Synthetic delivery", 0.08, "shipping", {
      purchaseId: purchase.id,
      trade: "logistics",
      costType: "services",
    });
    const rows = await loadExpenseJointAllocations(ctx.db, [
      tax.id,
      delivery.id,
    ]);
    const shares = (id: string) =>
      rows
        .filter((row) => row.expenseId === id)
        .map((row) => [row.trade, row.costType, row.attributedCents] as const)
        .sort(
          (a, b) =>
            String(a[0]).localeCompare(String(b[0])) ||
            String(a[1]).localeCompare(String(b[1])) ||
            ((a[2] ?? 0n) < (b[2] ?? 0n)
              ? -1
              : (a[2] ?? 0n) > (b[2] ?? 0n)
                ? 1
                : 0),
        );
    expect(shares(tax.id)).toEqual([
      ["electrical", "materials", 1n],
      ["plumbing", "tools", 3n],
    ]);
    expect(shares(delivery.id)).toEqual([
      ["logistics", "services", 2n],
      ["logistics", "services", 6n],
    ]);
  });

  // Regression: an award ticket's $0 fare left every tax and fee on the
  // booking without a category or Project share.
  it("splits adjustments evenly across priced $0 principals", async () => {
    const { projects, categories, vendor } = await fixture();
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    for (const index of [0, 1])
      await line(`Synthetic award fare ${index}`, 0, "principal", {
        purchaseId: purchase.id,
        projectId: projects[index]!.id,
        spendingCategoryId: categories[index]!.id,
      });
    const tax = await line("Synthetic award tax", 0.05, "tax", {
      purchaseId: purchase.id,
    });
    const rows = await loadExpenseJointAllocations(ctx.db, [tax.id]);
    expect(rows).toHaveLength(2);
    // Equal weights: 2¢ each, the leftover cent to the tie-break winner.
    expect(
      rows.map((row) => row.attributedCents).sort((a, b) => Number(a! - b!)),
    ).toEqual([2n, 3n]);
    const compareIds = (
      a: readonly [string | null, string | null],
      b: readonly [string | null, string | null],
    ) =>
      String(a[0]).localeCompare(String(b[0])) ||
      String(a[1]).localeCompare(String(b[1]));
    expect(
      rows
        .map((row) => [row.projectId, row.spendingCategoryId] as const)
        .sort(compareIds),
    ).toEqual(
      [0, 1]
        .map((index) => [projects[index]!.id, categories[index]!.id] as const)
        .sort(compareIds),
    );
    expect(
      rows.every((row) => !row.incomplete && !row.categoryIncomplete),
    ).toBe(true);
  });

  it("previews principal category changes in adjustment allocations without writes", async () => {
    const { projects, categories, purchase } = await fixture();
    const principal = await line("Synthetic preview item", 1, "principal", {
      purchaseId: purchase.id,
      projectId: projects[0]!.id,
      spendingCategoryId: categories[0]!.id,
    });
    const fee = await line("Synthetic preview fee", 0.01, "fee", {
      purchaseId: purchase.id,
    });
    const draft = {
      expenses: [{ id: principal.id, spendingCategoryId: categories[1]!.id }],
    };
    const rows = await loadExpenseJointAllocations(ctx.db, [fee.id], draft);
    expect(rows).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[1]!.id,
        attributedCents: 1n,
      }),
    ]);
    const stored = await loadExpenseSpendingAllocations(ctx.db, [fee.id]);
    expect(stored.get(fee.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[0]!.id,
        amount: 0.01,
      }),
    ]);
    const unchanged = await unwrapDb(ctx.db)
      .select({ categoryId: expense.spendingCategoryId })
      .from(expense)
      .where(eq(expense.id, principal.id));
    expect(unchanged[0]?.categoryId).toBe(categories[0]!.id);
  });

  it("counts Project facets from the selected category shares of a shared adjustment", async () => {
    const { projects, categories, purchase } = await fixture();
    for (const index of [0, 1])
      await line(`Synthetic facet item ${index}`, 1, "principal", {
        purchaseId: purchase.id,
        projectId: projects[index]!.id,
        spendingCategoryId: categories[index]!.id,
      });
    const fee = await line("Synthetic facet fee", 0.02, "fee", {
      purchaseId: purchase.id,
    });
    const facets = await loadExpenseFacetCounts(ctx.db, {
      filters: expenseFiltersSchema.parse({
        search: fee.name,
        purchaseId: purchase.shortcode,
        spendingCategoryId: categories[0]!.shortcode,
      }),
      facetIds: ["project"],
    });
    expect(facets.facets[0]?.options).toEqual([
      { value: "__any__", label: null, count: 1 },
      { value: "__none__", label: null, count: 0 },
      { value: projects[0]!.shortcode, label: projects[0]!.name, count: 1 },
    ]);
  });
  it("counts Project presence only among matching category shares", async () => {
    const { projects, categories, vendor } = await fixture();
    const purchase = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-20",
    });
    for (const index of [0, 1])
      await line(`Synthetic presence item ${index}`, 1, "principal", {
        purchaseId: purchase.id,
        projectId: index === 0 ? projects[0]!.id : null,
        spendingCategoryId: categories[index]!.id,
      });
    const fee = await line("Synthetic presence fee", 0.02, "fee", {
      purchaseId: purchase.id,
    });
    const facets = await loadExpenseFacetCounts(ctx.db, {
      filters: expenseFiltersSchema.parse({
        search: fee.name,
        purchaseId: purchase.shortcode,
        spendingCategoryId: categories[0]!.shortcode,
      }),
      facetIds: ["project"],
    });
    expect(
      facets.facets[0]?.options.filter(
        (option) => option.value === "__any__" || option.value === "__none__",
      ),
    ).toEqual([
      { value: "__any__", label: null, count: 1 },
      { value: "__none__", label: null, count: 0 },
    ]);
  });
  it("keeps principal classification completeness independent of Project and missing-price uncertainty", async () => {
    const { categories, purchase } = await fixture();
    const unpriced = await line(
      "Synthetic categorized unpriced item",
      null,
      "principal",
      {
        purchaseId: purchase.id,
        spendingCategoryId: categories[0]!.id,
      },
    );
    const initial = await loadExpenseSpendingAllocations(ctx.db, [unpriced.id]);
    expect(initial.get(unpriced.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[0]!.id,
        amount: null,
        incomplete: false,
      }),
    ]);
    expect(
      (await loadExpenseProjectAllocations(ctx.db, [unpriced.id]))[0]
        ?.incomplete,
    ).toBe(true);
    await line("Synthetic priced sibling", 1, "principal", {
      purchaseId: purchase.id,
      spendingCategoryId: categories[0]!.id,
    });
    const automatic = await line(
      "Synthetic automatic uncertain fee",
      0.01,
      "fee",
      { purchaseId: purchase.id },
    );
    const shared = await loadExpenseSpendingAllocations(ctx.db, [automatic.id]);
    expect(shared.get(automatic.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[0]!.id,
        amount: 0.01,
        incomplete: true,
      }),
    ]);
  });

  it("falls back to an eligible Vendor default for standalone adjustment-only Purchases", async () => {
    const { categories } = await fixture();
    const singleCatVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Synthetic studio ${crypto.randomUUID()}`,
      spendingProfile: "single_category",
      defaultSpendingCategoryId: categories[0]!.id,
    });
    const mixedVendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Synthetic megastore ${crypto.randomUUID()}`,
      spendingProfile: "mixed_retail",
      defaultSpendingCategoryId: categories[0]!.id,
    });
    const studioOrder = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: singleCatVendor.id,
      date: "2026-09-20",
    });
    const mixedOrder = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: mixedVendor.id,
      date: "2026-09-20",
    });
    const studioFee = await line("Synthetic late cancel fee", 20, "fee", {
      purchaseId: studioOrder.id,
    });
    const mixedFee = await line("Synthetic mixed shipping fee", 7, "shipping", {
      purchaseId: mixedOrder.id,
    });

    const live = await loadExpenseSpendingAllocations(ctx.db, [
      studioFee.id,
      mixedFee.id,
    ]);
    expect(live.get(studioFee.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[0]!.id,
        amount: 20,
        incomplete: false,
      }),
    ]);
    expect(live.get(mixedFee.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: null,
        amount: 7,
        incomplete: true,
      }),
    ]);

    // Prospective vendor drafts project onto standalone adjustment lines too.
    const drafted = await loadExpenseSpendingAllocations(
      ctx.db,
      [studioFee.id],
      {
        vendors: [
          {
            id: singleCatVendor.id,
            spendingProfile: "single_category",
            defaultSpendingCategoryId: categories[1]!.id,
          },
        ],
      },
    );
    expect(drafted.get(studioFee.id)).toEqual([
      expect.objectContaining({
        spendingCategoryId: categories[1]!.id,
        amount: 20,
        incomplete: false,
      }),
    ]);
  });
});
