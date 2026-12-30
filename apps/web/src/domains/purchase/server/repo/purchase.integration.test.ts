import { entityMergePreviewOut } from "@cubby/schemas/entity-connections";
import type {
  ExpenseShortcode,
  FinancialTransactionId,
  PurchaseId,
  PurchaseShortcode,
  VendorShortcode,
} from "@cubby/schemas/identifiers";
import { reconcilePurchase, splitExpenseInput } from "@cubby/schemas/purchase";
import type { RawExpenseOut } from "@cubby/schemas/work-raw-read";
import { and, eq, inArray, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { insertSettlementTransaction } from "tooling/test/settlement-fixtures";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { createExpense, readExpense } from "~/domains/expense/server/repo/crud";
import { updatePurchaseEventWhere } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import * as settlement from "~/domains/purchase-money/server/repo/settle-order-evidence";
import { loadSiblingVendorIds } from "~/domains/purchase-money/server/repo/sibling-vendors";
import { sourceOrderKey } from "~/domains/purchase-money/server/repo/source-order-key";
import {
  linkExpensesToPurchaseWorkflow,
  splitExpenseWorkflow,
} from "~/domains/purchase/server/operations/purchase.server";
import { foldChargeInto } from "~/domains/purchase/server/repo/purchase-fold";
import { updateVendorAccount } from "~/domains/vendor-account/server/repo/vendor-account";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { purchaseRepositoryReadSchema } from "~/entity/generated/entity-schema-bindings.purchase.gen";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import { getDb, withTransaction } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  auditLog,
  sourceOrderObservation,
  shopOrder,
  entityAttachment,
  expense,
  image,
  financialTransactionAllocation,
  purchase,
  vendorAccount,
} from "~/server/db/schema";
import { executeEntity } from "~/server/entity-kernel/execute";
import { listAuditLog } from "~/server/generic/audit-log/operations/audit-log.server";
import { purchaseChecks } from "~/server/generic/data-quality/repo/checks/purchase";
import { selectedListProjection } from "~/server/generic/list/repo/list-projection";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { loadOperationHandler } from "~/server/operation-runtime/operation-handlers.server";
import { captureBackgroundQueue } from "~/server/testing/background-queue";
import {
  makeExpenseInput,
  createProductFixture,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  deletePurchases,
  readPurchaseById,
  readPurchase,
  getPurchaseExpenses,
  mergePurchases,
  purchaseScaffold,
  splitExpense,
  updatePurchase,
  updatePurchases,
} from "./purchase";
import { purchaseProductsRelationAdapter } from "./purchase-products";
import { purchaseOperatorReport } from "./report-purchase-operator";

describe("purchase list totals", () => {
  const ctx = withTestDb();
  it.each([
    {
      name: "planned and unpriced",
      costs: [null, 25],
      planned: [false, true],
      counts: [1, 1],
    },
    { name: "only planned", costs: [25], planned: [true], counts: [0, 0] },
    {
      name: "genuine zero with unpriced",
      costs: [0, null, 25],
      planned: [false, false, true],
      counts: [2, 1],
    },
    {
      name: "genuine zero",
      costs: [0, null],
      planned: [false, true],
      counts: [1, 0],
    },
  ])(
    "reads incurred pricing counts for $name",
    async ({ name, costs, planned, counts }) => {
      const vendorId = await vendorShortcodeByName(
        ctx.db,
        "Incurred pricing fixture vendor",
      );
      const { output: row } = await createRepoEntity(ctx, "purchase", {
        vendorId,
        date: "2026-01-15",
        orderId: `INCURRED-${name}`,
      });
      for (const [index, cost] of costs.entries()) {
        await createRepoEntity(
          ctx,
          "expense",
          makeExpenseInput({
            name: `Synthetic line ${index}`,
            purchaseId: row.id,
            cost,
            future: planned[index],
          }),
        );
      }

      const result = await readPurchase(ctx.db, row.id);
      expect(result).toMatchObject({
        expenseCount: costs.length,
        unpricedExpenseCount: costs.filter((cost) => cost === null).length,
        incurredExpenseCount: counts[0],
        unpricedIncurredExpenseCount: counts[1],
        expenseTotal: 0,
      });
    },
  );
});

describe("purchase category projection", () => {
  const ctx = withTestDb();
  it("reads an assigned category without loading Vendor fields", async () => {
    const vendorId = await vendorShortcodeByName(
      ctx.db,
      "Base purchase vendor",
    );
    const category = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic list category",
    });
    const { output: created } = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2026-01-15",
      orderId: "BASE-001",
      spendingCategoryId: category.shortcode,
    });
    const page = await purchaseScaffold.read(ctx.db, {
      filters: { vendorId },
      sorts: [],
      pagination: { pageIndex: 0, pageSize: 10 },
      projection: selectedListProjection(purchaseRepositoryReadSchema, [
        "spendingCategoryId",
      ]),
      readIntent: "page",
    });
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      id: created.id,
      spendingCategoryId: category.shortcode,
    });
    expect(page.data[0]).not.toHaveProperty("vendorId");
    expect(page.data[0]).not.toHaveProperty("orderUrl");
  });
});

describe("purchase cancellation", () => {
  const ctx = withTestDb();
  it("records a reviewed cancellation only after complete offsets", async () => {
    const vendorId = await vendorShortcodeByName(
      ctx.db,
      "Cancellation fixture",
    );
    const { output: row } = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2026-01-15",
      statedTotal: 25,
    });
    const add = (name: string, cost: number) =>
      createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({ purchaseId: row.id, name, cost }),
      );
    const cancel = () =>
      updatePurchase(
        ctx.db,
        row.id,
        { statedTotal: 0, lifecycleDisposition: "cancelled" },
        ctx.actor,
      );
    const original = await add("Fare", 25);
    await expect(cancel()).rejects.toThrow(/matching signed offsets/);
    const offset = await add("Fare — cancelled", -25);
    await expect(cancel()).rejects.toThrow(/matching signed offsets/);
    const pair = (originalId: ExpenseShortcode, reversalId: ExpenseShortcode) =>
      updatePurchase(
        ctx.db,
        row.id,
        {
          statedTotal: 0,
          lifecycleDisposition: "cancelled",
          cancellationOffsets: [{ originalId, reversalId }],
        },
        ctx.actor,
      );
    await expect(pair(original.output.id, original.output.id)).rejects.toThrow(
      /distinct unpaired/,
    );
    expect(
      (await pair(original.output.id, offset.output.id)).output,
    ).toMatchObject({
      lifecycleDisposition: "cancelled",
      statedTotal: 0,
    });
    const id = await purchaseUuid(ctx.db, row.id);
    const integrity = async () =>
      (await purchaseChecks.evaluate(ctx.db, [id]))[0]!.checks
        .cancellation_integrity;
    expect(await integrity()).toBe("pass");
    // Simulate a damaged historical link. Signed spending still nets to zero.
    await getDb(ctx.db)
      .update(expense)
      .set({ offsetsExpenseId: null })
      .where(eq(expense.id, await expenseUuid(ctx.db, offset.output.id)));
    expect(await integrity()).toBe("gap");
    const report = await purchaseOperatorReport(ctx.db, row.id);
    expect(report.operator?.health).toBe("warning");
    expect(report.operator?.summary).toContain("Cancellation reversals");
  });
});

