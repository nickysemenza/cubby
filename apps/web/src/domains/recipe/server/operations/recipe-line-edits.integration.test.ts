import { randomUUID } from "node:crypto";

import {
  ingredientShortcode,
  recipeShortcode,
} from "@cubby/schemas/identifiers";
import { testUserId } from "@cubby/schemas/testing";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { findOrCreateIngredient } from "~/domains/ingredient/server/repo/crud";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntityAs } from "~/server/entity-kernel/execute";
import { ingredientRef, makeRecipeInput } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { patchRecipeLine } from "./recipe-line-patch";
import { reparseRecipeLine } from "./recipe-line-reparse";

describe("recipe line edits", () => {
  const ctx = withTestDb();

  const context = () =>
    entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );

  const createRecipe = async (
    kernel: ReturnType<typeof context>,
    data: ReturnType<typeof makeRecipeInput>,
  ) => {
    const created = await executeEntityAs(kernel, "create", {
      entity: "recipe",
      data,
    });
    const { item } = await executeEntityAs(kernel, "get", {
      entity: "recipe",
      id: recipeShortcode.parse(created.item.id),
      missing: "error",
    });
    if (!item) throw new Error("Created recipe could not be read");
    return item;
  };

  it("reparses a compound ingredient without replacing its target", async () => {
    const kernel = context();
    const salt = await findOrCreateIngredient(ctx.db, "Salt");
    const pepper = await findOrCreateIngredient(ctx.db, "Black pepper");
    const rawLine = "salt and black pepper";
    const item = await createRecipe(
      kernel,
      makeRecipeInput({
        name: "Synthetic compound",
        sections: [
          {
            ingredients: [
              ingredientRef(salt.shortcode, { rawLine }),
              ingredientRef(pepper.shortcode, { rawLine }),
            ],
          },
        ],
      }),
    );
    const target = item.sections[0]!.ingredients[1]!;
    await reparseRecipeLine(kernel, { recipeId: item.id, lineId: target.id });
    const read = await executeEntityAs(kernel, "get", {
      entity: "recipe",
      id: item.id,
      missing: "error",
    });
    expect(
      read.item?.sections[0]?.ingredients.map((line) => line.ingredient?.id),
    ).toEqual([salt.shortcode, pepper.shortcode]);
  });

  it("preserves both line edits when callers patch different siblings concurrently", async () => {
    const kernel = context();
    const flour = await findOrCreateIngredient(ctx.db, "Synthetic flour");
    const item = await createRecipe(
      kernel,
      makeRecipeInput({
        name: "Synthetic concurrent edits",
        sections: [
          {
            ingredients: [
              ingredientRef(flour.shortcode),
              ingredientRef(flour.shortcode),
            ],
          },
        ],
      }),
    );
    const amounts = [
      { value: 20, upperValue: 30, unit: "g" },
      { value: 40, unit: "g" },
    ];
    await Promise.all(
      item.sections[0]!.ingredients.map((line, index) =>
        patchRecipeLine(kernel, {
          recipeId: item.id,
          lineId: line.id,
          patch: { amounts: [amounts[index]!] },
        }),
      ),
    );
    const read = await executeEntityAs(kernel, "get", {
      entity: "recipe",
      id: item.id,
      missing: "error",
    });
    expect(
      read.item?.sections[0]?.ingredients.map((line) => line.amounts[0]),
    ).toEqual(amounts);
  });

  it("rejects an unknown line ID and preserves the previous section", async () => {
    const kernel = context();
    const ingredient = await findOrCreateIngredient(ctx.db, "Synthetic flour");
    const item = await createRecipe(
      kernel,
      makeRecipeInput({
        name: "Synthetic batter",
        sections: [
          {
            ingredients: [ingredientRef(ingredient.shortcode)],
            instructions: [{ instruction: "Mix until smooth." }],
          },
        ],
      }),
    );
    const [section] = item.sections;
    await expect(
      executeEntityAs(kernel, "update", {
        entity: "recipe",
        id: item.id,
        data: {
          sections: [
            {
              id: section!.id,
              ingredients: [
                { ...ingredientRef(ingredient.shortcode), id: randomUUID() },
              ],
            },
          ],
        },
      }),
    ).rejects.toThrow(/does not belong to section/);
    const read = await executeEntityAs(kernel, "get", {
      entity: "recipe",
      id: item.id,
      missing: "error",
    });
    expect(read.item?.sections).toEqual(item.sections);

    await executeEntityAs(kernel, "update", {
      entity: "recipe",
      id: item.id,
      data: {
        sections: [{ id: section!.id, ingredients: [], instructions: [] }],
      },
    });
    const cleared = await executeEntityAs(kernel, "get", {
      entity: "recipe",
      id: item.id,
      missing: "error",
    });
    expect(cleared.item?.sections).toMatchObject([
      { id: section!.id, ingredients: [], instructions: [] },
    ]);
  });

  it("replaces a promoted option at its original index and clears a superseded quantity", async () => {
    const kernel = context();
    const [flour, bran, meal] = await Promise.all(
      ["Test flour", "Test bran", "Test meal"].map((name) =>
        findOrCreateIngredient(ctx.db, name),
      ),
    );
    const item = await createRecipe(
      kernel,
      makeRecipeInput({
        name: "Synthetic swap",
        sections: [
          {
            ingredients: [
              {
                ...ingredientRef(flour!.shortcode, {
                  amounts: [{ value: 100, unit: "g" }],
                }),
                quantity: {
                  kind: "measured",
                  value: {
                    equivalents: [
                      { terms: [{ measure: { value: 100, unit: "g" } }] },
                    ],
                  },
                },
                options: [
                  {
                    type: "ingredient",
                    ingredientId: ingredientShortcode.parse(bran!.shortcode),
                  },
                  {
                    type: "ingredient",
                    ingredientId: ingredientShortcode.parse(meal!.shortcode),
                    quantity: {
                      kind: "measured",
                      value: {
                        equivalents: [
                          { terms: [{ measure: { value: 50, unit: "g" } }] },
                        ],
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const lineId = item.sections[0]!.ingredients[0]!.id;
    await patchRecipeLine(kernel, {
      recipeId: item.id,
      lineId,
      patch: { amounts: [{ value: 75, unit: "g" }] },
    });
    await expect(
      patchRecipeLine(kernel, {
        recipeId: item.id,
        lineId,
        patch: { promoteOptionIndex: 2 },
      }),
    ).rejects.toThrow(/Supply amounts to promote/);
    await patchRecipeLine(kernel, {
      recipeId: item.id,
      lineId,
      patch: { promoteOptionIndex: 2, amounts: [{ value: 75, unit: "g" }] },
    });
    const read = await executeEntityAs(kernel, "get", {
      entity: "recipe",
      id: item.id,
      missing: "error",
    });
    const line = read.item?.sections[0]?.ingredients[0];
    expect(line?.ingredient?.id).toBe(meal!.shortcode);
    expect(line?.options?.map((option) => option.ingredient?.id)).toEqual([
      bran!.shortcode,
      flour!.shortcode,
    ]);
    expect(line?.amounts).toEqual([{ value: 75, unit: "g" }]);
    expect(line?.quantity ?? null).toBeNull();
  });
});
