import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { eq } from "drizzle-orm";
import { createRepoEntity } from "tooling/factories/repo";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import {
  expense,
  productCategory,
  purchase,
  runFinding,
} from "~/server/db/schema";
import { discardProductUnits } from "~/server/domains/product/repo/discard";
import { resolveRunFinding } from "~/server/domains/purchase-import/repo/findings";
import {
  linkExpensesToPurchase,
  mergePurchases,
} from "~/server/domains/purchase/repo/purchase";
import {
  applySpendingClassificationReview,
  previewSpendingClassificationReview,
} from "~/server/domains/spending-category/repo/spending-classification-review";
import { mergeVendors } from "~/server/domains/vendor/repo/vendor";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { updateThroughKernel } from "~/server/testing/entity-kernel";
import { createTestRequestContext } from "~/server/testing/request-context";
import { seedRunFinding } from "~/server/testing/run-finding.fixtures";

// A spending category with productExpectation "not_allowed" (a restaurant
// meal) neither expects nor accepts a Product. Failure modes: a Product is
// linked to a restaurant meal; groceries ("not_expected") lose the ability to
// link Products; a line-level category override cannot escape the inherited
// category; a category is moved to not_allowed while Expenses in it still
// link Products; a write that reclassifies existing lines without touching
// them (attaching a line to another Purchase, a Vendor becoming a
// restaurant, merging into a restaurant Vendor, a merge carrying a category
// onto the keeper's own lines, an import finding relinking a Product, a
// discard line) commits a forbidden link; or a valid Vendor correction with
// its own category override is refused mid-write.
describe("not_allowed product expectation", () => {
  const ctx = withTestDb();

  async function seed() {
    const restaurants = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: `Example restaurants ${crypto.randomUUID()}`,
      productExpectation: "not_allowed",
    });
    const groceries = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: `Example groceries ${crypto.randomUUID()}`,
      productExpectation: "not_expected",
    });
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Example noodle bar ${crypto.randomUUID()}`,
    });
    const purchaseIn = (category: typeof restaurants) =>
      insertWithShortcode(ctx.db, "purchase", {
        vendorId: vendor.id,
        date: "2026-09-21",
        spendingCategoryId: category.id,
        spendingCategoryOrigin: "manual",
        defaultTrade: "other",
      });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: `Example chili crisp ${crypto.randomUUID()}`,
      brandId: null,
    });
    return { restaurants, groceries, purchaseIn, product };
  }

  const line = (
    purchaseCode: string,
    productCode: string | null,
    spendingCategoryCode: string | null = null,
  ) =>
    createRepoEntity(ctx, "expense", {
      purchaseId: purchaseCode,
      name: "Order line",
      cost: 12,
      date: "2026-09-21",
      costType: "materials",
      trade: "other",
      productId: productCode,
      productQuantity: productCode ? 1 : null,
      spendingCategoryId: spendingCategoryCode,
    });

  it("refuses a Product on a restaurant meal and allows one on groceries", async () => {
    const { restaurants, groceries, purchaseIn, product } = await seed();
    const meal = await purchaseIn(restaurants);
    await expect(line(meal.shortcode, product.shortcode)).rejects.toThrow(
      /does not allow/i,
    );
    // The meal itself, with no Product, books fine.
    await line(meal.shortcode, null);
    const shop = await purchaseIn(groceries);
    await line(shop.shortcode, product.shortcode);
  });

  it("lets a line-level category override hold a Product on a restaurant order", async () => {
    const { restaurants, groceries, purchaseIn, product } = await seed();
    const meal = await purchaseIn(restaurants);
    const { output } = await line(
      meal.shortcode,
      product.shortcode,
      groceries.shortcode,
    );
    expect(output.productId).toBe(product.shortcode);
  });

  it("refuses moving a category to not_allowed while an Expense in it links a Product", async () => {
    const { groceries, purchaseIn, product } = await seed();
    const shop = await purchaseIn(groceries);
    await line(shop.shortcode, product.shortcode);
    await expect(
      updateThroughKernel(
        ctx.db,
        ctx.actor,
        "spendingCategory",
        groceries.shortcode,
        {
          productExpectation: "not_allowed",
        },
      ),
    ).rejects.toThrow(/does not allow/i);
  });

  it("refuses attaching a Product line to a restaurant Purchase", async () => {
    const { restaurants, groceries, purchaseIn, product } = await seed();
    const shop = await purchaseIn(groceries);
    const { output } = await line(shop.shortcode, product.shortcode);
    const meal = await purchaseIn(restaurants);
    await expect(
      linkExpensesToPurchase(
        ctx.db,
        { purchaseId: meal.shortcode, expenseIds: [output.id] },
        ctx.actor,
      ),
    ).rejects.toThrow(/does not allow/i);
  });

  // A restaurant Vendor's default classifies its food lines (vendor food
  // context), so food bought from a grocer moves with the Vendor.
  async function foodLineAt(vendorName: string) {
    const { restaurants } = await seed();
    const [root] = await getDb(ctx.db)
      .select({ id: productCategory.id })
      .from(productCategory)
      .where(eq(productCategory.feature, "food"))
      .limit(1);
    const food = await insertWithShortcode(ctx.db, "productCategory", {
      name: `Example pantry ${crypto.randomUUID()}`,
      parentId: root?.id ?? null,
    });
    const product = await insertWithShortcode(ctx.db, "product", {
      name: `Example noodles ${crypto.randomUUID()}`,
      brandId: null,
      categoryId: food.id,
    });
    const grocer = await insertWithShortcode(ctx.db, "vendor", {
      name: `${vendorName} ${crypto.randomUUID()}`,
      spendingProfile: "food_retail",
    });
    const order = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: grocer.id,
      date: "2026-09-21",
      defaultTrade: "other",
    });
    const { output } = await line(order.shortcode, product.shortcode);
    return { restaurants, grocer, expenseCode: output.id };
  }

  it("refuses turning a Vendor with food lines into a restaurant that forbids Products", async () => {
    const { restaurants, grocer } = await foodLineAt("Example grocer");
    const request = {
      action: "vendor" as const,
      vendorId: parseShortcodeFor("vendor", grocer.shortcode),
      spendingProfile: "restaurant" as const,
      defaultSpendingCategoryId: parseShortcodeFor(
        "spendingCategory",
        restaurants.shortcode,
      ),
    };
    const preview = await previewSpendingClassificationReview(ctx.db, request);
    const context = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
    );
    await expect(
      applySpendingClassificationReview(context, {
        request,
        fingerprint: preview.fingerprint,
      }),
    ).rejects.toThrow(/does not allow/i);
  });

  it("refuses merging a Vendor with food lines into a restaurant that forbids Products", async () => {
    const { restaurants, grocer } = await foodLineAt("Example market");
    const keeper = await insertWithShortcode(ctx.db, "vendor", {
      name: `Example diner ${crypto.randomUUID()}`,
      spendingProfile: "restaurant",
      defaultSpendingCategoryId: restaurants.id,
    });
    await expect(
      mergeVendors(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [grocer.shortcode] },
        ctx.actor,
      ),
    ).rejects.toThrow(/does not allow/i);
  });

  it("refuses a Purchase merge that carries a restaurant category onto the keeper's Product line", async () => {
    const { restaurants, product } = await seed();
    const vendor = await insertWithShortcode(ctx.db, "vendor", {
      name: `Example cafe ${crypto.randomUUID()}`,
    });
    const keeper = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-21",
      defaultTrade: "other",
    });
    await line(keeper.shortcode, product.shortcode);
    const meal = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: vendor.id,
      date: "2026-09-21",
      spendingCategoryId: restaurants.id,
      spendingCategoryOrigin: "manual",
      defaultTrade: "other",
    });
    await line(meal.shortcode, null);
    await expect(
      mergePurchases(
        ctx.db,
        { keepId: keeper.shortcode, mergeIds: [meal.shortcode] },
        ctx.actor,
      ),
    ).rejects.toThrow(/does not allow/i);
  });

  it("settles a separate missing Product finding when applying a relink", async () => {
    const { groceries, purchaseIn, product } = await seed();
    const order = await purchaseIn(groceries);
    const item = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: order.id,
      name: "Synthetic grocery",
      cost: 100n,
      date: "2026-09-21",
      lineKind: "principal",
      costType: "materials",
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: "Synthetic owner",
      kind: "member",
      userId: ctx.actor.userId,
    });
    const shared = {
      ledgerPartyId: party.id,
      entityKind: "expense" as const,
      entityId: item.id,
      kind: "product_unresolved" as const,
    };
    const missing = await seedRunFinding(ctx.db, {
      ...shared,
      summary: "The item has no Product.",
      proposedFix: null,
      evidenceFingerprint: "audit:missing-product:synthetic",
    });
    const relink = await seedRunFinding(ctx.db, {
      ...shared,
      summary: "Link this Product.",
      proposedFix: {
        kind: "relink_product" as const,
        expenseId: item.id,
        productId: product.id,
      },
      evidenceFingerprint: "synthetic-relink",
    });
    if (!missing || !relink) throw new Error("Synthetic findings missing");
    await resolveRunFinding(
      ctx.db,
      { id: relink.id, action: "apply" },
      ctx.actor,
    );
    const rows = await getDb(ctx.db).select().from(runFinding);
    expect(rows.find((row) => row.id === missing.id)?.status).toBe("applied");
    expect(rows.find((row) => row.id === relink.id)?.status).toBe("applied");
  });

  it("refuses applying an import finding that relinks a Product onto a restaurant meal", async () => {
    const { restaurants, purchaseIn, product } = await seed();
    const meal = await purchaseIn(restaurants);
    const lunch = await insertWithShortcode(ctx.db, "expense", {
      purchaseId: meal.id,
      name: "Lunch",
      cost: 1200n,
      date: "2026-09-21",
      costType: "materials",
      trade: "other",
      lineKind: "principal",
      lineBasis: "item_line",
    });
    const party = await insertWithShortcode(ctx.db, "ledgerParty", {
      name: `Example member ${crypto.randomUUID()}`,
      kind: "member",
      userId: ctx.actor.userId,
    });
    const finding = await seedRunFinding(ctx.db, {
      ledgerPartyId: party.id,
      entityKind: "expense",
      entityId: lunch.id,
      kind: "wrong_product",
      summary: "The line names a pantry Product.",
      proposedFix: {
        kind: "relink_product",
        expenseId: lunch.id,
        productId: product.id,
      },
      evidenceFingerprint: crypto.randomUUID(),
    });
    if (!finding) throw new Error("test setup: finding not inserted");
    await expect(
      resolveRunFinding(ctx.db, { id: finding.id, action: "apply" }, ctx.actor),
    ).rejects.toThrow(/does not allow/i);
  });

  it("accepts moving a food line to a restaurant Vendor with its own category override", async () => {
    const { restaurants, grocer, expenseCode } = await foodLineAt(
      "Example corner store",
    );
    const groceries = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: `Example groceries ${crypto.randomUUID()}`,
      productExpectation: "not_expected",
    });
    const diner = await insertWithShortcode(ctx.db, "vendor", {
      name: `Example diner ${crypto.randomUUID()}`,
      spendingProfile: "restaurant",
      defaultSpendingCategoryId: restaurants.id,
    });
    expect(grocer.id).not.toBe(diner.id);
    await updateThroughKernel(ctx.db, ctx.actor, "expense", expenseCode, {
      vendor: diner.name,
      spendingCategoryId: groceries.shortcode,
    });
    const [moved] = await getDb(ctx.db)
      .select({ vendorId: purchase.vendorId })
      .from(expense)
      .innerJoin(purchase, eq(purchase.id, expense.purchaseId))
      .where(eq(expense.shortcode, expenseCode));
    expect(moved?.vendorId).toBe(diner.id);
  });

  it("refuses discarding a Product whose category maps to spending that forbids one", async () => {
    const { restaurants } = await seed();
    const prepared = await insertWithShortcode(ctx.db, "productCategory", {
      name: `Example prepared meals ${crypto.randomUUID()}`,
      spendingCategoryMode: "mapped",
      spendingCategoryId: restaurants.id,
    });
    const meal = await insertWithShortcode(ctx.db, "product", {
      name: `Example meal kit ${crypto.randomUUID()}`,
      brandId: null,
      categoryId: prepared.id,
    });
    await expect(
      discardProductUnits(
        ctx.db,
        {
          productId: meal.id,
          quantity: 1,
          date: "2026-09-22",
          trade: "other",
          reason: null,
          inventoryEntryId: null,
        },
        ctx.actor,
      ),
    ).rejects.toThrow(/does not allow/i);
  });
});
