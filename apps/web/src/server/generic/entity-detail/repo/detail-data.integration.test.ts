import { allEntities, entityManifest } from "@cubby/schemas/entity-manifest";
import { entitySummary } from "@cubby/schemas/entity-summary";
import { productCategoryShortcode } from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { eq, sql } from "drizzle-orm";
import { buildEntity } from "tooling/factories/build";
import { createEntity } from "tooling/factories/create";
import { createRepoEntity } from "tooling/factories/repo";
import { buildKernelContext } from "tooling/scenarios/context";
import { withTestDb, TEST_USER_ID } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { unwrapDb } from "~/server/db/helpers/core";
import { auditLog, expense } from "~/server/db/schema";
import { updatePurchaseEventWhere } from "~/server/domains/financial-transaction/repo/purchase-event-mutations";
import { createMealWithEntityId } from "~/server/domains/meal/repo/crud";
import {
  createImageFixture,
  createProductIdentityFixture,
  insertEntityAttachments,
  makeProductInput,
} from "~/server/testing/repo.fixtures";

import { getDetailActivity, getMonthlyExpenseSpend } from "./detail-data";

// Failure modes: gaps disappear; stated totals replace Expense.cost; duplicate
// relation paths multiply spend; unselected relations leak into the timeline;
// equal timestamps skip/repeat events across a cursor; audits sort separately.
describe("declared detail data", () => {
  const ctx = withTestDb();

  it("executes each declared chart and activity path for an absent source", async () => {
    const sources = allEntities.flatMap((entity) => {
      const descriptor = entityManifest[entity];
      const prefix =
        "shortcodePrefix" in descriptor ? descriptor.shortcodePrefix : null;
      return prefix ? [{ entityKind: entity, entityId: `${prefix}2345` }] : [];
    });
    for (const source of sources.filter((source) =>
      entitySummary[source.entityKind].detail.summary.some(
        (slot) => slot.kind === "chart",
      ),
    )) {
      const series = await getMonthlyExpenseSpend(
        ctx.db,
        { source },
        "2026-10-20",
      );
      expect(series).toHaveLength(12);
      expect(series.every((point) => point.cents === 0)).toBe(true);
    }
    for (const source of sources.filter(
      (source) =>
        entitySummary[source.entityKind].detail.activityRelations.length,
    )) {
      expect(await getDetailActivity(ctx.db, { source })).toEqual({
        items: [],
        nextCursor: null,
      });
    }
  });

  it("zero-fills twelve months and sums only distinct live, actual Expense costs", async () => {
    const vendor = await createRepoEntity(ctx, "vendor");
    const context = buildKernelContext(ctx.db, testUserId(TEST_USER_ID));
    const spendingRoot = await createEntity(context, "spendingCategory", {
      name: "Synthetic chart household",
    });
    const tools = await createEntity(context, "spendingCategory", {
      name: "Synthetic chart tools",
      parentId: spendingRoot.id,
    });
    const gifts = await createEntity(context, "spendingCategory", {
      name: "Synthetic chart gifts",
      parentId: spendingRoot.id,
    });
    const category = await createEntity(context, "productCategory", {
      name: "Synthetic chart equipment",
      spendingCategoryMode: "mapped",
      spendingCategoryId: tools.id,
    });
    const child = await createEntity(context, "productCategory", {
      name: "Synthetic chart drills",
      parentId: category.id,
    });
    const product = await createProductIdentityFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic chart drill",
        categoryId: productCategoryShortcode.parse(child.id),
        brandId: vendor.output.id,
      }),
      ctx.actor,
    );
    const purchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-09-08",
      statedTotal: 9000,
    });
    await createRepoEntity(ctx, "expense", {
      trade: "other",
      purchaseId: purchase.output.id,
      date: "2026-09-08",
      cost: 12.34,
      productId: product.id,
    });
    await createRepoEntity(ctx, "expense", {
      trade: "other",
      purchaseId: purchase.output.id,
      date: "2026-09-09",
      cost: -2,
      productId: product.id,
    });
    const plannedPurchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-10-02",
    });
    await createRepoEntity(ctx, "expense", {
      trade: "other",
      purchaseId: plannedPurchase.output.id,
      date: "2026-10-02",
      cost: 100,
      future: true,
      productId: product.id,
    });
    const removed = await createRepoEntity(ctx, "expense", {
      trade: "other",
      purchaseId: purchase.output.id,
      date: "2026-09-10",
      cost: 300,
      productId: product.id,
    });
    await updatePurchaseEventWhere(
      ctx.db,
      "expense",
      { deletedAt: new Date() },
      eq(expense.id, removed.entityId),
    );
    await createRepoEntity(ctx, "expense", {
      trade: "other",
      purchaseId: purchase.output.id,
      productId: product.id,
      date: "2026-09-09",
      cost: 5,
      spendingCategoryId: gifts.id,
    });
    await createRepoEntity(ctx, "expense", {
      trade: "other",
      purchaseId: purchase.output.id,
      date: "2026-09-09",
      cost: 0.66,
      lineKind: "tax",
    });
    const input = {
      source: { entityKind: "vendor" as const, entityId: vendor.output.id },
    };
    const series = await getMonthlyExpenseSpend(ctx.db, input, "2026-10-20");
    expect(series).toEqual(
      Array.from({ length: 12 }, (_, index) => ({
        month:
          index < 2
            ? `2025-${index + 11}`
            : `2026-${String(index - 1).padStart(2, "0")}`,
        cents: index === 10 ? 1600 : 0,
      })),
    );
    // Both taxonomy charts use allocation scope: inherited mappings and shared
    // charges count, while explicit Gifts remains separate from Product identity.
    for (const [entityKind, entityId, cents] of [
      ["productCategory", category.id, 1600],
      ["productCategory", child.id, 1600],
      ["spendingCategory", spendingRoot.id, 1600],
      ["spendingCategory", tools.id, 1081],
      ["spendingCategory", gifts.id, 519],
    ] as const) {
      const categorySeries = await getMonthlyExpenseSpend(
        ctx.db,
        { source: { entityKind, entityId } },
        "2026-10-20",
      );
      expect(categorySeries).toEqual(
        series.map((point) => ({
          ...point,
          cents: point.month === "2026-09" ? cents : 0,
        })),
      );
    }
    const account = await createRepoEntity(ctx, "financialAccount");
    for (const amount of [700, 800]) {
      await createRepoEntity(ctx, "financialTransaction", {
        accountId: account.output.id,
        purchaseId: purchase.output.id,
        amount,
      });
    }
    expect(
      await getMonthlyExpenseSpend(
        ctx.db,
        {
          source: {
            entityKind: "financialAccount",
            entityId: account.output.id,
          },
        },
        "2026-10-20",
      ),
    ).toEqual(series);
    const empty = await createRepoEntity(ctx, "vendor", {
      name: "Empty example vendor",
    });
    expect(
      (
        await getMonthlyExpenseSpend(
          ctx.db,
          { source: { entityKind: "vendor", entityId: empty.output.id } },
          "2026-10-20",
        )
      ).every((point) => point.cents === 0),
    ).toBe(true);
  });

  it("merges opted-in records and audits with stable cursors and entity filtering", async () => {
    const vendor = await createRepoEntity(ctx, "vendor");
    await unwrapDb(ctx.db)
      .delete(auditLog)
      .where(eq(auditLog.entityId, vendor.entityId));
    const purchase = await createRepoEntity(ctx, "purchase", {
      vendorId: vendor.output.id,
      date: "2026-09-08",
      statedTotal: 999,
    });
    const first = await createRepoEntity(ctx, "expense", {
      trade: "other",
      purchaseId: purchase.output.id,
      date: "2026-09-10",
      cost: 3.21,
    });
    const second = await createRepoEntity(ctx, "expense", {
      trade: "other",
      purchaseId: purchase.output.id,
      date: "2026-09-10",
      cost: 4.56,
    });
    // A dated but non-opted-in target must not appear (Vendor.transactions).
    const account = await createRepoEntity(ctx, "financialAccount");
    await createRepoEntity(ctx, "financialTransaction", {
      accountId: account.output.id,
      purchaseId: purchase.output.id,
      transactionDate: "2026-09-15",
      amount: 888,
    });
    await unwrapDb(ctx.db)
      .insert(auditLog)
      .values({
        entityKind: "vendor",
        entityId: vendor.entityId,
        action: "update",
        changes: { name: { from: "Example", to: "Updated example" } },
        userId: ctx.actor.userId,
        createdAt: sql`${"2026-09-09T12:00:00.000900"}::timestamp`,
      });
    await unwrapDb(ctx.db)
      .insert(auditLog)
      .values({
        entityKind: "vendor",
        entityId: vendor.entityId,
        action: "update",
        changes: { notes: { from: null, to: "Example note" } },
        userId: ctx.actor.userId,
        createdAt: sql`${"2026-09-09T12:00:00.000100"}::timestamp`,
      });
    const source = {
      entityKind: "vendor" as const,
      entityId: vendor.output.id,
    };
    const all = await getDetailActivity(ctx.db, { source, limit: 50 });
    expect(
      all.items.map((event) =>
        event.kind === "record" ? event.shortcode : "change",
      ),
    ).toEqual([
      ...[first.output.id, second.output.id].sort().reverse(),
      "change",
      "change",
      purchase.output.id,
    ]);
    // Calendar-date records keep their day; audit instants stay zoned.
    expect(
      all.items.every((event) => event.allDay === (event.kind === "record")),
    ).toBe(true);
    expect(
      all.items
        .filter((event) => event.entity === "expense")
        .map((event) => event.amountCents)
        .sort(),
    ).toEqual([321, 456]);
    expect(
      all.items.find((event) => event.entity === "purchase")?.amountCents,
    ).toBeUndefined();
    const paged: typeof all.items = [];
    let cursor: string | undefined;
    do {
      const page = await getDetailActivity(ctx.db, {
        source,
        limit: 1,
        cursor,
      });
      paged.push(...page.items);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(paged).toEqual(all.items);
    expect(
      (await getDetailActivity(ctx.db, { source, entity: "expense" })).items,
    ).toEqual(all.items.filter((event) => event.entity === "expense"));
  });

  it("gives a named record its canonical cover and leaves change events without one", async () => {
    const meal = await createMealWithEntityId(
      ctx.db,
      buildEntity("meal", {
        date: "2026-11-10",
        name: "Synthetic pictured supper",
      }),
      ctx.actor,
    );
    const photo = await createImageFixture(ctx.db, "meal-activity", {
      capturedAt: new Date("2026-11-10T19:36:45.000Z"),
      filename: "IMG_0019.heic",
    });
    await insertEntityAttachments(ctx.db, {
      entityId: meal.entityId,
      imageId: photo.id,
      sortOrder: 0,
    });
    const page = await getDetailActivity(ctx.db, {
      source: { entityKind: "meal", entityId: meal.output.id },
      limit: 50,
    });
    const pictured = page.items.find(
      (event) => event.kind === "record" && event.shortcode === photo.shortcode,
    );
    expect(pictured?.image?.url).toBe(photo.url);
    expect(
      page.items
        .filter((event) => event.kind === "change")
        .every((event) => event.image === undefined),
    ).toBe(true);
  });
});