describe("purchase order evidence", () => {
  const ctx = withTestDb();
  it("distinguishes a receipt locator containing /order/ from an identified order", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic receipt merchant",
    });
    const row = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-01",
    });
    const observe = async (orderId: string | null) => {
      const orderLocator = "https://store.example/order/receipt";
      await getDb(ctx.db)
        .insert(sourceOrderObservation)
        .values({
          orderKey: sourceOrderKey({
            vendorId: vendor.id,
            orderId,
            orderLocator,
          }),
          purchaseId: row.id,
          vendorId: vendor.id,
          sourceKind: "vendor_export",
          sourceExternalKey: orderId ?? orderLocator,
          checksum: (orderId ? "a" : "b").repeat(64),
          contentFingerprint: (orderId ? "c" : "d").repeat(64),
          extraction: {
            status: "ready",
            candidate: {
              orderId,
              currency: "USD",
              merchant: vendor.name,
              orderedAt: "2026-09-01",
              printedGrandTotal: 10,
              lines: [
                { title: "Synthetic item", amount: 10, lineKind: "principal" },
              ],
              payments: [],
            },
          },
          productBindings: [],
        });
      return (await purchaseChecks.evaluate(ctx.db, [row.id]))[0]!.checks
        .order_id;
    };
    expect(await observe(null)).toBe("not_applicable");
    expect(await observe("SYN-1001")).toBe("gap");
  });
});

describe("purchase totals across pages", () => {
  const ctx = withTestDb();
  // Full-filter totals must include unloaded purchases and credits, without summing stated totals.
  it("sums live ledger rows across pages and respects the purchase filter", async () => {
    const vendorId = await vendorShortcodeByName(
      ctx.db,
      "Totals fixture vendor",
    );
    for (const [index, cost] of [80, -20].entries()) {
      const { output: row } = await createRepoEntity(ctx, "purchase", {
        vendorId,
        date: "2026-01-15",
        orderId: `TOTALS-${index}`,
        statedTotal: 999,
      });
      await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({
          name: `Totals expense ${index}`,
          purchaseId: row.id,
          cost,
        }),
      );
    }
    const otherVendor = await vendorShortcodeByName(
      ctx.db,
      "Other totals vendor",
    );
    const { output: otherPurchase } = await createRepoEntity(ctx, "purchase", {
      vendorId: otherVendor,
      date: "2026-01-15",
      orderId: "OTHER-TOTAL",
      statedTotal: 10,
    });
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Out-of-scope totals expense",
        purchaseId: otherPurchase.id,
        cost: 10,
      }),
    );
    const page = await purchaseScaffold.read(ctx.db, {
      filters: { vendorId },
      sorts: [],
      pagination: {
        pageIndex: 0,
        pageSize: 1,
      },
    });
    expect(page.data).toHaveLength(1);
    expect(page.count).toBe(2);
    expect(await purchaseScaffold.totals(ctx.db, { vendorId })).toEqual({
      expenseTotal: 60,
      expenseCount: 2,
    });
  });
});

describe("manual cancellation undo", () => {
  const ctx = withTestDb();

  async function fixture(statedTotal: number | null) {
    const vendorId = await vendorShortcodeByName(ctx.db, "Fare fixture");
    const { output: row } = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2026-01-15",
      statedTotal,
    });
    const id = await purchaseUuid(ctx.db, row.id);
    const add = async (name: string, cost: number) => {
      const { output } = await createRepoEntity(
        ctx,
        "expense",
        makeExpenseInput({ purchaseId: row.id, name, cost }),
      );
      return output.id;
    };
    const originalId = await add("Fare", 25);
    const reversalId = await add("Fare credit", -25);
    const cancel = async () => {
      await updatePurchase(
        ctx.db,
        row.id,
        {
          statedTotal: 0,
          lifecycleDisposition: "cancelled",
          cancellationOffsets: [{ originalId, reversalId }],
        },
        ctx.actor,
      );
      const { entries } = await listAuditLog(ctx.db, {
        entityKind: "purchase",
        entityId: row.id,
        limit: 20,
      });
      const entry = entries.find((item) => item.changes?.manualCancellation);
      if (!entry) throw new Error("Expected a manual cancellation receipt");
      return entry.entryKey;
    };
    const lines = () =>
      getDb(ctx.db)
        .select({
          id: expense.id,
          name: expense.name,
          cost: expense.cost,
          offsetsExpenseId: expense.offsetsExpenseId,
          deletedAt: expense.deletedAt,
        })
        .from(expense)
        .where(eq(expense.purchaseId, id))
        .orderBy(expense.id);
    return { row, id, add, cancel, lines, reversalId };
  }

  it("restores the stated total and keeps every line and pre-existing pair", async () => {
    const { row, add, cancel, lines } = await fixture(30);
    const feeId = await expenseUuid(ctx.db, await add("Fee", 5));
    const feeCreditId = await expenseUuid(ctx.db, await add("Fee credit", -5));
    await getDb(ctx.db)
      .update(expense)
      .set({ offsetsExpenseId: feeId })
      .where(eq(expense.id, feeCreditId));
    const originalLines = await lines();
    const entryKey = await cancel();
    const context = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const undo = () =>
      executeEntity(context, {
        entity: "purchase",
        action: "update",
        id: row.id,
        data: { undoCancellation: entryKey },
      });
    await expect(undo()).resolves.toMatchObject({
      appliedFields: ["undoCancellation"],
    });
    expect(await readPurchase(ctx.db, row.id)).toMatchObject({
      lifecycleDisposition: "active",
      statedTotal: 30,
    });
    expect(await lines()).toEqual(originalLines);
    await expect(undo()).rejects.toThrow(/no longer current/);
  });

  it("restores a missing stated total exactly", async () => {
    const { row, cancel } = await fixture(null);
    const undoCancellation = await cancel();
    const undone = await updatePurchase(
      ctx.db,
      row.id,
      { undoCancellation },
      ctx.actor,
    );
    expect(undone.output).toMatchObject({
      lifecycleDisposition: "active",
      statedTotal: null,
    });
  });

  it("holds the entire undo when a reversal changes", async () => {
    const { row, cancel, lines, reversalId } = await fixture(25);
    const undoCancellation = await cancel();
    // A changed printed name retains a complete signed pair but changes its evidence.
    await getDb(ctx.db)
      .update(expense)
      .set({ name: "Reviewed fare credit" })
      .where(eq(expense.id, await expenseUuid(ctx.db, reversalId)));
    const changed = await lines();
    await expect(
      updatePurchase(ctx.db, row.id, { undoCancellation }, ctx.actor),
    ).rejects.toThrow(/no longer current/);
    expect(await readPurchase(ctx.db, row.id)).toMatchObject({
      lifecycleDisposition: "cancelled",
      statedTotal: 0,
    });
    expect(await lines()).toEqual(changed);
  });

  it("holds the entire undo when a settlement was allocated", async () => {
    const { row, id, cancel, lines } = await fixture(25);
    const undoCancellation = await cancel();
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Fare fixture card",
      identity: { kind: "credit_card", network: "visa" },
      cardNumbers: [],
      sourceAliases: [],
      notes: null,
    });
    await insertSettlementTransaction(ctx.db, {
      accountId: account.id,
      purchaseId: id,
      kind: "purchase",
      status: "posted",
      amount: 25,
      transactionDate: "2026-01-15",
      postedDate: "2026-01-16",
      merchant: "Fare fixture",
      rawDescription: null,
      sourceCategory: null,
      notes: null,
    });
    const unchanged = await lines();
    await expect(
      updatePurchase(ctx.db, row.id, { undoCancellation }, ctx.actor),
    ).rejects.toThrow(/no longer current/);
    expect(await readPurchase(ctx.db, row.id)).toMatchObject({
      lifecycleDisposition: "cancelled",
      statedTotal: 0,
    });
    expect(await lines()).toEqual(unchanged);
  });
});

