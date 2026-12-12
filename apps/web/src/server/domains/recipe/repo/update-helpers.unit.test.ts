import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import type { DrizzleTransaction } from "~/server/db";
import {
  entityIdentity,
  ingredient,
  recipe,
  recipeSection,
  recipeSectionIngredient,
} from "~/server/db/schema";

import { replaceRecipeSections } from "./update-helpers";

type ShadowIngredientRow = {
  id: string;
  shortcode: string;
  name: string;
  aliases: string[];
  recipeId: string | null;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
};

describe("replaceRecipeSections sub-recipe link deduplication", () => {
  it("resolves a repeated sub-recipe shadow ingredient once across duplicate lines in the same section and across sections", async () => {
    const parentRecipeId = testEntityId("recipe", "parent-curry");
    const subRecipeId = testEntityId("recipe", "sub-spice-blend");
    const subRecipeCode = testShortcode("recipe", "sub-spice-blend");
    const regularIngredientId = testEntityId("ingredient", "onion");
    const regularIngredientCode = testShortcode("ingredient", "onion");

    const shadowIngredients: ShadowIngredientRow[] = [];
    const insertedSectionIngredients: Array<
      Array<{
        recipeSectionId: string;
        ingredientId: string;
        rawLine: string | null;
      }>
    > = [];
    let sectionCounter = 0;
    let activeSavepoints = 0;
    let maxConcurrentSavepoints = 0;
    let shadowInsertCount = 0;

    const txObj = {
      rollback() {
        throw new Error("rollback");
      },
      select(cols: Record<string, unknown>) {
        return {
          from(table: unknown) {
            return {
              where() {
                if (table === recipeSection) {
                  return Promise.resolve([]);
                }
                return {
                  limit: async () => {
                    await Promise.resolve();
                    if (table === recipe) {
                      if ("name" in cols) {
                        return [{ name: "Synthetic Spice Blend" }];
                      }
                      return [{ id: subRecipeId }];
                    }
                    if (table === ingredient) {
                      // `resolveLiveShortcode` selects only `{ id }`;
                      // `findOrCreateWithShortcode` selects full table columns.
                      if (Object.keys(cols).length === 1 && "id" in cols) {
                        return [{ id: regularIngredientId }];
                      }
                      return shadowIngredients.slice(0, 1);
                    }
                    return [];
                  },
                };
              },
            };
          },
        };
      },
      insert(table: unknown) {
        return {
          values(rawValues: unknown) {
            const rows = Array.isArray(rawValues) ? rawValues : [rawValues];
            if (table === entityIdentity) {
              return Promise.resolve([]);
            }
            if (table === recipeSectionIngredient) {
              insertedSectionIngredients.push(
                rows as Array<{
                  recipeSectionId: string;
                  ingredientId: string;
                  rawLine: string | null;
                }>,
              );
              const returned = rows.map((_, idx) => ({
                id: `line-${insertedSectionIngredients.length}-${idx}`,
              }));
              return {
                returning: async () => {
                  await Promise.resolve();
                  return returned;
                },
              };
            }
            return {
              returning: async () => {
                await Promise.resolve();
                if (table === recipeSection) {
                  return rows.map((row) => ({
                    ...(row as Record<string, unknown>),
                    id: `section-${++sectionCounter}`,
                  }));
                }
                if (table === ingredient) {
                  shadowInsertCount += 1;
                  const inserted: ShadowIngredientRow[] = [];
                  for (const raw of rows as Array<{
                    id: string;
                    shortcode: string;
                    name: string;
                    aliases?: string[];
                    recipeId?: string | null;
                  }>) {
                    if (
                      raw.recipeId &&
                      shadowIngredients.some(
                        (existing) =>
                          existing.recipeId === raw.recipeId &&
                          existing.deletedAt === null,
                      )
                    ) {
                      throw Object.assign(
                        new Error(
                          'duplicate key value violates unique constraint "Ingredient_recipeId_key"',
                        ),
                        {
                          code: "23505",
                          constraint: "Ingredient_recipeId_key",
                        },
                      );
                    }
                    const now = new Date();
                    const stored: ShadowIngredientRow = {
                      id: raw.id,
                      shortcode: raw.shortcode,
                      name: raw.name,
                      aliases: raw.aliases ?? [],
                      recipeId: raw.recipeId ?? null,
                      createdAt: now,
                      updatedAt: now,
                      deletedAt: null,
                    };
                    shadowIngredients.push(stored);
                    inserted.push(stored);
                  }
                  return inserted;
                }
                return [];
              },
            };
          },
        };
      },
      async transaction<T>(
        run: (sp: DrizzleTransaction) => Promise<T>,
      ): Promise<T> {
        if (activeSavepoints > 0) {
          throw new Error("Overlapping SAVEPOINT detected on tx");
        }
        activeSavepoints += 1;
        maxConcurrentSavepoints = Math.max(
          maxConcurrentSavepoints,
          activeSavepoints,
        );
        try {
          return await run(txObj as unknown as DrizzleTransaction);
        } finally {
          activeSavepoints -= 1;
        }
      },
    };

    const tx = txObj as unknown as DrizzleTransaction;

    await replaceRecipeSections(tx, parentRecipeId, [
      {
        name: "Marinade",
        instructions: [{ instruction: "Coat with half the spice blend." }],
        ingredients: [
          {
            type: "recipe",
            recipeId: subRecipeCode,
            ingredientId: null,
            amounts: [{ value: 1, unit: "tsp" }],
            rawLine: "1 tsp synthetic spice blend",
          },
          {
            type: "recipe",
            recipeId: subRecipeCode,
            ingredientId: null,
            amounts: [{ value: 0.5, unit: "tsp" }],
            rawLine: "1/2 tsp synthetic spice blend, reserved",
          },
          {
            type: "ingredient",
            ingredientId: regularIngredientCode,
            recipeId: null,
            amounts: [{ value: 1, unit: "whole" }],
            rawLine: "1 onion, diced",
          },
        ],
      },
      {
        name: "Finishing Sauce",
        instructions: [{ instruction: "Stir in remaining spice blend." }],
        ingredients: [
          {
            type: "recipe",
            recipeId: subRecipeCode,
            ingredientId: null,
            amounts: [{ value: 1, unit: "tsp" }],
            rawLine: "1 tsp synthetic spice blend",
          },
        ],
      },
    ]);

    expect(shadowIngredients).toHaveLength(1);
    expect(shadowInsertCount).toBe(1);
    expect(maxConcurrentSavepoints).toBe(1);
    const shadowIngredientId = shadowIngredients[0]!.id;
    expect(insertedSectionIngredients).toHaveLength(2);
    expect(
      insertedSectionIngredients[0]?.map((row) => row.ingredientId),
    ).toEqual([shadowIngredientId, shadowIngredientId, regularIngredientId]);
    expect(
      insertedSectionIngredients[1]?.map((row) => row.ingredientId),
    ).toEqual([shadowIngredientId]);
  });
});
