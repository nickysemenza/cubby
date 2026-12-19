import type { ScoredEntity } from "@cubby/schemas/data-quality";
import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq, getTableColumns, sql } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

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
import { purchase, vendor } from "~/server/db/schema";
import { decision } from "~/server/db/tables/field-provenance";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity, executeEntityAs } from "~/server/entity-kernel/execute";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { requireActor } from "~/server/http/request-context";
import { drainStoredDerived } from "~/server/testing/background-queue";
import {
  createProductFixture,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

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

  it("declares only real physical SQL column names in watched column lists", () => {
    const purchaseSqlCols = new Set(
      Object.values(getTableColumns(purchase)).map((col) => col.name),
    );
    const vendorSqlCols = new Set(
      Object.values(getTableColumns(vendor)).map((col) => col.name),
    );

    const purchaseEntry = qualityDirtyChecks(
      "purchase",
    ).columnScopedTables.find((entry) => entry.table === "Purchase");
    expect(purchaseEntry).toBeDefined();
    expect(purchaseEntry!.columns).toContain("statedTotalMinor");
    expect(purchaseEntry!.columns).not.toContain("notes");
    expect(purchaseEntry!.columns).not.toContain("displayLabel");
    for (const col of purchaseEntry!.columns) {
      expect(purchaseSqlCols.has(col)).toBe(true);
    }

    const expensePurchaseEntry = qualityDirtyChecks(
      "expense",
    ).columnScopedTables.find((entry) => entry.table === "Purchase");
    expect(expensePurchaseEntry).toBeDefined();
    expect(expensePurchaseEntry!.columns).toEqual(
      expect.arrayContaining([
        "deletedAt",
        "vendorId",
        "spendingCategoryId",
        "spendingCategoryOrigin",
        "defaultProjectId",
        "defaultTrade",
      ]),
    );
    for (const col of expensePurchaseEntry!.columns) {
      expect(purchaseSqlCols.has(col)).toBe(true);
    }

    const expenseVendorEntry = qualityDirtyChecks(
      "expense",
    ).columnScopedTables.find((entry) => entry.table === "Vendor");
    expect(expenseVendorEntry).toBeDefined();
    for (const col of expenseVendorEntry!.columns) {
      expect(vendorSqlCols.has(col)).toBe(true);
    }

    const productPurchaseEntry = qualityDirtyChecks(
      "product",
    ).columnScopedTables.find((entry) => entry.table === "Purchase");
    expect(productPurchaseEntry).toBeDefined();
    expect(productPurchaseEntry!.columns).toEqual(["deletedAt", "vendorId"]);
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

    // 1. itemizationExpectation -> purchase stale, expense & product clean
    await executeEntityAs(req, "update", {
      entity: "purchase",
      id: pur.output.id,
      data: { itemizationExpectation: "not_expected" },
    });
    expect(await isDirty("purchase")).toBe(true);
    expect(await isDirty("expense")).toBe(false);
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

    // 4. Inserting a `line-record:*` binding Decision immediately marks STALE.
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

    // 5. Deleting a Decision row (`op = 'delete'`) immediately marks STALE.
    await drainStoredDerived(ctx.db);
    await db.delete(decision).where(eq(decision.id, notesDec!.id));
    expect(await isDirty("purchase")).toBe(true);

    // 6. Broad Decision dirty marker (`DERIVED_BROAD_ENTITY_ID`) immediately marks STALE.
    await drainStoredDerived(ctx.db);
    await db.insert(derivedDirtyTarget).values({
      compute: "table:Decision",
      entityId: DERIVED_BROAD_ENTITY_ID,
      op: "insert",
      columns: null,
    });
    expect(await isDirty("purchase")).toBe(true);
  });
});