/**
 * `Purchase` is ONE vendor transaction. All money lives on `Expense`; a charge
 * only carries identity (`vendorId` + optional `orderId`), a date, documents,
 * and `statedTotal` — a reconciliation cue that is NEVER summed into spend.
 *
 * The load-bearing constraint under most of this file is the partial-unique
 * `(vendorId, orderId) WHERE orderId IS NOT NULL AND live` index: one order is
 * one charge, while many `(vendorId, null)` charges coexist.
 */

describe("purchase application workflows", () => {
  const ctx = withTestDb();
  it("preserves expense amounts and product links through link, split, and merge", async () => {
    const context = requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );
    const vendorId = await vendorShortcodeByName(ctx.db, "Workflow supplies");
    const { output: keep } = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2026-08-01",
      orderId: "WORKFLOW-KEEP",
    });
    const { output: source } = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2026-08-01",
      orderId: null,
    });
    const { output: original } = await createRepoEntity(ctx, "expense", {
      name: "Combined supplies",
      cost: 12,
      costType: "materials",
      trade: "other",
      date: "2026-08-01",
    });
    await linkExpensesToPurchaseWorkflow(context, {
      purchaseId: source.id,
      expenseIds: [original.id],
    });
    expect((await expenseByShortcode(ctx.db, original.id)).purchaseId).toBe(
      source.id,
    );
    const linkedAudit = await listAuditLog(ctx.db, {
      entityKind: "expense",
      entityId: original.id,
      limit: 20,
    });
    expect(
      linkedAudit.entries
        .filter(
          (entry) => entry.action === "update" && entry.changes?.purchaseId,
        )
        .map((entry) => entry.changes?.purchaseId),
    ).toEqual([{ from: null, to: source.id }]);
    const { items: parts } = await splitExpenseWorkflow(
      context,
      splitExpenseInput.parse({
        expenseId: original.id,
        parts: [
          {
            lineKind: "principal",
            name: "First supply",
            cost: 5,
            costType: "materials",
            trade: "other",
          },
          {
            lineKind: "principal",
            name: "Second supply",
            cost: 7,
            costType: "materials",
            trade: "other",
          },
        ],
      }),
    );
    expect(
      parts.map((part) => part.cost).sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([5, 7]);
    for (const part of parts) {
      const history = await listAuditLog(ctx.db, {
        entityKind: "expense",
        entityId: part.id,
        limit: 20,
      });
      const creations = history.entries.filter(
        (entry) => entry.action === "create",
      );
      expect(creations).toHaveLength(1);
      expect(creations[0]?.changes?.cost?.to).toBe(part.cost);
      expect(creations[0]?.changes?.supersedesExpense).toEqual({
        from: original.id,
        to: part.id,
      });
    }
    expect(await readExpense(ctx.db, original.id)).toBeNull();
    const item = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Workflow durable item" }),
      ctx.actor,
    );
    const products = (
      action: "attach" | "detach",
      purchaseId: PurchaseShortcode,
    ) =>
      executeEntity(context, {
        action,
        entity: "purchase",
        relation: "products",
        id: purchaseId,
        items: [{ id: item.id }],
      });
    const linkedProductIds = async (id: PurchaseShortcode) =>
      (
        await purchaseProductsRelationAdapter.listPage(ctx.db, id, {
          offset: 0,
          limit: 50,
        })
      ).items.map(({ productId }) => productId);
    expect(await products("attach", source.id)).toMatchObject({
      action: "attach",
      entity: "purchase",
      relation: "products",
    });
    expect(await linkedProductIds(source.id)).toEqual([item.id]);
    const merged = await executeEntity(context, {
      action: "merge",
      entity: "purchase",
      data: { keepId: keep.id, mergeIds: [source.id] },
    });
    expect(merged.action === "merge" && merged.item.id).toBe(keep.id);
    expect(await readPurchase(ctx.db, source.id)).toBeNull();
    for (const part of parts) {
      const saved = await expenseByShortcode(ctx.db, part.id);
      expect(saved.purchaseId).toBe(keep.id);
      expect(saved.cost).toBe(part.cost);
    }
    expect(await linkedProductIds(keep.id)).toEqual([item.id]);
    expect(await products("detach", keep.id)).toMatchObject({
      action: "detach",
      entity: "purchase",
      relation: "products",
    });
    expect(await linkedProductIds(keep.id)).toEqual([]);
  });
});

