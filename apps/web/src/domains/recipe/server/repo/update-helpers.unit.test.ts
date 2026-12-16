import { testEntityId, testShortcode } from "@cubby/schemas/testing";
import { describe, expect, it } from "vite-plus/test";

import type { DrizzleTransaction } from "~/server/db";
import {
  ingredient,
  recipe,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
} from "~/server/db/schema";

import { replaceRecipeSections } from "./update-helpers";

type TargetRow = { ingredientId: string | null; subRecipeId: string | null };

describe("replaceRecipeSections line targets", () => {
  it("writes exactly one of ingredientId or subRecipeId per line and option, and creates no ingredients", async () => {
    const parentRecipeId = testEntityId("recipe", "parent-curry");
    const subRecipeId = testEntityId("recipe", "sub-spice-blend");
    const subRecipeCode = testShortcode("recipe", "sub-spice-blend");
    const onionId = testEntityId("ingredient", "onion");
    const onionCode = testShortcode("ingredient", "onion");

    const lines: TargetRow[] = [];
    const options: TargetRow[] = [];
    const writtenTables: unknown[] = [];
    let generatedId = 0;

    const tx = {
      rollback() {
        throw new Error("rollback");
      },
      select: () => ({
        from: (table: unknown) => ({
          where: () =>
            table === recipeSection
              ? Promise.resolve([])
              : {
                  limit: async () =>
                    table === recipe
                      ? [{ id: subRecipeId }]
                      : table === ingredient
                        ? [{ id: onionId }]
                        : [],
                },
        }),
      }),
      insert: (table: unknown) => ({
        values(rawValues: unknown) {
          const rows = (
            Array.isArray(rawValues) ? rawValues : [rawValues]
          ) as Array<Record<string, unknown> & TargetRow>;
          writtenTables.push(table);
          if (table === recipeSectionIngredient) lines.push(...rows);
          if (table === recipeSectionIngredientOption) options.push(...rows);
          const returned = rows.map((row) => ({
            ...row,
            id: `row-${++generatedId}`,
          }));
          return Object.assign(Promise.resolve(returned), {
            returning: async () => returned,
          });
        },
      }),
    } as unknown as DrizzleTransaction;

    const subRecipeLine = {
      type: "recipe" as const,
      recipeId: subRecipeCode,
      ingredientId: null,
      amounts: [{ value: 1, unit: "tsp" }],
      rawLine: "1 tsp synthetic spice blend",
    };
    await replaceRecipeSections(tx, parentRecipeId, [
      {
        name: "Marinade",
        instructions: [{ instruction: "Coat with half the spice blend." }],
        ingredients: [
          {
            ...subRecipeLine,
            options: [
              // Same target as the line itself: not an alternative.
              { type: "recipe", recipeId: subRecipeCode },
              { type: "ingredient", ingredientId: onionCode },
            ],
          },
          {
            type: "ingredient",
            ingredientId: onionCode,
            recipeId: null,
            amounts: [{ value: 1, unit: "whole" }],
            rawLine: "1 onion, diced",
            options: [{ type: "recipe", recipeId: subRecipeCode }],
          },
        ],
      },
      {
        name: "Finishing Sauce",
        instructions: [{ instruction: "Stir in remaining spice blend." }],
        ingredients: [subRecipeLine],
      },
    ]);

    const targets = (rows: TargetRow[]) =>
      rows.map(({ ingredientId, subRecipeId: recipeTarget }) => ({
        ingredientId,
        subRecipeId: recipeTarget,
      }));
    expect(targets(lines)).toEqual([
      { ingredientId: null, subRecipeId },
      { ingredientId: onionId, subRecipeId: null },
      { ingredientId: null, subRecipeId },
    ]);
    expect(targets(options)).toEqual([
      { ingredientId: onionId, subRecipeId: null },
      { ingredientId: null, subRecipeId },
    ]);
    expect(writtenTables).not.toContain(ingredient);
  });
});
