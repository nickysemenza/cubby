import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  parseShortcodeFor,
  type ProductCategoryId,
} from "@cubby/schemas/identifiers";
import { productCategoryFeature } from "@cubby/schemas/product-category-fields";
import { expenseChargeContextOut } from "@cubby/schemas/project";
import { purchaseUpdateData } from "@cubby/schemas/purchase";
import { nullableWholeCentToMinor } from "@cubby/schemas/values/money";
import { eq, asc, sql } from "drizzle-orm";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { expenseHandlers } from "~/domains/expense/server/operations/expense.server";
import { readExpense, updateExpense } from "~/domains/expense/server/repo/crud";
import { resolveDraftExpenseFields } from "~/domains/expense/server/repo/expense-inheritance";
import { expenseScaffold } from "~/domains/expense/server/repo/lookup";
import {
  createPurchaseEventRecord,
  updatePurchaseEventWhere,
} from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { purchaseHandlers } from "~/domains/purchase/server/operations/purchase.server";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { purchase, expense, project } from "~/server/db/schema";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { explainField } from "~/server/generic/field-explanation/operations/field-explanation.server";
import { systemPrincipal } from "~/server/http/authenticate";
import { insertEntityFixtures } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import {
  deletePurchases,
  readPurchaseById,
  mergePurchases,
  updatePurchase,
} from "./purchase";