const fixtureUuid = async <Entity extends "purchase" | "expense">(
  db: Database,
  entity: Entity,
  shortcode: string,
) => {
  const id = await resolveLiveShortcode(db, shortcode, entity);
  if (!id)
    throw new Error(`test setup: ${entity} ${shortcode} did not resolve`);
  return id;
};

const purchaseUuid = (db: Database, shortcode: PurchaseShortcode) =>
  fixtureUuid(db, "purchase", shortcode);

const expenseUuid = (db: Database, shortcode: ExpenseShortcode) =>
  fixtureUuid(db, "expense", shortcode);

const vendorShortcodeByName = async (
  db: Database,
  name: string,
): Promise<VendorShortcode> => {
  const id = await findOrCreateVendor(db, name);
  return (await readVendorById(db, id)).id;
};

const expenseByShortcode = async (
  db: Database,
  shortcode: ExpenseShortcode,
): Promise<RawExpenseOut> => {
  const row = await readExpense(db, shortcode);
  if (!row) throw new Error(`test setup: expense ${shortcode} not found`);
  return row;
};

describe("purchase repository — implicit Expense ownership", () => {
  const ctx = withTestDb();

  it("converges simultaneous Expenses with equivalent printed IDs", async () => {
    const write = (orderId: string) =>
      createExpense(
        ctx.db,
        makeExpenseInput({
          name: "Synthetic receipt line",
          vendor: "Synthetic store",
          orderId,
          date: "2024-03-01",
        }),
        ctx.actor,
      );
    const [first, second] = await Promise.all([
      write("Order ID: SYN-101"),
      write("  syn-101  "),
    ]);
    expect(first.output.purchaseId).toBeTruthy();
    expect(second.output.purchaseId).toBe(first.output.purchaseId);
    const rows = await getDb(ctx.db)
      .select({ date: purchase.date })
      .from(purchase);
    expect(rows).toEqual([{ date: "2024-03-01" }]);
  });
});

describe("purchase repository — splitExpense", () => {
  const ctx = withTestDb();

  it("files the parts against the same charge without inventing a vendor stated total", async () => {
    const { output: project } = await createRepoEntity(ctx, "project", {
      name: "split project",
    });
    const product = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Combo Saw",
        brandId: await findOrCreateVendor(ctx.db, "test"),
      }),
      ctx.actor,
    );

    const { output: combo } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "combo kit",
        cost: 100,
        date: "2024-06-01",
        vendor: "Direct Tools Outlet",
        orderId: "DTO-SPLIT",
      }),
    );
    const chargeId = combo.purchaseId!;
    const chargeUuid = await purchaseUuid(ctx.db, chargeId);
    const comboUuid = await expenseUuid(ctx.db, combo.id);
    expect((await readPurchaseById(ctx.db, chargeUuid)).statedTotal).toBeNull();

    const { items: parts, priceAffectedProductIds } = await splitExpense(
      ctx.db,
      splitExpenseInput.parse({
        expenseId: combo.id,
        parts: [
          {
            lineKind: "principal",
            name: "saw portion",
            cost: 70,
            costType: "tools",
            trade: "cabinetry",
            projectId: project.id,
            productId: product.id,
          },
          {
            lineKind: "principal",
            name: "blade portion",
            cost: 30,
            costType: "materials",
            trade: "other",
          },
        ],
      }),
      ctx.actor,
    );

    expect(parts).toHaveLength(2);
    expect(priceAffectedProductIds).toEqual([]);
    for (const part of parts) {
      expect(part.purchaseId).toBe(chargeId);
      expect(part.vendor).toBe("Direct Tools Outlet");
      expect(part.orderId).toBe("DTO-SPLIT");
      expect(part.date).toBe("2024-06-01");
    }

    const saw = parts.find((p) => p.name === "saw portion");
    const blade = parts.find((p) => p.name === "blade portion");
    expect(saw).toMatchObject({
      cost: 70,
      costType: "tools",
      trade: "cabinetry",
      projectId: project.id,
      productId: product.id,
    });
    expect(blade).toMatchObject({
      cost: 30,
      costType: "materials",
      trade: "other",
      projectId: null,
      productId: null,
    });

    const [originalRow] = await getDb(ctx.db)
      .select({ deletedAt: expense.deletedAt })
      .from(expense)
      .where(eq(expense.id, comboUuid));
    expect(originalRow?.deletedAt).toBeInstanceOf(Date);
    const lines = await getPurchaseExpenses(ctx.db, chargeUuid);
    expect(lines.map((l) => l.id).sort()).toEqual(
      parts.map((p) => p.id).sort(),
    );

    const charge = await readPurchaseById(ctx.db, chargeUuid);
    expect(charge.statedTotal).toBeNull();
    expect(charge.expenseTotal).toBe(100);
    expect(reconcilePurchase(charge)).toBe("unknown");
  });

  it("refuses a split that would change the source amount", async () => {
    const { output: combo } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "mismatch source",
        cost: 100,
        vendor: "Mismatch Depot",
        orderId: "MM-1",
      }),
    );
    const chargeId = combo.purchaseId!;
    const chargeUuid = await purchaseUuid(ctx.db, chargeId);

    // Regression: replacing a ledger row must not silently lose fifteen dollars.
    await expect(
      splitExpense(
        ctx.db,
        splitExpenseInput.parse({
          expenseId: combo.id,
          parts: [
            {
              lineKind: "principal",
              name: "kept portion",
              cost: 60,
              costType: "materials",
              trade: "other",
            },
            {
              lineKind: "principal",
              name: "refunded portion",
              cost: 25,
              costType: "materials",
              trade: "other",
            },
          ],
        }),
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    const charge = await readPurchaseById(ctx.db, chargeUuid);
    expect(charge.statedTotal).toBeNull();
    const lines = await getPurchaseExpenses(ctx.db, chargeUuid);
    expect(lines.map(({ id, cost }) => ({ id, cost }))).toEqual([
      { id: combo.id, cost: 100 },
    ]);
    expect(charge.expenseTotal).toBe(100);
    expect(await readExpense(ctx.db, combo.id)).toMatchObject({
      cost: 100,
    });
  });
});

