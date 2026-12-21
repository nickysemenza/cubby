import type { ScoredEntity } from "@cubby/schemas/data-quality";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, getTableColumns, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { attachProductComponents } from "~/domains/product/server/repo/product-components";
import {
  findOrCreateVendor,
  readVendorById,
} from "~/domains/vendor/server/repo/vendor";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import {
  DERIVED_BROAD_ENTITY_ID,
  derivedDirtyTarget,
} from "~/server/db/derived-write-schema";
import { getDb, unwrapDb } from "~/server/db/helpers/core";
import { withDecisionScopeRekey } from "~/server/db/owned-columns";
import { purchase, vendor } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { requireActor } from "~/server/http/request-context";
import { drainStoredDerived } from "~/server/testing/background-queue";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createImageFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  createProductIdentityFixture,
  insertEntityAttachments,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { setDataException } from "./exceptions";
import { loadDataQualities } from "./hydrate";
import { qualityDirtyChecks, qualityDirtyExistsSql } from "./stored";

describe("Data quality column- and predicate-scoped DerivedDirtyTarget freshness", () => {
  const ctx = withTestDb();

  const makeReq = () =>
    requireActor(
      createTestRequestContext(ctx.db, {
        auth: { userId: ctx.actor.userId },
      }),
    );

  const isDirty = async (entity: ScoredEntity): Promise<boolean> => {
    const [row] = await unwrapDb(ctx.db).execute<{ stale: boolean }>(
      sql`SELECT ${qualityDirtyExistsSql(entity)} AS stale`,
      "objects",
    );
    return Boolean(row?.stale);
  };

  const createFixture = async () => {
    const req = makeReq();
    const vendorIdA = await findOrCreateVendor(ctx.db, "Synthetic Freshness A");
    const vendorIdB = await findOrCreateVendor(ctx.db, "Synthetic Freshness B");
    const vendorA = await readVendorById(ctx.db, vendorIdA);
    const vendorB = await readVendorById(ctx.db, vendorIdB);

    const { output: projectA } = await createRepoEntity(ctx, "project", {
      name: "Synthetic Freshness Project A",
      defaultTrade: "building",
    });
    const { output: projectB } = await createRepoEntity(ctx, "project", {
      name: "Synthetic Freshness Project B",
      defaultTrade: "electrical",
    });

    const outingResult = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "outing",
        data: { name: "Synthetic Freshness Outing", startDate: "2026-03-01" },
      }),
    );
    if (outingResult.action !== "create")
      throw new Error("Expected outing create");

    const catResult = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: { name: "Synthetic Freshness Category" },
      }),
    );
    if (catResult.action !== "create")
      throw new Error("Expected spendingCategory create");

    const productOutput = await createProductFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Freshness Widget" }),
      req.actorContext,
    );
    const productEntityId = await resolveOrThrow(
      ctx.db,
      "product",
      productOutput.id,
    );

    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorA.id,
      defaultProjectId: projectA.id,
      date: "2026-03-01",
      orderId: "SYN-FRESH-1",
      statedTotal: 50,
    });
    const exp = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Freshness Line",
        date: "2026-03-01",
        cost: 50,
        purchaseId: pur.output.id,
        projectId: projectA.id,
        productId: productOutput.id,
        productQuantity: 1,
      }),
    );

    await drainStoredDerived(ctx.db);
    return {
      req,
      vendorA,
      vendorB,
      projectA,
      projectB,
      outingCode: parseShortcodeFor("outing", outingResult.item.id),
      categoryCode: parseShortcodeFor("spendingCategory", catResult.item.id),
      product: { entityId: productEntityId, output: productOutput },
      pur,
      exp,
    };
  };

  it("declares only real physical SQL column names and narrows only explicitly audited tables", () => {
    const purchaseSqlCols = new Set(
      Object.values(getTableColumns(purchase)).map((col) => col.name),
    );
    const vendorSqlCols = new Set(
      Object.values(getTableColumns(vendor)).map((col) => col.name),
    );

    const purchaseChecksConfig = qualityDirtyChecks("purchase");
    expect(
      purchaseChecksConfig.columnScopedTables.map((entry) => entry.table),
    ).toEqual(["Purchase"]);
    expect(
      purchaseChecksConfig.predicateScopedTables.map((entry) => entry.table),
    ).toEqual(["Decision"]);
    expect(purchaseChecksConfig.unconditionalComputes).toContain(
      "table:SpendingCategory",
    );
    const purchaseEntry = purchaseChecksConfig.columnScopedTables[0]!;
    expect(purchaseEntry.columns).toContain("statedTotalMinor");
    expect(purchaseEntry.columns).not.toContain("notes");
    expect(purchaseEntry.columns).not.toContain("displayLabel");
    for (const col of purchaseEntry.columns) {
      expect(purchaseSqlCols.has(col)).toBe(true);
    }

    const expenseChecksConfig = qualityDirtyChecks("expense");
    expect(
      expenseChecksConfig.columnScopedTables.map((entry) => entry.table),
    ).toEqual(["Purchase", "Vendor"]);
    expect(
      expenseChecksConfig.predicateScopedTables.map((entry) => entry.table),
    ).toEqual(["Decision"]);
    const expensePurchaseEntry = expenseChecksConfig.columnScopedTables.find(
      (entry) => entry.table === "Purchase",
    )!;
    expect(expensePurchaseEntry.columns).toEqual(
      expect.arrayContaining([
        "deletedAt",
        "vendorId",
        "itemizationExpectation",
        "spendingCategoryId",
        "spendingCategoryOrigin",
        "defaultProjectId",
        "defaultTrade",
      ]),
    );
    for (const col of expensePurchaseEntry.columns) {
      expect(purchaseSqlCols.has(col)).toBe(true);
    }

    const expenseVendorEntry = expenseChecksConfig.columnScopedTables.find(
      (entry) => entry.table === "Vendor",
    )!;
    expect(expenseVendorEntry.columns).toEqual(
      expect.arrayContaining([
        "deletedAt",
        "name",
        "spendingProfile",
        "defaultSpendingCategoryId",
        "itemizationExpectation",
        "orderEvidence",
      ]),
    );
    for (const col of expenseVendorEntry.columns) {
      expect(vendorSqlCols.has(col)).toBe(true);
    }

    const productChecksConfig = qualityDirtyChecks("product");
    expect(
      productChecksConfig.columnScopedTables.map((entry) => entry.table),
    ).toEqual(["Purchase"]);
    const productPurchaseEntry = productChecksConfig.columnScopedTables[0]!;
    expect(productPurchaseEntry.columns).toEqual([
      "deletedAt",
      "lifecycleDisposition",
      "vendorId",
    ]);
    for (const col of productPurchaseEntry.columns) {
      expect(purchaseSqlCols.has(col)).toBe(true);
    }
  });

  it("keeps purchase, expense, and product snapshots clean on non-quality Purchase edits and hits 1-SQL fast path", async () => {
    const { req, outingCode, product, pur, exp } = await createFixture();

    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: {
        notes: "Synthetic annotation update",
        displayLabel: "Synthetic display label",
        defaultOutingId: outingCode,
      },
    });

    // Both table:Purchase (update on notes/displayLabel/defaultOutingId/updatedAt)
    // and table:Decision (insert of assignment Decisions) are present in DerivedDirtyTarget,
    // yet purchase, expense, and product quality all remain soundly CLEAN.
    expect(await isDirty("purchase")).toBe(false);
    expect(await isDirty("expense")).toBe(false);
    expect(await isDirty("product")).toBe(false);

    // Single-query fast path on purchase (owner + related expense & product + exceptions).
    const { map: purQuality, metrics: purMetrics } =
      await withDatabaseOperationMetrics(async (metrics) => ({
        map: await loadDataQualities(
          ctx.db,
          "purchase",
          [pur.entityId],
          "live",
        ),
        metrics,
      }));
    expect(purQuality.has(pur.entityId)).toBe(true);
    expect(purMetrics.queryCount).toBe(1);

    // Single-query fast path on expense and product too.
    const { metrics: expMetrics } = await withDatabaseOperationMetrics(
      async (metrics) => {
        await loadDataQualities(ctx.db, "expense", [exp.entityId], "live");
        return { metrics };
      },
    );
    expect(expMetrics.queryCount).toBe(1);

    const { metrics: prodMetrics } = await withDatabaseOperationMetrics(
      async (metrics) => {
        await loadDataQualities(ctx.db, "product", [product.entityId], "live");
        return { metrics };
      },
    );
    expect(prodMetrics.queryCount).toBe(1);
  });

  it("immediately marks quality stale and returns fresh live results when any quality-relevant Purchase column changes", async () => {
    const { req, vendorB, projectB, categoryCode, pur } = await createFixture();

    // 1. itemizationExpectation -> purchase & expense stale, product clean
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { itemizationExpectation: "not_expected" },
    });
    expect(await isDirty("purchase")).toBe(true);
    expect(await isDirty("expense")).toBe(true);
    expect(await isDirty("product")).toBe(false);
    const liveAfterExp = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "live")
    ).get(pur.entityId);
    expect(
      liveAfterExp?.gaps.some(
        (g) => g.check === "purchase_itemization_expectation",
      ),
    ).toBe(false);

    // 2. statedTotal (physical SQL column statedTotalMinor) -> purchase stale
    await drainStoredDerived(ctx.db);
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { statedTotal: 99 },
    });
    expect(await isDirty("purchase")).toBe(true);
    const liveAfterStated = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "live")
    ).get(pur.entityId);
    expect(
      liveAfterStated?.gaps.some((g) => g.check === "paperwork_mismatch"),
    ).toBe(true);

    // 3. date -> purchase stale and surfaces purchase_date gap immediately
    await drainStoredDerived(ctx.db);
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { date: null },
    });
    expect(await isDirty("purchase")).toBe(true);
    const liveAfterDate = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "live")
    ).get(pur.entityId);
    expect(liveAfterDate?.gaps.some((g) => g.check === "purchase_date")).toBe(
      true,
    );

    // 4. orderId -> purchase stale
    await drainStoredDerived(ctx.db);
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { orderId: "SYN-FRESH-2" },
    });
    expect(await isDirty("purchase")).toBe(true);

    // 5. spendingCategoryId -> purchase & expense stale, product clean
    await drainStoredDerived(ctx.db);
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { spendingCategoryId: categoryCode },
    });
    expect(await isDirty("purchase")).toBe(true);
    expect(await isDirty("expense")).toBe(true);
    expect(await isDirty("product")).toBe(false);

    // 6. defaultProjectId / defaultTrade -> expense stale
    await drainStoredDerived(ctx.db);
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { defaultProjectId: projectB.id },
    });
    expect(await isDirty("expense")).toBe(true);

    await drainStoredDerived(ctx.db);
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { defaultTrade: "electrical" },
    });
    expect(await isDirty("expense")).toBe(true);

    // 7. vendorId -> purchase, expense, AND product all stale
    await drainStoredDerived(ctx.db);
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { vendorId: vendorB.id },
    });
    expect(await isDirty("purchase")).toBe(true);
    expect(await isDirty("expense")).toBe(true);
    expect(await isDirty("product")).toBe(true);

    // 8. Broad Purchase dirty marker -> all three stale
    await drainStoredDerived(ctx.db);
    await getDb(ctx.db)
      .insert(derivedDirtyTarget)
      .values({
        compute: "table:Purchase",
        entityId: DERIVED_BROAD_ENTITY_ID,
        op: "update",
        columns: ["notes"],
      });
    expect(await isDirty("purchase")).toBe(true);
    expect(await isDirty("expense")).toBe(true);
    expect(await isDirty("product")).toBe(true);
  });

  it("scopes table:Decision freshness soundly for purchase.dataQuality", async () => {
    const { pur, exp } = await createFixture();
    const db = getDb(ctx.db);

    // 1. Inserting an ordinary field assignment Decision (`notes`) keeps purchase CLEAN.
    const [notesDec] = await db
      .insert(decision)
      .values({
        channel: "assignment",
        subject: `purchase:${pur.entityId}`,
        slot: "notes",
        field: "notes",
        kind: "set",
        value: "synthetic note decision",
        actorKind: "member",
        actorId: ctx.actor.userId,
      })
      .returning({ id: decision.id });
    expect(notesDec).toBeDefined();
    expect(await isDirty("purchase")).toBe(false);

    // 2. Inserting an email-link Decision (`value ? 'purchaseId'`) immediately marks STALE.
    await drainStoredDerived(ctx.db);
    await db.insert(decision).values({
      channel: "assignment",
      subject: `email:${crypto.randomUUID()}`,
      slot: `link:${pur.entityId}:${crypto.randomUUID()}`,
      field: `link:${pur.entityId}:${crypto.randomUUID()}`,
      kind: "set",
      value: { purchaseId: pur.entityId, decision: "linked" },
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    expect(await isDirty("purchase")).toBe(true);

    // 3. Releasing a link Decision (`field LIKE 'link:%'`, `value = null`) immediately marks STALE.
    await drainStoredDerived(ctx.db);
    await db.insert(decision).values({
      channel: "assignment",
      subject: `email:${crypto.randomUUID()}`,
      slot: `link:${pur.entityId}:${crypto.randomUUID()}`,
      field: `link:${pur.entityId}:${crypto.randomUUID()}`,
      kind: "release",
      value: null,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    expect(await isDirty("purchase")).toBe(true);

    // 4. Releasing a link slot with field = NULL and value = NULL immediately marks STALE.
    await drainStoredDerived(ctx.db);
    await db.insert(decision).values({
      channel: "assignment",
      subject: `email:${crypto.randomUUID()}`,
      slot: `link:${pur.entityId}:${crypto.randomUUID()}`,
      field: null,
      kind: "release",
      value: null,
      actorKind: "member",
      actorId: ctx.actor.userId,
    });
    expect(await isDirty("purchase")).toBe(true);

    // 5. Coalesced INSERT + UPDATE on a Decision row clearing purchaseId before drain
    //    retains op = 'insert' while populating `previous`; predicate still marks STALE.
    await drainStoredDerived(ctx.db);
    const [coalescedDec] = await db
      .insert(decision)
      .values({
        channel: "assignment",
        subject: `email:${crypto.randomUUID()}`,
        slot: `link:${pur.entityId}:${crypto.randomUUID()}`,
        field: `link:${pur.entityId}:${crypto.randomUUID()}`,
        kind: "set",
        value: { purchaseId: pur.entityId, decision: "linked" },
        actorKind: "member",
        actorId: ctx.actor.userId,
      })
      .returning({ id: decision.id });
    // Update via `withDecisionScopeRekey` (the real Vendor-merge rekey path) to
    // exercise PG's derived_capture() INSERT+UPDATE coalescing trigger directly.
    await withDecisionScopeRekey(async () => {
      await db
        .update(decision)
        .set({
          slot: "notes",
          field: "notes",
          value: "cleared",
        })
        .where(eq(decision.id, coalescedDec!.id));
    });
    const [coalescedDirty] = await unwrapDb(ctx.db).execute<{
      op: string;
      previous: Record<string, unknown> | null;
    }>(
      sql`SELECT op, previous FROM "DerivedDirtyTarget" WHERE compute = 'table:Decision' AND "entityId" = ${coalescedDec!.id}`,
      "objects",
    );
    expect(coalescedDirty?.op).toBe("insert");
    expect(coalescedDirty?.previous).not.toBeNull();
    expect(await isDirty("purchase")).toBe(true);

    // 6. Inserting a `line-record:*` binding Decision immediately marks STALE.
    await drainStoredDerived(ctx.db);
    await db.insert(decision).values({
      channel: "assignment",
      subject: `purchaseEvent:synthetic:order-1`,
      slot: "line-record:0",
      field: "line-record:0",
      kind: "set",
      value: exp.entityId,
      actorKind: "system",
      actorId: null,
    });
    expect(await isDirty("purchase")).toBe(true);

    // 7. Deleting a Decision row (`op = 'delete'`) immediately marks STALE.
    await drainStoredDerived(ctx.db);
    await db.delete(decision).where(eq(decision.id, notesDec!.id));
    expect(await isDirty("purchase")).toBe(true);

    // 8. Broad Decision dirty marker (`DERIVED_BROAD_ENTITY_ID`) immediately marks STALE.
    await drainStoredDerived(ctx.db);
    await db.insert(derivedDirtyTarget).values({
      compute: "table:Decision",
      entityId: DERIVED_BROAD_ENTITY_ID,
      op: "insert",
      columns: null,
    });
    expect(await isDirty("purchase")).toBe(true);
  });

  it("refreshes purchase_itemization before and after drain when SpendingCategory.productExpectation changes", async () => {
    const { req, vendorA, projectA } = await createFixture();
    const catCreated = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: {
          name: "Synthetic Product Policy Category",
          itemizationExpectation: "required",
          productExpectation: "required",
        },
      }),
    );
    if (catCreated.action !== "create")
      throw new Error("Expected spendingCategory create");
    const catCode = parseShortcodeFor("spendingCategory", catCreated.item.id);

    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorA.id,
      defaultProjectId: projectA.id,
      spendingCategoryId: catCode,
      itemizationExpectation: "required",
      date: "2026-03-05",
      orderId: "SYN-POLICY-1",
      statedTotal: 25,
    });
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Unlinked Principal",
        date: "2026-03-05",
        cost: 25,
        purchaseId: pur.output.id,
        projectId: projectA.id,
        productId: null,
      }),
    );
    await drainStoredDerived(ctx.db);

    const beforeLive = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "live")
    ).get(pur.entityId);
    const beforeStored = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "stored")
    ).get(pur.entityId);
    expect(
      beforeLive?.gaps.some((g) => g.check === "purchase_itemization"),
    ).toBe(true);
    expect(
      beforeStored?.gaps.some((g) => g.check === "purchase_itemization"),
    ).toBe(true);

    await executeEntityAs(req, "update", {
      entity: "spendingCategory",
      id: catCode,
      data: { productExpectation: "not_expected" },
    });

    // Before drain: purchase quality is immediately marked stale and live read clears the gap.
    expect(await isDirty("purchase")).toBe(true);
    const preDrainLive = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "live")
    ).get(pur.entityId);
    expect(
      preDrainLive?.gaps.some((g) => g.check === "purchase_itemization"),
    ).toBe(false);

    // After incremental drain: stored QualitySnapshot converges and clears the gap too.
    await drainFixtureDerivedWrites(ctx.db);
    expect(await isDirty("purchase")).toBe(false);
    const postDrainStored = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "stored")
    ).get(pur.entityId);
    expect(
      postDrainStored?.gaps.some((g) => g.check === "purchase_itemization"),
    ).toBe(false);
  });

  it("refreshes stocked Product pricing quality before and after drain on Purchase.lifecycleDisposition cancel and restore", async () => {
    const { product, pur } = await createFixture();
    const db = getDb(ctx.db);

    // Stock the Product without a manual price so its sole price comes from `pur`.
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic Lifecycle Shelf" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: product.output.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );
    await drainStoredDerived(ctx.db);

    const initialLive = (
      await loadDataQualities(ctx.db, "product", [product.entityId], "live")
    ).get(product.entityId);
    const initialStored = (
      await loadDataQualities(ctx.db, "product", [product.entityId], "stored")
    ).get(product.entityId);
    expect(initialLive?.gaps.some((g) => g.check === "product_price")).toBe(
      false,
    );
    expect(initialStored?.gaps.some((g) => g.check === "product_price")).toBe(
      false,
    );

    // Cancel the Purchase (isolating `lifecycleDisposition` update on Purchase).
    await db
      .update(purchase)
      .set({ lifecycleDisposition: "cancelled" })
      .where(eq(purchase.id, pur.entityId));

    // Before drain: product quality is immediately stale and surfaces product_price gap live.
    expect(await isDirty("product")).toBe(true);
    const cancelledLive = (
      await loadDataQualities(ctx.db, "product", [product.entityId], "live")
    ).get(product.entityId);
    expect(cancelledLive?.gaps.some((g) => g.check === "product_price")).toBe(
      true,
    );

    // After incremental drain: stored QualitySnapshot converges with product_price gap.
    await drainFixtureDerivedWrites(ctx.db);
    expect(await isDirty("product")).toBe(false);
    const cancelledStored = (
      await loadDataQualities(ctx.db, "product", [product.entityId], "stored")
    ).get(product.entityId);
    expect(cancelledStored?.gaps.some((g) => g.check === "product_price")).toBe(
      true,
    );

    // Restore the Purchase to active.
    await db
      .update(purchase)
      .set({ lifecycleDisposition: "active" })
      .where(eq(purchase.id, pur.entityId));

    // Before drain: product quality is immediately stale and clears product_price gap live.
    expect(await isDirty("product")).toBe(true);
    const restoredLive = (
      await loadDataQualities(ctx.db, "product", [product.entityId], "live")
    ).get(product.entityId);
    expect(restoredLive?.gaps.some((g) => g.check === "product_price")).toBe(
      false,
    );

    // After incremental drain: stored QualitySnapshot converges and clears product_price gap.
    await drainFixtureDerivedWrites(ctx.db);
    expect(await isDirty("product")).toBe(false);
    const restoredStored = (
      await loadDataQualities(ctx.db, "product", [product.entityId], "stored")
    ).get(product.entityId);
    expect(restoredStored?.gaps.some((g) => g.check === "product_price")).toBe(
      false,
    );
  });

  it("refreshes nested kit leaf Product pricing quality after incremental drain on outer kit Purchase cancel and restore", async () => {
    const { vendorA, projectA } = await createFixture();
    const db = getDb(ctx.db);

    // Outer kit -> inner kit -> stocked leaf product (2 kit levels deep).
    const outerKit = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Outer Kit" }),
      ctx.actor,
    );
    const innerKit = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Inner Kit" }),
      ctx.actor,
    );
    const leaf = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic Nested Leaf" }),
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      outerKit.entityId,
      [{ productId: innerKit.entityId, quantity: 1 }],
      ctx.actor,
    );
    await attachProductComponents(
      ctx.db,
      innerKit.entityId,
      [{ productId: leaf.entityId, quantity: 2 }],
      ctx.actor,
    );

    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic Nested Kit Shelf" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: leaf.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
        placement: "stock",
      },
      ctx.actor,
    );

    const kitPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorA.id,
      defaultProjectId: projectA.id,
      date: "2026-03-06",
      orderId: "SYN-NESTED-KIT-1",
      statedTotal: 40,
    });
    await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Outer Kit Line",
        date: "2026-03-06",
        cost: 40,
        purchaseId: kitPurchase.output.id,
        projectId: projectA.id,
        productId: outerKit.id,
        productQuantity: 1,
      }),
    );
    await drainStoredDerived(ctx.db);

    const leafGaps = async (mode: "live" | "stored") =>
      (await loadDataQualities(ctx.db, "product", [leaf.entityId], mode))
        .get(leaf.entityId)
        ?.gaps.map((g) => g.check) ?? [];

    expect(await leafGaps("live")).not.toContain("product_price");
    expect(await leafGaps("stored")).not.toContain("product_price");

    // Cancel outer kit Purchase -> nested leaf loses derived price before and after incremental drain.
    await db
      .update(purchase)
      .set({ lifecycleDisposition: "cancelled" })
      .where(eq(purchase.id, kitPurchase.entityId));

    expect(await isDirty("product")).toBe(true);
    expect(await leafGaps("live")).toContain("product_price");

    await drainFixtureDerivedWrites(ctx.db);
    expect(await isDirty("product")).toBe(false);
    expect(await leafGaps("stored")).toContain("product_price");

    // Restore outer kit Purchase -> nested leaf regains derived price before and after incremental drain.
    await db
      .update(purchase)
      .set({ lifecycleDisposition: "active" })
      .where(eq(purchase.id, kitPurchase.entityId));

    expect(await isDirty("product")).toBe(true);
    expect(await leafGaps("live")).not.toContain("product_price");

    await drainFixtureDerivedWrites(ctx.db);
    expect(await isDirty("product")).toBe(false);
    expect(await leafGaps("stored")).not.toContain("product_price");
  });

  it("refreshes both Purchase and Expense quality snapshots after incremental drain when Vendor default SpendingCategory.productExpectation changes", async () => {
    const { req, projectA } = await createFixture();
    const catCreated = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: {
          name: "Synthetic Vendor Default Policy Category",
          itemizationExpectation: "required",
          productExpectation: "required",
        },
      }),
    );
    if (catCreated.action !== "create")
      throw new Error("Expected spendingCategory create");
    const catCode = parseShortcodeFor("spendingCategory", catCreated.item.id);
    const catEntityId = await resolveOrThrow(
      ctx.db,
      "spendingCategory",
      catCode,
    );

    const vendorId = await findOrCreateVendor(
      ctx.db,
      "Synthetic Inherited Policy Vendor",
    );
    const inheritedVendor = await readVendorById(ctx.db, vendorId);
    await getDb(ctx.db)
      .update(vendor)
      .set({
        spendingProfile: "single_category",
        defaultSpendingCategoryId: catEntityId,
      })
      .where(eq(vendor.id, vendorId));

    // Purchase and Expense leave spendingCategoryId unset so both inherit via Vendor.
    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: inheritedVendor.id,
      defaultProjectId: projectA.id,
      itemizationExpectation: "required",
      date: "2026-03-07",
      orderId: "SYN-VEND-POL-1",
      statedTotal: 30,
    });
    const exp = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Inherited Unlinked Principal",
        date: "2026-03-07",
        cost: 30,
        purchaseId: pur.output.id,
        projectId: projectA.id,
        productId: null,
      }),
    );
    await drainStoredDerived(ctx.db);

    const purchaseGaps = async (mode: "live" | "stored") =>
      (await loadDataQualities(ctx.db, "purchase", [pur.entityId], mode))
        .get(pur.entityId)
        ?.gaps.map((g) => g.check) ?? [];
    const expenseGaps = async (mode: "live" | "stored") =>
      (await loadDataQualities(ctx.db, "expense", [exp.entityId], mode))
        .get(exp.entityId)
        ?.gaps.map((g) => g.check) ?? [];

    expect(await purchaseGaps("live")).toContain("purchase_itemization");
    expect(await purchaseGaps("stored")).toContain("purchase_itemization");
    expect(await expenseGaps("live")).toContain("expense_product_resolution");
    expect(await expenseGaps("stored")).toContain("expense_product_resolution");

    await executeEntityAs(req, "update", {
      entity: "spendingCategory",
      id: catCode,
      data: { productExpectation: "not_expected" },
    });

    // Before drain: both Purchase and Expense are immediately stale and clear their gaps live.
    expect(await isDirty("purchase")).toBe(true);
    expect(await isDirty("expense")).toBe(true);
    expect(await purchaseGaps("live")).not.toContain("purchase_itemization");
    expect(await expenseGaps("live")).not.toContain(
      "expense_product_resolution",
    );

    // After incremental drain: both Purchase and Expense stored QualitySnapshots converge.
    await drainFixtureDerivedWrites(ctx.db);
    expect(await isDirty("purchase")).toBe(false);
    expect(await isDirty("expense")).toBe(false);
    expect(await purchaseGaps("stored")).not.toContain("purchase_itemization");
    expect(await expenseGaps("stored")).not.toContain(
      "expense_product_resolution",
    );
  });

  it("opens expense_itemization on whole-order principal lines, keeps both order and line low under a waiting waiver, and clears both after drain when itemized", async () => {
    const { req, vendorA, projectA, product } = await createFixture();
    // Category where itemization is required but productExpectation is not_expected
    // (the exact case where expense_product_resolution is not_applicable yet items are missing).
    const catCreated = await executeEntity(
      req,
      entityCommandSchema.parse({
        action: "create",
        entity: "spendingCategory",
        data: {
          name: "Synthetic Whole Order Category",
          itemizationExpectation: "required",
          productExpectation: "not_expected",
        },
      }),
    );
    if (catCreated.action !== "create")
      throw new Error("Expected spendingCategory create");
    const catCode = parseShortcodeFor("spendingCategory", catCreated.item.id);

    const pur = await createRepoEntity(ctx, "purchase", {
      vendorId: vendorA.id,
      defaultProjectId: projectA.id,
      spendingCategoryId: catCode,
      itemizationExpectation: "required",
      date: "2026-04-02",
      orderId: "SYN-EXP-ITEM-1",
      statedTotal: 110,
    });
    // Whole-order allocation line (principal, no Product): unitemized order.
    const wholeOrder = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Whole Order Charge",
        date: "2026-04-02",
        cost: 100,
        purchaseId: pur.output.id,
        projectId: projectA.id,
        spendingCategoryId: catCode,
        lineKind: "principal",
        lineBasis: "allocation",
        productId: null,
      }),
    );
    // Tax adjustment line on the same order: expense_itemization is not_applicable.
    const taxLine = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Order Tax",
        date: "2026-04-02",
        cost: 10,
        purchaseId: pur.output.id,
        lineKind: "tax",
        lineBasis: "item_line",
        productId: null,
      }),
    );
    // Future principal line on the same order: expense_itemization is not_applicable.
    const futureLine = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Planned Line",
        date: "2027-04-02",
        cost: 50,
        future: true,
        purchaseId: pur.output.id,
        projectId: projectA.id,
        spendingCategoryId: catCode,
        lineKind: "principal",
        lineBasis: "allocation",
        productId: null,
      }),
    );
    // Standalone expense without a purchase: expense_itemization is not_applicable.
    const standalone = await createRepoEntity(
      ctx,
      "expense",
      makeExpenseInput({
        name: "Synthetic Standalone Expense",
        date: "2026-04-02",
        cost: 15,
        purchaseId: null,
        projectId: projectA.id,
        spendingCategoryId: catCode,
        lineKind: "principal",
        productId: null,
      }),
    );
    await drainStoredDerived(ctx.db);

    const readExp = async (
      id: typeof wholeOrder.entityId,
      mode: "live" | "stored",
    ) => (await loadDataQualities(ctx.db, "expense", [id], mode)).get(id);

    // Whole-order principal line has open expense_itemization and halved score (< 60).
    for (const mode of ["live", "stored"] as const) {
      const q = await readExp(wholeOrder.entityId, mode);
      expect(q?.gaps.map((g) => g.check)).toContain("expense_itemization");
      expect(q?.score).toBeLessThan(60);
      expect(q?.score).toBe(36); // 2 essential (6 wt) + 1 core purchase link (2 wt) passed, 1 essential gap (3 wt) -> round(50*8/11) = 36
    }
    // Tax and standalone lines do NOT have expense_itemization gap.
    const taxQ = await readExp(taxLine.entityId, "stored");
    expect(taxQ?.gaps.map((g) => g.check)).not.toContain("expense_itemization");
    expect(taxQ?.score).toBe(100);
    const standaloneQ = await readExp(standalone.entityId, "stored");
    expect(standaloneQ?.gaps.map((g) => g.check)).not.toContain(
      "expense_itemization",
    );
    expect(standaloneQ?.gaps.map((g) => g.check)).toContain("expense_purchase");
    expect(standaloneQ?.score).toBe(75);
    const futureQ = await readExp(futureLine.entityId, "stored");
    expect(futureQ?.gaps.map((g) => g.check)).not.toContain(
      "expense_itemization",
    );
    expect(futureQ?.status).toBe("not_assessed");
    expect(futureQ?.score).toBeNull();

    // 1. Recording a waiting waiver on the Purchase keeps BOTH the order and its line open & halved (< 60).
    await setDataException(
      ctx.db,
      {
        entityId: pur.output.id,
        check: "purchase_itemization",
        reason: "history_expired",
        note: "Synthetic vendor order history expired.",
      },
      ctx.actor,
    );
    await drainFixtureDerivedWrites(ctx.db);
    expect(await isDirty("purchase")).toBe(false);
    expect(await isDirty("expense")).toBe(false);
    for (const mode of ["live", "stored"] as const) {
      const purWaived = (
        await loadDataQualities(ctx.db, "purchase", [pur.entityId], mode)
      ).get(pur.entityId);
      expect(purWaived?.gaps.map((g) => g.check)).toContain(
        "purchase_itemization",
      );
      expect(purWaived?.score).toBeLessThan(60);

      const expWaived = await readExp(wholeOrder.entityId, mode);
      expect(expWaived?.gaps.map((g) => g.check)).toContain(
        "expense_itemization",
      );
      expect(expWaived?.score).toBe(36);
    }

    // 2. Attaching a receipt on a not_expected order opens expense_itemization after drain.
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { itemizationExpectation: "not_expected" },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(
      (await readExp(wholeOrder.entityId, "stored"))?.gaps.map((g) => g.check),
    ).not.toContain("expense_itemization");

    const receiptImage = await createImageFixture(
      ctx.db,
      "expense-itemization-receipt",
    );
    await insertEntityAttachments(ctx.db, {
      entityId: pur.entityId,
      imageId: receiptImage.id,
      role: "attachment",
      documentKind: "receipt",
    });
    expect(await isDirty("expense")).toBe(true);
    await drainFixtureDerivedWrites(ctx.db);
    expect(await isDirty("expense")).toBe(false);
    expect(
      (await readExp(wholeOrder.entityId, "stored"))?.gaps.map((g) => g.check),
    ).toContain("expense_itemization");

    // 3. Itemizing the order (converting to item_line and linking a Product) clears both Purchase and Expense after drain.
    await executeEntityAs(req, "update", {
      entity: "expense",
      id: wholeOrder.output.id,
      data: {
        lineBasis: "item_line",
        productId: product.output.id,
        productQuantity: 1,
      },
    });
    await drainFixtureDerivedWrites(ctx.db);
    expect(await isDirty("purchase")).toBe(false);
    expect(await isDirty("expense")).toBe(false);
    const itemizedPurchase = (
      await loadDataQualities(ctx.db, "purchase", [pur.entityId], "stored")
    ).get(pur.entityId);
    expect(itemizedPurchase?.gaps.map((g) => g.check)).not.toContain(
      "purchase_itemization",
    );
    const itemizedStored = await readExp(wholeOrder.entityId, "stored");
    expect(itemizedStored?.gaps.map((g) => g.check)).not.toContain(
      "expense_itemization",
    );
    expect(itemizedStored?.score).toBe(100);
  });
});
