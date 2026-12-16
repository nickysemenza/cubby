import { recipeSchemaBindings } from "~/entity/generated/entity-schema-bindings.recipe.gen";
import { defineRepository } from "~/server/entity-kernel/repo/repository";
import { recordChange } from "~/server/generic/changes/repo/change";
import { bindShortcodeResolver } from "~/server/generic/shortcode/repo/shortcode-resolver";

import { createRecipe, recipeScaffold, updateRecipe } from "./crud";

const recipeShortcodes = bindShortcodeResolver("recipe");

export const recipeRepository = defineRepository("recipe", {
  schemas: recipeSchemaBindings,
  scaffold: recipeScaffold,
  create: async (ctx, fields, data) => {
    const result = await createRecipe.read(
      fields,
      ctx.db,
      data,
      ctx.actorContext,
    );
    await ctx.services.recipeCosting.dispatchRecompute([result.entityId], {
      source: "recipe.create",
      entity: { entityKind: "recipe", entityId: result.entityId },
    });
    return result;
  },
  update: async (ctx, fields, shortcode, data) => {
    const entityId = await recipeShortcodes.one(ctx.db, shortcode);
    const result = await updateRecipe.read(
      fields,
      ctx.db,
      entityId,
      data,
      ctx.actorContext,
    );
    await ctx.services.recipeCosting.dispatchRecompute([entityId], {
      source: "recipe.update",
      entity: { entityKind: "recipe", entityId },
    });
    return result;
  },
  afterDelete: (ctx) =>
    recordChange(ctx.db, { kind: "source", categories: ["recipe"] }),
});