const attachDocumentRow = async (
  db: Database,
  purchaseIdUuid: PurchaseId,
  label: string,
) => {
  const img = await insertWithShortcode(db, "image", {
    key: `test-documents/${label}.pdf`,
    filename: `${label}.pdf`,
    contentType: "application/pdf",
    size: 100,
    status: "UPLOADED",
  });
  const join = await insertAndReturn(db, entityAttachment, {
    entityId: purchaseIdUuid,
    entityKind: "purchase",
    imageId: img.id,
  });
  return { image: img, imageId: img.id, joinId: join.id };
};

describe("purchase repository — mergePurchases", () => {
  const ctx = withTestDb();

  it("rechecks both original orders and rolls the fold back on a decision conflict", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic pair merchant",
    });
    const party = await createRepoEntity(ctx, "ledgerParty", {
      name: "Synthetic pair buyer",
      kind: "member",
    });
    const keeper = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.shortcode,
      notes: "kept",
    });
    const donor = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.shortcode,
      notes: "absorbed",
    });
    const db = getDb(ctx.db);
    const originals: { id: string; purchaseId: PurchaseId | null }[] = [];
    for (const [index, row] of [keeper, donor].entries()) {
      const [order] = await db
        .insert(sourceOrderObservation)
        .values({
          orderKey: vendor.id + "/synthetic/" + index,
          purchaseId: row.entityId,
          vendorId: vendor.id,
          ledgerPartyId: party.entityId,
          sourceKind: "vendor_export",
          sourceExternalKey: "pair-" + index,
          checksum: String(index).repeat(64),
          contentFingerprint: String(index + 2).repeat(64),
          extraction: {
            status: "ready",
            candidate: {
              orderId: null,
              currency: "USD",
              merchant: "Synthetic pair merchant",
              orderedAt: "2026-09-01",
              printedGrandTotal: 10,
              lines: [
                {
                  title: "Synthetic item",
                  amount: 10,
                  costType: "services",
                  lineKind: "principal",
                },
              ],
              payments: [],
            },
          },
          productBindings: [],
        })
        .returning({
          id: sourceOrderObservation.id,
          purchaseId: sourceOrderObservation.purchaseId,
        });
      originals.push(order!);
    }
    const seen: string[] = [];
    const spy = vi
      .spyOn(settlement, "settleOrderEvidence")
      .mockImplementation(async (_, orders) => {
        seen.push(...orders.map((x) => x.id));
        return [
          {
            scope: { kind: "purchaseEvent", key: "synthetic" },
            observationId: originals[1]!.id,
            purchaseId: keeper.entityId,
            status: "waiting",
            gaps: [],
            result: {
              kind: "conflict",
              observationId: originals[1]!.id,
              reason: "synthetic conflict",
            },
          },
        ];
      });
    try {
      await expect(
        mergePurchases(
          ctx.db,
          {
            keepId: keeper.output.id,
            mergeIds: [donor.output.id],
            sameOrder: true,
          },
          ctx.actor,
        ),
      ).rejects.toThrow(/did not reconcile/);
      expect(seen.sort()).toEqual(originals.map((x) => x.id).sort());
      expect((await readPurchaseById(ctx.db, keeper.entityId)).notes).toBe(
        "kept",
      );
      expect((await readPurchaseById(ctx.db, donor.entityId)).notes).toBe(
        "absorbed",
      );
      expect(
        await db
          .select({
            id: sourceOrderObservation.id,
            purchaseId: sourceOrderObservation.purchaseId,
          })
          .from(sourceOrderObservation)
          .orderBy(sourceOrderObservation.id),
      ).toEqual(
        originals.toSorted((left, right) => left.id.localeCompare(right.id)),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("preserves research committed while an implicit Purchase fold waits", async () => {
    const vendorId = await vendorShortcodeByName(
      ctx.db,
      "Synthetic fold vendor",
    );
    const keeper = await createRepoEntity(ctx, "purchase", {
      vendorId,
      notes: "Keeper research",
    });
    const donor = await createRepoEntity(ctx, "purchase", {
      vendorId,
      notes: "Donor research",
    });
    const locked = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const editing = getDb(ctx.db).transaction(async (tx) => {
      await acquireMoneyLock(tx);
      await tx
        .select({ id: purchase.id })
        .from(purchase)
        .where(eq(purchase.id, keeper.entityId))
        .for("update");
      const result = await tx.execute(
        sql`SELECT pg_backend_pid() AS pid`,
        "objects",
      );
      locked.resolve(z.object({ pid: z.number() }).parse(result[0]).pid);
      await release.promise;
      await updatePurchaseEventWhere(
        tx,
        "purchase",
        { notes: sql`${purchase.notes} || E'\nConcurrent research'` },
        eq(purchase.id, keeper.entityId),
      );
    });
    // Reject readiness when the editor fails before acquiring the lock.
    void editing.catch(locked.reject);
    let folding: Promise<unknown> | undefined;
    try {
      const pid = await locked.promise;
      folding = withTransaction(ctx.db, (tx) =>
        foldChargeInto(tx, donor.entityId, keeper.entityId, ctx.actor),
      );
      // Observe rejection while the independent blocking probe is in flight.
      void folding.catch(() => {});
      await expect
        .poll(async () => {
          const result = await getDb(ctx.db).execute(
            sql`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`,
            "objects",
          );
          return z.object({ waiting: z.boolean() }).parse(result[0]).waiting;
        })
        .toBe(true);
    } finally {
      release.resolve();
      // Preserve a readiness or blocking-probe failure, while still joining
      // every transaction before the test database is torn down.
      await Promise.allSettled([editing, folding]);
    }
    await editing;
    await folding;
    const [saved] = await getDb(ctx.db)
      .select({ notes: purchase.notes })
      .from(purchase)
      .where(eq(purchase.id, keeper.entityId));
    expect(saved?.notes).toBe(
      "Keeper research\nConcurrent research\n\nDonor research",
    );
  });

  it("preserves both notes in requested donor order without exact duplicates", async () => {
    const vendorId = await vendorShortcodeByName(
      ctx.db,
      "Synthetic research vendor",
    );
    const rows = [];
    for (const notes of [
      "  Keeper research\n",
      "First donor research  ",
      "Second donor research",
      "First donor research  ",
    ]) {
      rows.push(
        (
          await createRepoEntity(ctx, "purchase", {
            vendorId,
            date: "2026-01-01",
            notes,
          })
        ).output,
      );
    }
    const [keeper, first, second, duplicate] = rows;
    const result = await mergePurchases(
      ctx.db,
      {
        keepId: keeper!.id,
        mergeIds: [second!.id, first!.id, duplicate!.id],
      },
      ctx.actor,
    );
    expect(result.purchase.notes).toBe(
      "  Keeper research\n\n\nSecond donor research\n\nFirst donor research  ",
    );
  });

  it("preserves a vendor account across folds and refuses a conflicting Shop owner", async () => {
    const vendorId = await vendorShortcodeByName(ctx.db, "Synthetic retailer");
    const a = await createRepoEntity(ctx, "ledgerParty", {
      name: "First buyer",
      kind: "member",
    });
    const b = await createRepoEntity(ctx, "ledgerParty", {
      name: "Second buyer",
      kind: "member",
    });
    const account = await createRepoEntity(ctx, "vendorAccount", {
      vendorId,
      ledgerPartyId: a.output.id,
    });
    const keeper = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2026-02-01",
    });
    const donor = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2026-02-01",
      vendorAccountId: account.output.id,
    });
    const fold = () =>
      mergePurchases(
        ctx.db,
        { keepId: keeper.output.id, mergeIds: [donor.output.id] },
        ctx.actor,
      );
    const mirror = await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: b.entityId,
      shopOrderId: "synthetic-shop-owner",
      source: "email",
      displayName: "Synthetic",
      rawPayload: {},
      linkedPurchaseId: donor.entityId,
    });
    await expect(fold()).rejects.toThrow(/Shop owner/);
    await getDb(ctx.db)
      .update(shopOrder)
      .set({ ledgerPartyId: a.entityId })
      .where(eq(shopOrder.id, mirror.id));
    expect((await fold()).purchase.vendorAccountId).toBe(account.output.id);
  });
  it("re-points expenses, moves documents, and soft-deletes the loser", async () => {
    const vendorId = await vendorShortcodeByName(ctx.db, "Merge Vendor");
    const { output: keeper } = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2024-01-01",
    });
    const { output: loser } = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2024-01-02",
    });

    const { output: keeperLine } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "keeper line",
        cost: 10,
        purchaseId: keeper.id,
      }),
    );
    const { output: loserLine } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "loser line",
        cost: 20,
        purchaseId: loser.id,
      }),
    );
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic buyer",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const mirror = await insertWithShortcode(ctx.db, "shopOrder", {
      ledgerPartyId: party.id,
      shopOrderId: "synthetic-fold",
      source: "email",
      displayName: "Synthetic fold",
      rawPayload: { retained: "source" },
      linkedPurchaseId: await purchaseUuid(ctx.db, loser.id),
    });
    const loserDoc = await attachDocumentRow(
      ctx.db,
      await purchaseUuid(ctx.db, loser.id),
      "loser-invoice",
    );

    const queue = captureBackgroundQueue();
    const merged = await mergePurchases(
      ctx.db,
      { keepId: keeper.id, mergeIds: [loser.id] },
      ctx.actor,
    ).finally(() => queue.restore());
    expect(merged.purchase.id).toBe(keeper.id);
    const keeperUuid = await purchaseUuid(ctx.db, keeper.id);
    expect(queue.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "field_fill",
          entity: "purchase",
          recordId: keeperUuid,
        }),
        expect.objectContaining({
          kind: "field_fill",
          entity: "expense",
          recordId: await expenseUuid(ctx.db, loserLine.id),
        }),
      ]),
    );

    const [savedMirror] = await getDb(ctx.db)
      .select()
      .from(shopOrder)
      .where(eq(shopOrder.id, mirror.id));
    expect(savedMirror).toMatchObject({
      linkedPurchaseId: keeperUuid,
      rawPayload: mirror.rawPayload,
    });
    const lines = await getPurchaseExpenses(ctx.db, keeperUuid);
    expect(lines.map((l) => l.id).sort()).toEqual(
      [keeperLine.id, loserLine.id].sort(),
    );

    // Documents follow their charge: a new join row against the keeper, and the
    // loser's own row tombstoned in the same transaction.
    const keeperDocs = await getDb(ctx.db)
      .select()
      .from(entityAttachment)
      .where(
        and(
          eq(entityAttachment.entityId, keeperUuid),
          eq(entityAttachment.imageId, loserDoc.imageId),
        ),
      );
    expect(keeperDocs).toHaveLength(1);
    expect(keeperDocs[0]?.deletedAt).toBeNull();

    const [oldJoin] = await getDb(ctx.db)
      .select({ deletedAt: entityAttachment.deletedAt })
      .from(entityAttachment)
      .where(eq(entityAttachment.id, loserDoc.joinId));
    expect(oldJoin?.deletedAt).toBeInstanceOf(Date);

    // The loser is gone even at the public boundary: a soft-deleted shortcode
    // resolves to nothing rather than throwing a uuid-keyed NOT_FOUND.
    expect(await readPurchase(ctx.db, loser.id)).toBeNull();

    expect(merged.purchase.expenseCount).toBe(2);
    expect(merged.purchase.expenseTotal).toBe(30);
  });

  it("previews settlement movement and audits each absorbed purchase once", async () => {
    const vendorId = await vendorShortcodeByName(ctx.db, "Settlement Merge");
    const createCharge = (date: string) =>
      createRepoEntity(ctx, "purchase", { vendorId, date });
    const { output: keeper, entityId: keeperId } =
      await createCharge("2024-02-01");
    const { output: loserA } = await createCharge("2024-02-02");
    const { output: loserB } = await createCharge("2024-02-03");
    const loserIds = await Promise.all(
      [loserA.id, loserB.id].map((id) => purchaseUuid(ctx.db, id)),
    );
    const account = await insertWithShortcode(ctx.db, "financialAccount", {
      name: "Settlement Merge Card",
      identity: {
        kind: "credit_card",

        network: "visa",
      },
      cardNumbers: [
        {
          last4: "4242",
          kind: "primary",
          validFrom: null,
          validTo: null,
          note: null,
        },
      ],

      sourceAliases: [],
      notes: null,
    });
    const transactions: FinancialTransactionId[] = [];
    for (const [index, purchaseId] of loserIds.entries()) {
      const transaction = await insertSettlementTransaction(ctx.db, {
        accountId: account.id,
        purchaseId,
        kind: "purchase",
        status: "posted",
        amount: index + 1,
        transactionDate: `2024-02-0${index + 2}`,
        postedDate: `2024-02-0${index + 3}`,
        merchant: "Settlement Merge",
        rawDescription: null,
        sourceCategory: null,
        notes: null,
      });
      transactions.push(transaction.id);
    }
    const allocations = () =>
      getDb(ctx.db)
        .select({
          id: financialTransactionAllocation.id,
          transactionId: financialTransactionAllocation.transactionId,
          purchaseId: financialTransactionAllocation.purchaseId,
          amountMinor: financialTransactionAllocation.amountMinor,
          deletedAt: financialTransactionAllocation.deletedAt,
        })
        .from(financialTransactionAllocation)
        .where(
          inArray(financialTransactionAllocation.transactionId, transactions),
        )
        .orderBy(financialTransactionAllocation.amountMinor);
    const before = await allocations();
    expect(before).toEqual(
      loserIds.map((purchaseId, index) => ({
        id: expect.any(String),
        purchaseId,
        transactionId: transactions[index],
        amountMinor: BigInt((index + 1) * 100),
        deletedAt: null,
      })),
    );

    const previewMerge = await loadOperationHandler("entity.mergePreview");
    const preview = await previewMerge({
      data: {
        entity: "purchase",
        ids: [keeper.id, loserA.id, loserB.id],
        keepId: keeper.id,
      },
      request: {
        headers: new Headers(),
        signal: new AbortController().signal,
        principal: {
          ...systemPrincipal(
            requireActor(
              createTestRequestContext(ctx.db, {
                auth: { userId: ctx.actor.userId },
              }),
            ),
          ),
          channel: "browser",
          credential: "cookie",
        },
      },
    });
    if (!preview.ok) throw new Error(JSON.stringify(preview.error));
    const { candidates } = entityMergePreviewOut.parse(preview.data);
    for (const loser of [loserA, loserB]) {
      expect(
        candidates.find((candidate) => candidate.id === loser.id)?.connections,
      ).toContainEqual(
        expect.objectContaining({
          edgeKey: "FinancialTransactionAllocation.purchaseId",
          disposition: expect.objectContaining({
            code: "move-and-sum-amounts-then-soft-delete-source",
            effect: "move-dedupe",
          }),
        }),
      );
    }
    expect(await allocations()).toEqual(before);

    await mergePurchases(
      ctx.db,
      { keepId: keeper.id, mergeIds: [loserA.id, loserB.id] },
      ctx.actor,
    );
    expect(await allocations()).toEqual(
      before.map((slice) => ({ ...slice, purchaseId: keeperId })),
    );
    for (const loserId of loserIds) {
      const deleteAudits = await getDb(ctx.db)
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(
          and(
            eq(auditLog.entityKind, "purchase"),
            eq(auditLog.entityId, loserId),
            eq(auditLog.action, "delete"),
          ),
        );
      expect(deleteAudits).toHaveLength(1);
    }
  });
});

