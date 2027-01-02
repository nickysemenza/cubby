import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { findOrCreateVendor } from "~/domains/vendor/server/repo/vendor";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";

import { loadExpenseProvenance } from "./provenance";

describe("loadExpenseProvenance spending category resolution", () => {
  const ctx = withTestDb();

  it("reports mapped product-category and purchase-default spending categories instead of Uncategorized", async () => {
    const clothing = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic Clothing",
    });
    const dining = await insertWithShortcode(ctx.db, "spendingCategory", {
      name: "Synthetic Dining",
    });
    const apparelCategory = await insertWithShortcode(
      ctx.db,
      "productCategory",
      {
        name: "Synthetic Apparel",
        spendingCategoryMode: "mapped",
        spendingCategoryId: clothing.id,
      },
    );
    const brandId = await findOrCreateVendor(ctx.db, "Synthetic Outfitters");
    const product = await insertWithShortcode(ctx.db, "product", {
      name: "Synthetic Jacket",
      brandId,
      categoryId: apparelCategory.id,
    });
    const mappedExpense = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic Jacket Line",
      productId: product.id,
      cost: 8500n,
      costType: "materials",
      date: "2026-06-10",
      lineKind: "principal",
    });

    const mappedProv = await loadExpenseProvenance(
      { db: ctx.db, actorContext: ctx.actor },
      mappedExpense.id,
      { entityKind: "expense", entityId: mappedExpense.shortcode },
      new Map(),
    );
    const mappedFact = mappedProv.facts.find(
      (fact) => fact.id === "spending-category",
    );
    expect(mappedFact?.effectiveValue).toBe("Synthetic Clothing");
    expect(mappedFact?.state).toBe("resolved");
    expect(mappedFact?.candidates).toContainEqual(
      expect.objectContaining({
        layerKey: "policy",
        value: "Synthetic Clothing",
        status: "won",
        entityRef: {
          entityKind: "spendingCategory",
          entityId: clothing.shortcode,
        },
      }),
    );

    const purchase = await insertWithShortcode(ctx.db, "purchase", {
      vendorId: brandId,
      date: "2026-06-12",
      spendingCategoryId: dining.id,
    });
    const inheritedExpense = await insertWithShortcode(ctx.db, "expense", {
      name: "Synthetic Lunch Line",
      purchaseId: purchase.id,
      cost: 2400n,
      costType: "materials",
      date: "2026-06-12",
      lineKind: "principal",
    });

    const inheritedProv = await loadExpenseProvenance(
      { db: ctx.db, actorContext: ctx.actor },
      inheritedExpense.id,
      { entityKind: "expense", entityId: inheritedExpense.shortcode },
      new Map(),
    );
    const inheritedFact = inheritedProv.facts.find(
      (fact) => fact.id === "spending-category",
    );
    expect(inheritedFact?.effectiveValue).toBe("Synthetic Dining");
    expect(inheritedFact?.state).toBe("resolved");
    expect(inheritedFact?.candidates).toContainEqual(
      expect.objectContaining({
        layerKey: "policy",
        value: "Synthetic Dining",
        status: "won",
        entityRef: {
          entityKind: "spendingCategory",
          entityId: dining.shortcode,
        },
      }),
    );
  });
});
