import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, eq, inArray, isNull } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vitest";

import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { notDeleted } from "~/server/db/helpers/predicates";
import { relationalSql } from "~/server/db/helpers/relational-sql";
import { amountToColumns } from "~/server/db/helpers/transform";
import { getRelationalDb } from "~/server/db/relational";
import { ingredient, mealFoodEntry } from "~/server/db/schema";
import { mergeIngredients } from "~/server/domains/ingredient/repo/merge";
import {
  deleteLedgerParties,
  mergeLedgerParties,
} from "~/server/domains/ledger-party/repo/ledger-party";
import {
  mergeProducts,
  previewMergeProducts,
} from "~/server/domains/product/repo/merge";
import { findOrCreateVendor } from "~/server/domains/vendor/repo/vendor";

describe("meal food entry lifecycle", () => {
  const ctx = withTestDb();

  const seedMeal = () =>
    insertWithShortcode(ctx.db, "meal", { date: "2026-09-14" });
  const seedParty = (name: string) =>
    insertWithShortcode(ctx.db, "ledgerParty", { name, kind: "member" });
  const seedProduct = async (name: string) =>
    insertWithShortcode(ctx.db, "product", {
      name,
      brandId: await findOrCreateVendor(ctx.db, "Lifecycle fixture"),
    });
  const seedIngredient = (name: string) =>
    insertWithShortcode(ctx.db, "ingredient", { name });
  const omitAmount = <T extends { amount?: unknown }>({
    amount: _amount,
    ...rest
  }: T) => rest;
  const seedProductEntry = async (args: {
    mealId: Awaited<ReturnType<typeof seedMeal>>["id"];
    ledgerPartyId: Awaited<ReturnType<typeof seedParty>>["id"];
    productId: Awaited<ReturnType<typeof seedProduct>>["id"];
    amount?: { value: number; unit: string };
  }) =>
    insertAndReturn(ctx.db, mealFoodEntry, {
      ...omitAmount(args),
      ...amountToColumns(args.amount ?? { value: 1, unit: "g" }),
      sourceKind: "product",
    });
  const seedIngredientEntry = async (args: {
    mealId: Awaited<ReturnType<typeof seedMeal>>["id"];
    ledgerPartyId: Awaited<ReturnType<typeof seedParty>>["id"];
    ingredientId: Awaited<ReturnType<typeof seedIngredient>>["id"];
    amount?: { value: number; unit: string };
  }) =>
    insertAndReturn(ctx.db, mealFoodEntry, {
      ...omitAmount(args),
      ...amountToColumns(args.amount ?? { value: 1, unit: "g" }),
      sourceKind: "ingredient",
    });

  it("re-points live and removed ingredient entries during a hard-delete merge", async () => {
    const [meal, party, keep, lose] = await Promise.all([
      seedMeal(),
      seedParty("Ingredient merge eater"),
      seedIngredient("Ingredient keeper"),
      seedIngredient("Ingredient loser"),
    ]);
    const [liveEntry, removedEntry] = await Promise.all([
      seedIngredientEntry({
        mealId: meal.id,
        ledgerPartyId: party.id,
        ingredientId: lose.id,
        amount: { value: 2.5, unit: "tbsp" },
      }),
      seedIngredientEntry({
        mealId: meal.id,
        ledgerPartyId: party.id,
        ingredientId: lose.id,
        amount: { value: 3, unit: "pinch" },
      }),
    ]);
    await getDb(ctx.db)
      .update(mealFoodEntry)
      .set({ deletedAt: new Date() })
      .where(eq(mealFoodEntry.id, removedEntry.id));

    await mergeIngredients(
      ctx.db,
      { keepId: keep.shortcode, mergeIds: [lose.shortcode] },
      ctx.actor,
    );

    const moved = await getDb(ctx.db)
      .select({
        id: mealFoodEntry.id,
        ingredientId: mealFoodEntry.ingredientId,
        amountValue: mealFoodEntry.amountValue,
        amountUnit: mealFoodEntry.amountUnit,
        deletedAt: mealFoodEntry.deletedAt,
      })
      .from(mealFoodEntry)
      .where(inArray(mealFoodEntry.id, [liveEntry.id, removedEntry.id]));
    expect(moved).toEqual(
      expect.arrayContaining([
        {
          id: liveEntry.id,
          ingredientId: keep.id,
          amountValue: 2.5,
          amountUnit: "tbsp",
          deletedAt: null,
        },
        {
          id: removedEntry.id,
          ingredientId: keep.id,
          amountValue: 3,
          amountUnit: "pinch",
          deletedAt: expect.any(Date),
        },
      ]),
    );
    await expect(
      getRelationalDb(ctx.db).query.ingredient.findFirst({
        where: {
          RAW: (table: PgTable) =>
            relationalSql(table, eq(ingredient.id, lose.id)),
        },
      }),
    ).resolves.toBeUndefined();
  });

  it("re-points product entries during merge without changing the amount", async () => {
    const [meal, party, keep, lose] = await Promise.all([
      seedMeal(),
      seedParty("Product merge eater"),
      seedProduct("Product keeper"),
      seedProduct("Product loser"),
    ]);
    const entry = await seedProductEntry({
      mealId: meal.id,
      ledgerPartyId: party.id,
      productId: lose.id,
      amount: { value: 42.5, unit: "g" },
    });

    const preview = await previewMergeProducts(ctx.db, {
      keepId: keep.id,
      mergeIds: [lose.id],
    });
    expect(preview.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "repoint-meal-food-entries",
          total: 1,
        }),
      ]),
    );
    await mergeProducts(
      ctx.db,
      {
        keepId: parseShortcodeFor("product", keep.shortcode),
        mergeIds: [parseShortcodeFor("product", lose.shortcode)],
      },
      ctx.actor,
    );

    const moved = await getRelationalDb(ctx.db).query.mealFoodEntry.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(eq(mealFoodEntry.id, entry.id), notDeleted(mealFoodEntry)),
          ),
      },
      columns: { productId: true, amountValue: true, amountUnit: true },
    });
    expect(moved).toEqual({
      productId: keep.id,
      amountValue: 42.5,
      amountUnit: "g",
    });
  });

  it("blocks party deletion and re-points entries during party merge", async () => {
    const [meal, keep, lose, product] = await Promise.all([
      seedMeal(),
      seedParty("Party keeper"),
      seedParty("Party loser"),
      seedProduct("Party merge food"),
    ]);
    const entry = await seedProductEntry({
      mealId: meal.id,
      ledgerPartyId: lose.id,
      productId: product.id,
      amount: { value: 17.25, unit: "g" },
    });
    const loseCode = parseShortcodeFor("ledgerParty", lose.shortcode);

    await expect(
      deleteLedgerParties(ctx.db, [loseCode], ctx.actor),
    ).rejects.toThrow("meal food entries");
    const result = await mergeLedgerParties(
      ctx.db,
      {
        keepId: parseShortcodeFor("ledgerParty", keep.shortcode),
        mergeIds: [loseCode],
      },
      ctx.actor,
    );
    expect(result.mergeSummary.foodEntryEdgesRepointed).toBe(1);

    const moved = await getRelationalDb(ctx.db).query.mealFoodEntry.findFirst({
      where: {
        RAW: (table: PgTable) =>
          relationalSql(
            table,
            and(
              eq(mealFoodEntry.id, entry.id),
              isNull(mealFoodEntry.deletedAt),
            ),
          ),
      },
      columns: { ledgerPartyId: true, amountValue: true, amountUnit: true },
    });
    expect(moved).toEqual({
      ledgerPartyId: keep.id,
      amountValue: 17.25,
      amountUnit: "g",
    });
  });
});