/**
 * `updatePurchase` is the one writer that can move BOTH halves of the
 * partial-unique `(vendorId, orderId)` key, so it is the one that can collide
 * with an existing charge. It pre-checks with a SELECT rather than letting 23505
 * surface as an untyped 500 — a failed statement would also poison the
 * transaction.
 */
describe("purchase repository — updatePurchase collision + liveness guards", () => {
  const ctx = withTestDb();

  it("raises PURCHASE_MERGE_ORDER_COLLISION when the target (vendor, orderId) slot is taken", async () => {
    const toolNirvana = await vendorShortcodeByName(ctx.db, "Tool Nirvana");
    const homeDepot = await vendorShortcodeByName(ctx.db, "Home Depot");
    // Order ids are only unique PER VENDOR, so "#11325" legitimately exists at
    // both retailers — which is exactly how a vendor move can collide.
    const { output: held } = await createRepoEntity(ctx, "purchase", {
      date: "2024-01-15",
      vendorId: homeDepot,
      orderId: "#11325",
    });
    const { output: moving } = await createRepoEntity(ctx, "purchase", {
      date: "2024-01-15",
      vendorId: toolNirvana,
      orderId: "#11325",
    });

    await expect(
      updatePurchase(ctx.db, moving.id, { vendorId: homeDepot }, ctx.actor),
    ).rejects.toMatchObject({
      reason: "PURCHASE_MERGE_ORDER_COLLISION",
    });
    expect(
      (await readPurchaseById(ctx.db, await purchaseUuid(ctx.db, moving.id)))
        .vendorId,
    ).toBe(toolNirvana);

    const { output: sibling } = await createRepoEntity(ctx, "purchase", {
      date: "2024-01-15",
      vendorId: homeDepot,
      orderId: "WN-1",
    });
    await expect(
      updatePurchase(ctx.db, sibling.id, { orderId: "#11325" }, ctx.actor),
    ).rejects.toMatchObject({
      reason: "PURCHASE_MERGE_ORDER_COLLISION",
    });
    expect(
      (await readPurchaseById(ctx.db, await purchaseUuid(ctx.db, held.id)))
        .orderId,
    ).toBe("#11325");
    expect(
      (await readPurchaseById(ctx.db, await purchaseUuid(ctx.db, sibling.id)))
        .orderId,
    ).toBe("WN-1");

    const { output: moved } = await updatePurchase(
      ctx.db,
      moving.id,
      { orderId: "TN-99" },
      ctx.actor,
    );
    expect(moved.orderId).toBe("TN-99");
  });
});

