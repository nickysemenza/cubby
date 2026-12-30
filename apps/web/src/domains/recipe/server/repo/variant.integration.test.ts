import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { recipeSaveAsVariantInput } from "@cubby/schemas/recipe";
import { eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { getDb } from "~/server/db/helpers/core";
import { recipe } from "~/server/db/schema";
import {
  createImageFixture,
  createIngredients,
  createRecipeFixture,
  ingredientRef,
  insertEntityAttachments,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";

import { readRecipeById } from "./crud";
import { saveRecipeAsVariant } from "./variant";

describe("saving edits as a recipe variant", () => {
  const ctx = withTestDb();

  async function setup() {
    const [base, swap] = await createIngredients(
      ctx.db,
      ["Synthetic base", "Synthetic swap"],
      ctx.actor,
    );
    const sections = (id: string, value: number) => [
      {
        instructions: [{ instruction: "Combine" }],
        ingredients: [ingredientRef(id, { amounts: [{ value, unit: "g" }] })],
      },
    ];
    const source = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Synthetic loaf",
        url: "https://example.com/loaf",
        sections: sections(base!.id, 100),
      }),
      ctx.actor,
    );
    const cover = await createImageFixture(ctx.db, "loaf-cover");
    await insertEntityAttachments(ctx.db, {
      entityId: source.entityId,
      imageId: cover.id,
      sortOrder: 0,
    });
    const save = async (
      name: string,
      options: {
        cloneSourceImage?: boolean;
        url?: string;
        copySourceIds?: boolean;
      } = {},
    ) => {
      const [section] = sections(swap!.id, 80);
      const sourceSection = options.copySourceIds
        ? (await readRecipeById(ctx.db, source.entityId))?.sections[0]
        : undefined;
      return saveRecipeAsVariant(
        ctx.db,
        recipeSaveAsVariantInput.parse({
          sourceRecipeId: source.id,
          recipe: makeRecipeInput({
            name,
            url: options.url ?? "https://example.com/loaf",
            sections: sourceSection
              ? [
                  {
                    ...section!,
                    id: sourceSection.id,
                    ingredients: [
                      {
                        ...section!.ingredients[0]!,
                        id: sourceSection.ingredients[0]!.id,
                      },
                    ],
                    instructions: [
                      { instruction: "Combine", id: sourceSection.id },
                    ],
                  },
                ]
              : [section!],
          }),
          ...(options.cloneSourceImage === undefined
            ? {}
            : { cloneSourceImage: options.cloneSourceImage }),
        }),
        ctx.actor,
      );
    };
    return { source, cover, save };
  }

  it("saves the edits beside an untouched source and links both ways", async () => {
    const { source, cover, save } = await setup();
    const before = await readRecipeById(ctx.db, source.entityId);
    const saved = await save("Synthetic swap loaf", { copySourceIds: true });
    const variant = await readRecipeById(ctx.db, saved.id);
    expect(variant).toMatchObject({
      id: saved.shortcode,
      name: "Synthetic swap loaf",
      forkedFromRecipeId: source.id,
      forkedFromRecipeName: "Synthetic loaf",
      variants: [],
      images: [{ id: cover.shortcode }],
    });
    expect(
      variant!.sections[0]!.ingredients.map((line) => line.amounts),
    ).toEqual([[{ value: 80, unit: "g" }]]);

    expect(variant!.sections[0]!.id).not.toBe(before!.sections[0]!.id);
    expect(variant!.sections[0]!.ingredients[0]!.id).not.toBe(
      before!.sections[0]!.ingredients[0]!.id,
    );
    expect(variant!.sections[0]!.instructions).toEqual([
      { instruction: "Combine" },
    ]);

    const after = await readRecipeById(ctx.db, source.entityId);
    expect(after!.sections).toEqual(before!.sections);
    expect(after!.images).toEqual(before!.images);
    expect(after!.variants).toMatchObject([
      { id: saved.shortcode, name: "Synthetic swap loaf" },
    ]);

    await getDb(ctx.db)
      .update(recipe)
      .set({ deletedAt: new Date() })
      .where(eq(recipe.id, saved.id));
    expect((await readRecipeById(ctx.db, source.entityId))!.variants).toEqual(
      [],
    );
  });

  it("gives an unrenamed variant the first free suffix", async () => {
    const { save } = await setup();
    const names = [];
    for (let index = 0; index < 2; index++)
      names.push(
        (await readRecipeById(ctx.db, (await save("Synthetic loaf")).id))!.name,
      );
    expect(names).toEqual([
      "Synthetic loaf (variant)",
      "Synthetic loaf (variant 2)",
    ]);
  });

  it("leaves the cover behind when asked", async () => {
    const { save } = await setup();
    const saved = await save("Plain loaf", { cloneSourceImage: false });
    expect((await readRecipeById(ctx.db, saved.id))!.images).toEqual([]);
  });

  it("rejects an unknown source without writing", async () => {
    const count = async () =>
      (await getDb(ctx.db).select({ id: recipe.id }).from(recipe)).length;
    const before = await count();
    await expect(
      saveRecipeAsVariant(
        ctx.db,
        recipeSaveAsVariantInput.parse({
          sourceRecipeId: parseShortcodeFor("recipe", "RCP-ZZZZ"),
          recipe: makeRecipeInput({ name: "Orphan" }),
        }),
        ctx.actor,
      ),
    ).rejects.toThrow(/RCP-ZZZZ/);
    expect(await count()).toBe(before);
  });
});