const fixtureDate = "2026-09-20";
describe("purchase inheritance lifecycle", () => {
  const ctx = withTestDb();
  it.each([
    {
      draft: { lineKind: "principal" as const },
      projectMode: "inherit",
      tradeMode: "inherit",
      tradeValue: null,
    },
    {
      draft: { lineKind: "principal" as const, trade: "electrical" as const },
      projectMode: "inherit",
      tradeMode: "explicit",
      tradeValue: "electrical",
    },
    {
      draft: {
        lineKind: "unclassified" as const,
        trade: "electrical" as const,
      },
      projectMode: "none",
      tradeMode: "none",
      tradeValue: null,
    },
    {
      draft: { lineKind: "tax" as const, costType: "services" as const },
      projectMode: "allocated",
      tradeMode: "allocated",
      tradeValue: null,
    },
    {
      draft: { lineKind: "shipping" as const, trade: "logistics" as const },
      projectMode: "allocated",
      tradeMode: "explicit",
      tradeValue: "logistics",
    },
    {
      draft: { name: "Sales tax", lineKind: "auto" as const },
      projectMode: "none",
      tradeMode: "none",
      tradeValue: null,
    },
  ])(
    "preserves resolution and provenance for unlinked drafts: $draft",
    async ({ draft, projectMode, tradeMode, tradeValue }) => {
      const result = await resolveDraftExpenseFields(ctx.db, draft);
      expect(result).toMatchObject({
        projectId: {
          mode: projectMode,
          value: null,
          fallbackValue: null,
          canReset: false,
        },
        trade: { mode: tradeMode, value: tradeValue, fallbackValue: null },
      });
      expect(result.costType?.storedValue).toBe(
        draft.lineKind === "tax" ? "services" : undefined,
      );
    },
  );

  const fixture = async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Inheritance fixture vendor",
    });
    const first = await insertWithShortcode(ctx.db, "project", {
      name: "First fixture project",
      defaultTrade: "building",
    });
    const second = await insertWithShortcode(ctx.db, "project", {
      name: "Second fixture project",
      defaultTrade: "plumbing",
    });
    const source = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: fixtureDate,
      defaultProjectId: first.id,
    });
    const keeper = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: fixtureDate,
      defaultProjectId: second.id,
    });
    const item = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Inherited fixture item",
      date: fixtureDate,
      cost: 1000n,
      costType: "materials",
      lineKind: "principal",
      trade: null,
      purchaseId: source.id,
    });
    return { first, second, source, keeper, item };
  };

  it("updates inheriting reads live and refuses a source change that loses required trade", async () => {
    const { source, second, item } = await fixture();
    const code = parseShortcodeFor("expense", item.shortcode);
    expect(await readExpense(ctx.db, code)).toMatchObject({
      trade: "building",
      fieldResolutions: { projectId: { mode: "inherit", storedValue: null } },
    });
    await updatePurchase(
      ctx.db,
      parseShortcodeFor("purchase", source.shortcode),
      purchaseUpdateData.parse({ defaultProjectId: second.shortcode }),
      ctx.actor,
    );
    expect(await readExpense(ctx.db, code)).toMatchObject({
      projectId: second.shortcode,
      trade: "plumbing",
    });
    await expect(
      updatePurchase(
        ctx.db,
        parseShortcodeFor("purchase", source.shortcode),
        purchaseUpdateData.parse({ defaultProjectId: null }),
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    expect(await readExpense(ctx.db, code)).toMatchObject({
      projectId: second.shortcode,
      trade: "plumbing",
    });
  });

  it("reads the effective spending category on detail and lists while preserving override and reset intent", async () => {
    const { source, item } = await fixture();
    const inherited = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Inherited fixture category",
    });
    const override = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Explicit fixture category",
    });
    await updatePurchase(
      ctx.db,
      source.shortcode,
      { spendingCategoryId: inherited.shortcode },
      ctx.actor,
    );
    const expectedInherited = {
      spendingCategoryId: inherited.shortcode,
      fieldResolutions: {
        spendingCategoryId: {
          mode: "inherit",
          storedValue: null,
          value: inherited.shortcode,
          fallbackValue: inherited.shortcode,
          sourceEntity: { entityKind: "purchase", entityId: source.shortcode },
          canReset: false,
        },
      },
    };
    expect(await readExpense(ctx.db, item.shortcode)).toMatchObject(
      expectedInherited,
    );
    const list = await expenseScaffold.read(ctx.db, {
      filters: {},
      sorts: [],
      pagination: {
        pageIndex: 0,
        pageSize: 25,
      },
    });
    expect(list.data.find((row) => row.id === item.shortcode)).toMatchObject(
      expectedInherited,
    );
    await updateExpense(
      ctx.db,
      item.shortcode,
      { spendingCategoryId: override.shortcode },
      ctx.actor,
    );
    expect(await readExpense(ctx.db, item.shortcode)).toMatchObject({
      spendingCategoryId: override.shortcode,
      fieldResolutions: {
        spendingCategoryId: {
          mode: "explicit",
          storedValue: override.shortcode,
          value: override.shortcode,
          fallbackValue: inherited.shortcode,
          canReset: true,
        },
      },
    });
    await updateExpense(
      ctx.db,
      item.shortcode,
      { spendingCategoryId: null },
      ctx.actor,
    );
    expect(await readExpense(ctx.db, item.shortcode)).toMatchObject(
      expectedInherited,
    );
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(expense)
          .where(eq(expense.id, item.id))
          .limit(1)
      )[0],
    ).toMatchObject({ spendingCategoryId: null });
    await updatePurchase(
      ctx.db,
      source.shortcode,
      { spendingCategoryId: override.shortcode },
      ctx.actor,
    );
    expect(await readExpense(ctx.db, item.shortcode)).toMatchObject({
      spendingCategoryId: override.shortcode,
      fieldResolutions: {
        spendingCategoryId: {
          mode: "inherit",
          storedValue: null,
          fallbackValue: override.shortcode,
        },
      },
    });
  });

  it("reads inherited purchase context and explains allocated shares without scalar overrides", async () => {
    const { source, item, first, second } = await fixture();
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Second project item",
      date: fixtureDate,
      cost: 4000n,
      costType: "materials",
      lineKind: "principal",
      purchaseId: source.id,
      projectId: second.id,
    });
    const charge = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Shared fixture tax",
      date: fixtureDate,
      cost: 100n,
      costType: "materials",
      lineKind: "tax",
      trade: "building",
      purchaseId: source.id,
    });
    const code = parseShortcodeFor("expense", item.shortcode);
    const chargeContext = await expenseHandlers.operations.chargeContext({
      data: code,
      request: {
        principal: systemPrincipal(
          buildKernelContext(ctx.db, ctx.actor.userId),
        ),
        headers: new Headers(),
        signal: new AbortController().signal,
      },
    });
    if (!chargeContext.ok) throw new Error(chargeContext.error.message);
    const result = expenseChargeContextOut.parse(chargeContext.data);
    expect(result?.siblings).toHaveLength(2);
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    for (const surface of ["detail", "list"] as const) {
      const explanation = await explainField(context, {
        entityKind: "expense",
        entityId: charge.shortcode,
        field: "projectId",
        surface,
      });
      expect(explanation.sources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            entity: { entityKind: "project", entityId: first.shortcode },
            value: expect.objectContaining({ amount: 0.2 }),
          }),
          expect.objectContaining({
            entity: { entityKind: "project", entityId: second.shortcode },
            value: expect.objectContaining({ amount: 0.8 }),
          }),
        ]),
      );
      expect(explanation.sources.map((s) => s.label)).not.toContain(
        "Stored override",
      );
    }
  });

  it("returns canonical attach and charge contexts without losing inherited or allocated decisions", async () => {
    const { source, keeper, item, first, second } = await fixture();
    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic alternate project principal",
      date: fixtureDate,
      cost: 4000n,
      costType: "materials",
      lineKind: "principal",
      purchaseId: source.id,
      projectId: second.id,
    });
    const allocated = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic allocated tax",
      date: fixtureDate,
      cost: 100n,
      costType: "materials",
      lineKind: "tax",
      purchaseId: source.id,
      trade: null,
    });
    const readStored = () =>
      getDb(ctx.db).select().from(expense).orderBy(asc(expense.id));
    const before = await readStored();
    const request = () => ({
      principal: systemPrincipal(buildKernelContext(ctx.db, ctx.actor.userId)),
      headers: new Headers(),
      signal: new AbortController().signal,
    });
    const candidates = await purchaseHandlers.operations.linkExpenseCandidates({
      data: { purchaseId: keeper.shortcode, scope: "any" },
      request: request(),
    });
    if (!candidates.ok) throw new Error(candidates.error.message);
    const inherited = candidates.data.candidates.find(
      (row) => row.id === item.shortcode,
    );
    if (!inherited) throw new Error("Synthetic inherited candidate missing");
    expect(fieldValueOf(inherited.fields.projectId)).toBe(first.shortcode);
    expect(fieldValueOf(inherited.fields.trade)).toBe("building");
    expect(inherited.fields.trade.result).toMatchObject({
      kind: "live",
      decision: { provenance: { kind: "inherited" } },
    });
    expect(inherited.current).toBeTruthy();
    expect(inherited.filed).toBe(true);
    expect(inherited.summary).toContain(first.name);
    expect(inherited).not.toHaveProperty("trade");
    expect(inherited).not.toHaveProperty("projectId");
    const tax = candidates.data.candidates.find(
      (row) => row.id === allocated.shortcode,
    );
    if (!tax) throw new Error("Synthetic allocated candidate missing");
    for (const field of [tax.fields.projectId, tax.fields.trade]) {
      expect(field.current.controls).toEqual({
        kind: "readonly",
        reason: "allocated",
      });
      expect(field.result).toMatchObject({
        kind: "live",
        decision: {
          outcome: { kind: "empty", reason: "mixed" },
          provenance: { kind: "allocated" },
        },
      });
    }
    expect(tax).not.toHaveProperty("fieldResolutions");
    const charge = await expenseHandlers.operations.chargeContext({
      data: item.shortcode,
      request: request(),
    });
    expect(charge.ok).toBe(true);
    if (!charge.ok || !charge.data)
      throw new Error("Synthetic charge context missing");
    const rawPurchase = await readPurchaseById(ctx.db, source.id);
    expect(fieldValueOf(charge.data.purchase.fields.vendorId)).toBe(
      rawPurchase.vendorId,
    );
    expect(charge.data.purchase).not.toHaveProperty("vendorId");
    expect(charge.data.siblings.map((row) => row.id)).toContain(
      allocated.shortcode,
    );
    expect(await readStored()).toEqual(before);
  });

  it("sums fractional purchase amounts before converting to floating point", async () => {
    const { source } = await fixture();
    for (const cost of [0.1, 0.2]) {
      await createPurchaseEventRecord(ctx.db, "expense", {
        name: "Fractional item",
        date: fixtureDate,
        cost: nullableWholeCentToMinor(cost),
        costType: "materials",
        lineKind: "principal",
        purchaseId: source.id,
      });
    }
    expect((await readPurchaseById(ctx.db, source.id)).expenseTotal).toBe(10.3);
  });

  it("preserves principal attribution when its purchase link is explicitly detached", async () => {
    const { first, item } = await fixture();
    const code = parseShortcodeFor("expense", item.shortcode);
    await updateExpense(ctx.db, code, { purchaseId: null }, ctx.actor);
    expect(await readExpense(ctx.db, code)).toMatchObject({
      purchaseId: null,
      projectId: first.shortcode,
      trade: "building",
      fieldResolutions: {
        projectId: { mode: "explicit" },
        trade: { mode: "explicit" },
      },
    });
  });

  it("resets trade against the effective explicit project", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Trade reset fixture vendor",
    });
    const purchaseProject = await insertWithShortcode(ctx.db, "project", {
      name: "Purchase fallback project",
      defaultTrade: "plumbing",
    });
    const explicitProject = await insertWithShortcode(ctx.db, "project", {
      name: "Explicit expense project",
      defaultTrade: "building",
    });
    const source = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: fixtureDate,
      defaultProjectId: purchaseProject.id,
    });
    const item = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Explicit trade reset item",
      date: fixtureDate,
      cost: 1000n,
      costType: "materials",
      lineKind: "principal",
      projectId: explicitProject.id,
      trade: "electrical",
      purchaseId: source.id,
    });
    const expenseCode = parseShortcodeFor("expense", item.shortcode);

    expect(await readExpense(ctx.db, expenseCode)).toMatchObject({
      fieldResolutions: { trade: { fallbackValue: "building" } },
    });
    expect(
      await resolveDraftExpenseFields(ctx.db, {
        lineKind: "principal",
        projectId: explicitProject.shortcode,
        purchaseId: source.shortcode,
        trade: "electrical",
      }),
    ).toMatchObject({ trade: { fallbackValue: "building" } });

    expect(
      await resolveDraftExpenseFields(ctx.db, {
        name: "Sales tax",
        lineKind: "auto",
        purchaseId: source.shortcode,
      }),
    ).toMatchObject({ projectId: { mode: "none", value: null } });
    // A tax line follows its items for trade and cost type too, so neither
    // is offered as a per-line suggestion; a typed trade stays explicit.
    expect(
      await resolveDraftExpenseFields(ctx.db, {
        name: "Sales tax",
        lineKind: "tax",
        purchaseId: source.shortcode,
        costType: "services",
      }),
    ).toMatchObject({
      trade: { mode: "allocated" },
      costType: { mode: "allocated", storedValue: "services" },
    });
    expect(
      await resolveDraftExpenseFields(ctx.db, {
        name: "Delivery",
        lineKind: "shipping",
        purchaseId: source.shortcode,
        trade: "logistics",
      }),
    ).toMatchObject({ trade: { mode: "explicit", value: "logistics" } });

    await updateExpense(ctx.db, expenseCode, { trade: null }, ctx.actor);
    expect(await readExpense(ctx.db, expenseCode)).toMatchObject({
      projectId: explicitProject.shortcode,
      trade: "building",
      fieldResolutions: { trade: { mode: "inherit" } },
    });
  });

  it("refuses to offer trade reset on a principal expense with no fallback trade", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "No fallback trade fixture vendor",
    });
    const source = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: fixtureDate,
    });
    const item = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "No fallback trade item",
      date: fixtureDate,
      cost: 1000n,
      costType: "materials",
      lineKind: "principal",
      trade: "electrical",
      purchaseId: source.id,
    });
    const expenseCode = parseShortcodeFor("expense", item.shortcode);

    expect(await readExpense(ctx.db, expenseCode)).toMatchObject({
      fieldResolutions: {
        trade: {
          storedValue: "electrical",
          fallbackValue: null,
          canReset: false,
        },
      },
    });
    expect(
      await resolveDraftExpenseFields(ctx.db, {
        lineKind: "principal",
        purchaseId: source.shortcode,
        trade: "electrical",
      }),
    ).toMatchObject({
      trade: {
        storedValue: "electrical",
        fallbackValue: null,
        canReset: false,
      },
    });
  });

  it("offers trade reset on a principal expense whose purchase supplies a default trade", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Purchase default trade fixture vendor",
    });
    const source = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: fixtureDate,
      defaultTrade: "plumbing",
    });
    const item = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Purchase default trade item",
      date: fixtureDate,
      cost: 1000n,
      costType: "materials",
      lineKind: "principal",
      trade: "electrical",
      purchaseId: source.id,
    });
    const expenseCode = parseShortcodeFor("expense", item.shortcode);

    expect(await readExpense(ctx.db, expenseCode)).toMatchObject({
      fieldResolutions: {
        trade: {
          storedValue: "electrical",
          fallbackValue: "plumbing",
          canReset: true,
        },
      },
    });
  });

  it("preserves source item attribution through a merge and keeps the keeper default", async () => {
    const { first, second, source, keeper, item } = await fixture();
    await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", keeper.shortcode),
        mergeIds: [parseShortcodeFor("purchase", source.shortcode)],
      },
      ctx.actor,
    );
    expect(
      await readExpense(ctx.db, parseShortcodeFor("expense", item.shortcode)),
    ).toMatchObject({
      projectId: first.shortcode,
      trade: "building",
      purchaseId: keeper.shortcode,
    });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(purchase)
          .where(eq(purchase.id, keeper.id))
          .limit(1)
      )[0],
    ).toMatchObject({ defaultProjectId: second.id });
  });

  it("lets a legacy untraded principal take the keeper's trade through a merge", async () => {
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Untraded fixture vendor",
    });
    const source = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: fixtureDate,
      defaultTrade: "plumbing",
    });
    const keeper = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: fixtureDate,
      defaultTrade: "other",
    });
    const item = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Untraded fixture item",
      date: fixtureDate,
      cost: 1000n,
      costType: "materials",
      lineKind: "principal",
      trade: null,
      purchaseId: source.id,
    });
    // A principal recorded before trades were required resolves no trade.
    await updatePurchaseEventWhere(
      ctx.db,
      "purchase",
      { defaultTrade: null },
      eq(purchase.id, source.id),
    );
    await mergePurchases(
      ctx.db,
      {
        keepId: parseShortcodeFor("purchase", keeper.shortcode),
        mergeIds: [parseShortcodeFor("purchase", source.shortcode)],
      },
      ctx.actor,
    );
    expect(
      await readExpense(ctx.db, parseShortcodeFor("expense", item.shortcode)),
    ).toMatchObject({
      projectId: null,
      trade: "other",
      purchaseId: keeper.shortcode,
    });
  });

  it("refuses a merge that cannot preserve an unassigned principal", async () => {
    const { source, keeper, item } = await fixture();
    await updatePurchase(
      ctx.db,
      parseShortcodeFor("purchase", source.shortcode),
      purchaseUpdateData.parse({
        defaultProjectId: null,
        defaultTrade: "building",
      }),
      ctx.actor,
    );
    await expect(
      mergePurchases(
        ctx.db,
        {
          keepId: parseShortcodeFor("purchase", keeper.shortcode),
          mergeIds: [parseShortcodeFor("purchase", source.shortcode)],
        },
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "CONSTRAINT_VIOLATION" });
    expect(
      await readExpense(ctx.db, parseShortcodeFor("expense", item.shortcode)),
    ).toMatchObject({ projectId: null, purchaseId: source.shortcode });
  });

  it("blocks deleting a Purchase while any live Expense remains attached", async () => {
    const { source, keeper, item } = await fixture();
    await expect(
      deletePurchases(
        ctx.db,
        [parseShortcodeFor("purchase", source.shortcode)],
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "ENTITY_DELETE_BLOCKED" });
    expect(
      await readExpense(ctx.db, parseShortcodeFor("expense", item.shortcode)),
    ).toMatchObject({
      purchaseId: source.shortcode,
    });

    await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Shared fee",
      date: fixtureDate,
      cost: 100n,
      costType: "services",
      lineKind: "fee",
      trade: null,
      purchaseId: keeper.id,
    });
    await expect(
      deletePurchases(
        ctx.db,
        [parseShortcodeFor("purchase", keeper.shortcode)],
        ctx.actor,
      ),
    ).rejects.toMatchObject({ reason: "ENTITY_DELETE_BLOCKED" });
    expect(
      (
        await getDb(ctx.db)
          .select()
          .from(purchase)
          .where(eq(purchase.id, keeper.id))
          .limit(1)
      )[0],
    ).toMatchObject({ deletedAt: null });
  });

  it("inherits the household food project through saved reads, drafts, and explanations", async () => {
    await insertEntityFixtures(ctx.db, project, "project", [
      { shortcode: "PRJ-HSHD", name: "Synthetic household" },
    ]);
    const existingFood = await unwrapDb(ctx.db).execute<{
      id: ProductCategoryId;
    }>(
      sql`SELECT id FROM "ProductCategory" WHERE feature = ${productCategoryFeature.enum.food} AND "deletedAt" IS NULL LIMIT 1`,
    );
    const foodCategoryId =
      existingFood.rows[0]?.id ??
      (
        await insertWithShortcode(ctx.db, "productCategory", {
          name: "Synthetic food root",
          feature: productCategoryFeature.enum.food,
        })
      ).id;
    const brand = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic grocer brand",
    });
    const foodProduct = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic pantry oats",
      brandId: brand.id,
      categoryId: foodCategoryId,
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: "Synthetic food shop",
    });
    const order = await createPurchaseEventRecord(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: fixtureDate,
    });
    const line = await createPurchaseEventRecord(ctx.db, "expense", {
      name: "Synthetic pantry oats",
      date: fixtureDate,
      cost: 800n,
      costType: "materials",
      lineKind: "principal",
      trade: "other",
      purchaseId: order.id,
      productId: foodProduct.id,
    });
    const expenseCode = parseShortcodeFor("expense", line.shortcode);
    const householdCode = parseShortcodeFor("project", "PRJ-HSHD");

    expect(await readExpense(ctx.db, expenseCode)).toMatchObject({
      projectId: householdCode,
      projectName: "Synthetic household",
      fieldResolutions: {
        projectId: {
          mode: "inherit",
          storedValue: null,
          value: householdCode,
          fallbackValue: householdCode,
          sourceEntity: {
            entityKind: "project",
            entityId: householdCode,
            name: "Synthetic household",
          },
          canReset: false,
        },
      },
    });

    expect(
      await resolveDraftExpenseFields(ctx.db, {
        lineKind: "principal",
        purchaseId: order.shortcode,
        productId: foodProduct.shortcode,
      }),
    ).toMatchObject({
      projectId: {
        mode: "inherit",
        storedValue: null,
        value: householdCode,
        fallbackValue: householdCode,
        sourceEntity: {
          entityKind: "project",
          entityId: householdCode,
          name: "Synthetic household",
        },
      },
    });

    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    const explanation = await explainField(context, {
      entityKind: "expense",
      entityId: expenseCode,
      field: "projectId",
      surface: "detail",
    });
    expect(explanation.resolutionEvidence?.fallbackSource).toEqual({
      entityKind: "project",
      entityId: householdCode,
      name: "Synthetic household",
    });
  });
});