describe("purchase repository — deletion cascades", () => {
  const ctx = withTestDb();

  it("deletes an empty Purchase and its documents without detaching money", async () => {
    const vendorId = await vendorShortcodeByName(ctx.db, "Empty Delete Vendor");
    const { output: emptyPurchase } = await createRepoEntity(ctx, "purchase", {
      vendorId,
      date: "2024-01-15",
      orderId: "EMPTY-DELETE-1",
    });
    const purchaseId = await purchaseUuid(ctx.db, emptyPurchase.id);
    const { image: document, joinId } = await attachDocumentRow(
      ctx.db,
      purchaseId,
      "empty-delete",
    );

    await expect(
      deletePurchases(ctx.db, [emptyPurchase.id], ctx.actor),
    ).resolves.toMatchObject({
      // Nothing else referenced the document, so the delete reaps it and hands
      // back the R2 key for the router to drop after the commit.
      detachedImageKeys: [document.key],
    });
    await expect(readPurchase(ctx.db, emptyPurchase.id)).resolves.toBeNull();

    // The cascade soft-deletes the join row, then the reap hard-deletes it with
    // the file — a tombstone pointing at a deleted `Image` would strand the FK.
    expect(
      await getDb(ctx.db)
        .select()
        .from(entityAttachment)
        .where(eq(entityAttachment.id, joinId)),
    ).toHaveLength(0);
    expect(
      await getDb(ctx.db).select().from(image).where(eq(image.id, document.id)),
    ).toHaveLength(0);

    const auditRows = await getDb(ctx.db)
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.entityKind, "purchase"),
          eq(auditLog.entityId, purchaseId),
          eq(auditLog.action, "delete"),
        ),
      );
    expect(auditRows).toHaveLength(1);
  });

  it("blocks deleting a Purchase while live expenses remain attached", async () => {
    const { output: line } = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "surviving spend",
        cost: 250,
        vendor: "Delete Me Vendor",
        orderId: "DEL-1",
      }),
    );
    const chargeId = line.purchaseId!;
    const chargeUuid = await purchaseUuid(ctx.db, chargeId);

    const { joinId } = await attachDocumentRow(
      ctx.db,
      chargeUuid,
      "deleted-charge",
    );

    await expect(
      deletePurchases(ctx.db, [chargeId], ctx.actor),
    ).rejects.toMatchObject({ reason: "ENTITY_DELETE_BLOCKED" });

    // Neither the purchase, its expense, nor its attachment was modified.
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(purchase)
          .where(eq(purchase.id, chargeUuid))
      )[0]?.deletedAt,
    ).toBeNull();
    const after = await expenseByShortcode(ctx.db, line.id);
    expect(after.cost).toBe(250);
    expect(after.purchaseId).toBe(chargeId);
    const [joinRow] = await getDb(ctx.db)
      .select({ deletedAt: entityAttachment.deletedAt })
      .from(entityAttachment)
      .where(eq(entityAttachment.id, joinId));
    expect(joinRow?.deletedAt).toBeNull();
  });

  it("rejects setting or keeping a VendorAccount belonging to a different Vendor", async () => {
    const member = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic Account Owner",
      kind: "member",
    });
    const vendorA = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Retailer Alpha",
    });
    const vendorB = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Retailer Beta",
    });
    const accountA = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendorA.id,
      ledgerPartyId: member.id,
    });
    const accountB = await insertWithShortcode(ctx.db, "vendorAccount", {
      vendorId: vendorB.id,
      ledgerPartyId: member.id,
    });

    await expect(
      createRepoEntity(ctx, "purchase", {
        vendorId: vendorA.shortcode,
        vendorAccountId: accountB.shortcode,
        date: "2026-08-01",
      }),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    const created = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorA.shortcode,
      vendorAccountId: accountA.shortcode,
      date: "2026-08-01",
    });

    // Changing vendorId while keeping old vendorAccountId is rejected.
    await expect(
      updatePurchase(
        ctx.db,
        created.output.id,
        { vendorId: vendorB.shortcode },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Setting a mismatched vendorAccountId directly (single or batch) is rejected.
    await expect(
      updatePurchase(
        ctx.db,
        created.output.id,
        { vendorAccountId: accountB.shortcode },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    await expect(
      updatePurchases(
        ctx.db,
        [
          {
            id: created.output.id,
            data: { vendorAccountId: accountB.shortcode },
          },
        ],
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Moving vendorId together with the matching vendorAccountId succeeds.
    const moved = await updatePurchase(
      ctx.db,
      created.output.id,
      { vendorId: vendorB.shortcode, vendorAccountId: accountB.shortcode },
      ctx.actor,
    );
    expect(moved.output.vendorId).toBe(vendorB.shortcode);
    expect(moved.output.vendorAccountId).toBe(accountB.shortcode);

    // Moving vendorId while clearing vendorAccountId to null also succeeds.
    const cleared = await updatePurchase(
      ctx.db,
      created.output.id,
      { vendorId: vendorA.shortcode, vendorAccountId: null },
      ctx.actor,
    );
    expect(cleared.output.vendorId).toBe(vendorA.shortcode);
    expect(cleared.output.vendorAccountId).toBeNull();

    // Mirror guard (P2 #6): updateVendorAccount refuses changing vendorId while a live Purchase references it.
    await updatePurchase(
      ctx.db,
      created.output.id,
      { vendorId: vendorA.shortcode, vendorAccountId: accountA.shortcode },
      ctx.actor,
    );
    await expect(
      updateVendorAccount(
        ctx.db,
        accountA.shortcode,
        { vendorId: vendorB.shortcode },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });

    // Once detached from live Purchases, updating VendorAccount.vendorId succeeds.
    const vendorC = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Retailer Gamma",
    });
    await updatePurchase(
      ctx.db,
      created.output.id,
      { vendorAccountId: null },
      ctx.actor,
    );
    await updateVendorAccount(
      ctx.db,
      accountA.shortcode,
      { vendorId: vendorC.shortcode },
      ctx.actor,
    );
    const [reparented] = await getDb(ctx.db)
      .select({ vendorId: vendorAccount.vendorId })
      .from(vendorAccount)
      .where(eq(vendorAccount.id, accountA.id));
    expect(reparented?.vendorId).toBe(vendorC.id);
  });

  it("excludes brand-only Vendors sharing a sibling retailer domain in loadSiblingVendorIds", async () => {
    const syntheticSiblingGroups = [
      ["alpha-mart.example", "alpha-fresh.example"],
    ] as const;
    const parentRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Parent Marketplace",
      website: "https://www.alpha-mart.example",
    });
    const siblingRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Sibling Grocer",
      website: "https://www.alpha-fresh.example",
    });
    const brandOnly = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Private Label Brand",
      website: "https://www.alpha-fresh.example",
    });
    const unbookedRetailer = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic Unbooked Grocer",
      website: "https://www.alpha-fresh.example",
    });
    await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Branded Pantry Item",
      brandId: brandOnly.id,
    });
    await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Unbooked Grocer Branded Item",
      brandId: unbookedRetailer.id,
    });
    await getDb(ctx.db)
      .insert(sourceOrderObservation)
      .values({
        sourceKind: "mail_message",
        sourceExternalKey: "gmail:unbooked-sibling:1",
        orderKey: `order:${unbookedRetailer.id}:SYN-UNBOOKED-1`,
        vendorId: unbookedRetailer.id,
        checksum: "a".repeat(64),
        contentFingerprint: "a".repeat(64),
        extraction: {
          status: "unreadable",
          detail: "synthetic unbooked observation",
        },
        productBindings: [],
      });

    const siblings = await loadSiblingVendorIds(ctx.db, parentRetailer.id, {
      siblingDomainGroups: syntheticSiblingGroups,
    });
    expect(siblings).toEqual([siblingRetailer.id, unbookedRetailer.id].sort());
  });
});
