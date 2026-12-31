import { testUserId } from "@cubby/schemas/testing";
import { eq, sql } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createRepoEntity } from "tooling/factories/repo";
import { TEST_USER_ID, withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { createExpense } from "~/domains/expense/server/repo/crud";
import { createPlanting } from "~/domains/garden/server/repo/garden";
import { createMealWithEntityId } from "~/domains/meal/server/repo/crud";
import { attachPurchaseProducts } from "~/domains/purchase/server/repo/purchase-products";
import { createVendor } from "~/domains/vendor/server/repo/vendor";
import {
  getDb,
  unwrapDb,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import { ledgerParty, product, user } from "~/server/db/schema";
import { createTraversalScope } from "~/server/generic/relatedness/repo/traversal";
import {
  createImageFixture,
  createPlantFixture,
  createProductIdentityFixture,
  insertEntityAttachments,
  makeExpenseInput,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import {
  compiledConnectedRoutes,
  getConnectedRecords,
  getConnectedRecordsPreview,
} from "./connected-records";
import { loadRelatedBranch } from "./related-view";

describe("complete connected record tables", () => {
  const ctx = withTestDb();

  it("connects split card settlements to itemized and explicit products and vendors in both directions", async () => {
    const firstVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic tools",
    });
    const secondVendor = await createRepoEntity(ctx, "vendor", {
      name: "Synthetic supplies",
    });
    const first = await createRepoEntity(ctx, "purchase", {
      vendorId: firstVendor.output.id,
    });
    const second = await createRepoEntity(ctx, "purchase", {
      vendorId: secondVendor.output.id,
    });
    const explicit = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic drill" }),
      ctx.actor,
    );
    const itemized = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Synthetic fasteners" }),
      ctx.actor,
    );
    await attachPurchaseProducts(
      ctx.db,
      first.entityId,
      [explicit.entityId],
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Synthetic line",
        purchaseId: second.output.id,
        productId: itemized.id,
      }),
      ctx.actor,
    );
    // Two evidence paths to one product must not duplicate its connected row.
    await attachPurchaseProducts(
      ctx.db,
      second.entityId,
      [itemized.entityId],
      ctx.actor,
    );
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
    });
    const transaction = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-10-01",
      amount: 30,
      merchant: "Synthetic tools",
      purchaseId: null,
      allocations: [
        { purchaseId: first.output.id, amount: 10 },
        { purchaseId: second.output.id, amount: 20 },
      ],
    });
    const unrelated = await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      kind: "purchase",
      status: "posted",
      postedDate: "2026-10-01",
      amount: 30,
      merchant: "Synthetic tools",
      purchaseId: null,
    });
    const source = {
      entityKind: "financialTransaction" as const,
      entityId: transaction.output.id,
    };
    const products = await getConnectedRecords(ctx.db, {
      source,
      viewKey: "entity:product",
    });
    expect(products.items.map((item) => item.target.entityId).sort()).toEqual(
      [explicit.id, itemized.id].sort(),
    );
    expect(
      products.items.find((item) => item.target.entityId === explicit.id)
        ?.paths,
    ).toEqual(
      expect.arrayContaining([
        expect.arrayContaining([
          expect.objectContaining({
            entityKind: "purchase",
            entityId: first.output.id,
          }),
        ]),
      ]),
    );
    expect(
      products.items
        .find((item) => item.target.entityId === itemized.id)
        ?.paths.map((path) => path.map((node) => node.entityKind)),
    ).toEqual(
      expect.arrayContaining([
        ["financialTransaction", "purchase", "expense", "product"],
        ["financialTransaction", "purchase", "product"],
      ]),
    );
    const context = await getConnectedRecordsPreview(ctx.db, {
      source,
      scope: "context",
    });
    expect(
      context.views.find((view) => view.targetEntity === "product")?.totalCount,
    ).toBe(2);
    expect(
      context.views.find((view) => view.targetEntity === "vendor")?.totalCount,
    ).toBe(2);
    const vendors = await getConnectedRecords(ctx.db, {
      source,
      viewKey: "entity:vendor",
    });
    expect(vendors.items.map((item) => item.target.entityId).sort()).toEqual(
      [firstVendor.output.id, secondVendor.output.id].sort(),
    );
    for (const record of [
      { entityKind: "product" as const, entityId: explicit.id },
      { entityKind: "product" as const, entityId: itemized.id },
      { entityKind: "vendor" as const, entityId: firstVendor.output.id },
      { entityKind: "vendor" as const, entityId: secondVendor.output.id },
    ]) {
      const reverse = await getConnectedRecords(ctx.db, {
        source: record,
        viewKey: "entity:financialTransaction",
      });
      expect(reverse.items.map((item) => item.target.entityId)).toEqual([
        transaction.output.id,
      ]);
    }
    const unlinked = await getConnectedRecordsPreview(ctx.db, {
      source: {
        entityKind: "financialTransaction",
        entityId: unrelated.output.id,
      },
    });
    expect(
      unlinked.views
        .filter(
          (view) =>
            view.targetEntity === "vendor" || view.targetEntity === "product",
        )
        .every((view) => view.totalCount === 0),
    ).toBe(true);
  });

  it("queries sources without a soft-delete column", async () => {
    const page = await getConnectedRecords(ctx.db, {
      source: { entityKind: "run", entityId: "RUN-EXAMPLE" },
      viewKey: "products",
    });
    expect(page.totalCount).toBe(0);
  });

  it("follows a planting task's inherited project assignment", async () => {
    const plant = await createPlantFixture(
      ctx.db,
      { name: "Inherited crop" },
      ctx.actor,
    );
    const project = await createRepoEntity(ctx, "project", {
      name: "Inherited project",
    });
    const parent = await createRepoEntity(ctx, "task", {
      name: "Parent work",
      trade: "other",
      projectId: project.output.id,
    });
    const child = await createRepoEntity(ctx, "task", {
      name: "Child work",
      trade: "other",
      parentTaskId: parent.output.id,
    });
    await createPlanting(
      ctx.db,
      { plantId: plant.id, taskId: child.output.id, status: "planned" },
      ctx.actor,
    );

    const result = await getConnectedRecords(ctx.db, {
      source: { entityKind: "plant", entityId: plant.id },
      viewKey: "projects",
    });
    expect(
      result.items.find((item) => item.target.entityId === project.output.id)
        ?.paths,
    ).toEqual(
      expect.arrayContaining([
        expect.arrayContaining([
          expect.objectContaining({ entityKind: "planting" }),
          expect.objectContaining({
            entityKind: "task",
            entityId: child.output.id,
          }),
        ]),
      ]),
    );
  });

  it("pages distinct Plant purchases and preserves every actual record path", async () => {
    const plant = await createPlantFixture(
      ctx.db,
      { name: "Example crop" },
      ctx.actor,
    );
    const seed = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Example seeds", growsPlantId: plant.id }),
      ctx.actor,
    );
    const starter = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({ name: "Example starter", growsPlantId: plant.id }),
      ctx.actor,
    );
    const vendor = await createVendor(
      ctx.db,
      {
        defaultSpendingCategoryId: null,
        spendingProfile: "unspecified",
        kind: "business",
        aliases: [],
        name: "Example supplier",
        website: null,
        orderUrlTemplate: null,
        itemizationExpectation: null,
        orderEvidence: null,
        orderEmailSenders: [],
        browserDomains: [],
        returnWindowDays: null,
        agentHints: {
          ordersListUrl: null,
          pagination: null,
          orderLinkPattern: null,
          trackingUrlTemplate: null,
          notes: [],
        },
        notes: null,
      },
      ctx.actor,
    );
    const purchase = async (orderId: string) =>
      createRepoEntity(ctx, "purchase", {
        vendorId: vendor.output.id,
        orderId,
        displayLabel: orderId,
        date: "2026-09-08",
        statedTotal: 10,
        notes: null,
      });
    const first = await purchase("example-order-one");
    const second = await purchase("example-order-two");
    await attachPurchaseProducts(
      ctx.db,
      first.entityId,
      [seed.entityId],
      ctx.actor,
    );
    await attachPurchaseProducts(
      ctx.db,
      second.entityId,
      [starter.entityId],
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Example seed line",
        productId: seed.id,
        purchaseId: first.output.id,
      }),
      ctx.actor,
    );
    await createExpense(
      ctx.db,
      makeExpenseInput({
        name: "Example second seed line",
        productId: seed.id,
        purchaseId: first.output.id,
      }),
      ctx.actor,
    );

    const source = { entityKind: "plant" as const, entityId: plant.id };
    const page1 = await getConnectedRecords(ctx.db, {
      source,
      viewKey: "purchases",
      limit: 1,
      offset: 0,
    });
    const page2 = await getConnectedRecords(ctx.db, {
      source,
      viewKey: "purchases",
      limit: 1,
      offset: 1,
    });
    expect(page1.totalCount).toBe(2);
    expect(page2.totalCount).toBe(2);
    expect(
      new Set(
        [...page1.items, ...page2.items].map((item) => item.target.entityId),
      ),
    ).toEqual(new Set([first.output.id, second.output.id]));
    const firstRecord = [...page1.items, ...page2.items].find(
      (item) => item.target.entityId === first.output.id,
    );
    expect(firstRecord?.shortestHops).toBe(2);
    expect(
      firstRecord?.paths.map((path) => path.map((node) => node.entityKind)),
    ).toEqual(
      expect.arrayContaining([
        ["plant", "product", "purchase"],
        ["plant", "product", "expense", "purchase"],
      ]),
    );
    expect(firstRecord?.paths.filter((path) => path.length === 4)).toHaveLength(
      2,
    );

    const vendorProducts = await loadRelatedBranch(ctx.db, {
      relationKey: "vendor.products",
      sourceId: vendor.output.id,
      offset: 0,
      limit: 25,
    });
    expect(vendorProducts.totalCount).toBe(1);
    expect(vendorProducts.items.map((item) => item.id)).toEqual([seed.id]);
    const exhaustedBranch = await loadRelatedBranch(ctx.db, {
      relationKey: "vendor.products",
      sourceId: vendor.output.id,
      offset: 1,
      limit: 25,
    });
    expect(exhaustedBranch).toMatchObject({
      totalCount: 1,
      items: [],
      nextOffset: null,
    });

    // The detail page reads every view at once: totals stay complete while
    // rows stop at the preview limit, in manifest order.
    const preview = await getConnectedRecordsPreview(ctx.db, {
      source,
      limit: 1,
    });
    const purchases = preview.views.find(
      (view) => view.targetEntity === "purchase",
    );
    expect(purchases?.totalCount).toBe(2);
    expect(purchases?.items).toEqual(page1.items);

    await getDb(ctx.db)
      .update(product)
      .set({ deletedAt: new Date() })
      .where(eq(product.id, starter.entityId));
    const afterDelete = await getConnectedRecords(ctx.db, {
      source,
      viewKey: "purchases",
    });
    expect(afterDelete.totalCount).toBe(1);
    expect(afterDelete.items[0]?.target.entityId).toBe(first.output.id);
  });

  it("includes the claimed member's profile image in Connections", async () => {
    const member = await createRepoEntity(ctx, "ledgerParty", {
      kind: "member",
      name: "Synthetic member",
    });
    const account = await createRepoEntity(ctx, "financialAccount", {
      name: "Synthetic card",
      identity: { kind: "credit_card", network: "visa" },
      ledgerPartyId: member.output.id,
    });
    const image = "https://example.com/member.png";
    const db = getDb(ctx.db);
    await db.update(user).set({ image }).where(eq(user.id, TEST_USER_ID));
    await db
      .update(ledgerParty)
      .set({ userId: testUserId(TEST_USER_ID) })
      .where(eq(ledgerParty.id, member.entityId));

    const preview = await getConnectedRecordsPreview(ctx.db, {
      source: { entityKind: "financialAccount", entityId: account.output.id },
    });

    expect(
      preview.views.find((view) => view.targetEntity === "ledgerParty")
        ?.items[0]?.target,
    ).toMatchObject({ entityId: member.output.id, image: { url: image } });
  });

  it("attaches each record's canonical cover and omits it when the record has none", async () => {
    const meal = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", {
        date: "2026-11-10",
        name: "Synthetic stir fried rice cakes",
      }),
      ctx.actor,
    );
    const photo = await createImageFixture(ctx.db, "meal-evidence", {
      capturedAt: new Date("2026-11-10T19:36:45.000Z"),
      filename: "IMG_0019.heic",
    });
    const manual = await createImageFixture(ctx.db, "meal-manual", {
      contentType: "application/pdf",
      filename: "manual.pdf",
    });
    await insertEntityAttachments(ctx.db, [
      { entityId: meal.entityId, imageId: photo.id, sortOrder: 0 },
      { entityId: meal.entityId, imageId: manual.id, sortOrder: 1 },
    ]);
    const evidence = await getConnectedRecords(ctx.db, {
      source: { entityKind: "meal", entityId: meal.output.id },
      viewKey: "relation:images",
    });
    const item = evidence.items.find(
      (row) => row.target.entityId === photo.shortcode,
    );
    expect(item?.target.image?.url).toBe(photo.url);
    expect(
      item?.paths.flat().find((node) => node.entityKind === "image")?.image
        ?.url,
    ).toBe(photo.url);
    // The meal's canonical cover is the attached photo, so the path chip
    // carries the same URL.
    expect(
      item?.paths.flat().find((node) => node.entityKind === "meal")?.image?.url,
    ).toBe(photo.url);
    expect(
      evidence.items.find((row) => row.target.entityId === manual.shortcode)
        ?.target.image,
    ).toBeUndefined();
  });

  it("plans Product -> Email connected reads without outer Email pull-up or SourceOrderObservation seq scan", async () => {
    const routes = await compiledConnectedRoutes("product", "entity:email");
    const expenseRoute = routes.find((route) =>
      route.nodes.some((node) => node.entity === "expense"),
    );
    expect(expenseRoute).toBeDefined();

    const scope = createTraversalScope("connected_source");
    const query = sql`EXPLAIN (FORMAT JSON)
      WITH connected_source AS MATERIALIZED (
        SELECT * FROM "Product" s WHERE s."shortcode" = ${"PRD-PLAN"} AND s."deletedAt" IS NULL
      )
      SELECT DISTINCT s.id, t.id
      FROM connected_source s
      ${scope.joins(expenseRoute!.traversal)}`;

    const planRoot = await withTransactionDatabase(
      ctx.db,
      async (tx) => {
        const client = unwrapDb(tx);
        await client.execute(sql`SET LOCAL enable_seqscan = off`);
        const rows = await client.execute<{
          "QUERY PLAN": Array<{ Plan: Record<string, unknown> }>;
        }>(query, "objects");
        return rows[0]?.["QUERY PLAN"]?.[0]?.Plan;
      },
      { accessMode: "read only" },
    );
    expect(planRoot).toBeDefined();

    const allNodes: Record<string, unknown>[] = [];
    const outerEmailScans: Record<string, unknown>[] = [];
    const containsRelation = (
      node: Record<string, unknown>,
      relation: string,
    ): boolean => {
      if (node["Relation Name"] === relation) return true;
      const children = node.Plans;
      return (
        Array.isArray(children) &&
        children.some(
          (child) =>
            child &&
            typeof child === "object" &&
            containsRelation(child as Record<string, unknown>, relation),
        )
      );
    };
    const visit = (
      node: Record<string, unknown>,
      insidePurchaseLoop: boolean,
    ) => {
      allNodes.push(node);
      if (!insidePurchaseLoop && node["Relation Name"] === "Email") {
        outerEmailScans.push(node);
      }
      const children = node.Plans;
      if (!Array.isArray(children)) return;
      const isPurchaseLateralLoop =
        node["Node Type"] === "Nested Loop" &&
        children.some(
          (child) =>
            child &&
            typeof child === "object" &&
            (child as Record<string, unknown>)["Parent Relationship"] ===
              "Outer" &&
            containsRelation(child as Record<string, unknown>, "Purchase"),
        );
      for (const child of children) {
        if (!child || typeof child !== "object") continue;
        const childNode = child as Record<string, unknown>;
        const childInside =
          insidePurchaseLoop ||
          (isPurchaseLateralLoop &&
            childNode["Parent Relationship"] === "Inner");
        visit(childNode, childInside);
      }
    };
    visit(planRoot!, false);

    // SourceOrderObservation must resolve via index (never forced into Seq Scan
    // by an unindexable OR disjunction).
    const sooSeqScans = allNodes.filter(
      (node) =>
        node["Relation Name"] === "SourceOrderObservation" &&
        node["Node Type"] === "Seq Scan",
    );
    expect(sooSeqScans).toEqual([]);
    const sooIndexScans = allNodes.filter(
      (node) =>
        node["Relation Name"] === "SourceOrderObservation" &&
        node["Index Name"] === "SourceOrderObservation_purchase_idx",
    );
    expect(sooIndexScans.length).toBeGreaterThanOrEqual(2);

    // Every Email scan must stay strictly inside the lateral Nested Loop driven
    // by Purchase, never lifted above it into a Cartesian join.
    expect(outerEmailScans).toEqual([]);
  });
});
