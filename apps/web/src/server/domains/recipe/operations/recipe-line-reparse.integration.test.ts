import { entityReportOut } from "@cubby/schemas/entity-report";
import { dryRunReparseOut } from "@cubby/schemas/problems";
import { testUserId } from "@cubby/schemas/testing";
import { withTestDb } from "tooling/test-setup";
import { describe, expect, it } from "vitest";

import { findOrCreateIngredient } from "~/server/domains/ingredient/repo/crud";
import { readRecipe } from "~/server/domains/recipe/repo/crud";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { executeEntity } from "~/server/entity-kernel/execute";
import { buildEntityReport } from "~/server/generic/entity-report/repo";
import { dryRunReparse } from "~/server/generic/problems/service/problems.service";
import { ingredientRef, makeRecipeInput } from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { reparseRecipeLine } from "./recipe-line-reparse";

/**
 * Re-parsing a stored recipe line is one server rule: parse the source line with the current
 * parser, compare it to what is stored, resolve a drifted name through find-or-create, and write
 * only what changed. Web's table and native's report row both send `{recipeId, lineId}` and
 * nothing else, so neither client re-implements the parse, the drift check or the write.
 */
describe("reparseRecipeLine", () => {
  const ctx = withTestDb();

  const setup = async () => {
    const entityKernel = entityKernelContextSchema.parse(
      createTestRequestContext(ctx.db, {
        auth: { userId: testUserId("test-user-id") },
      }),
    );
    const flour = await findOrCreateIngredient(ctx.db, "reparse flour");
    const created = await executeEntity(entityKernel, {
      action: "create",
      entity: "recipe",
      data: makeRecipeInput({
        name: "Reparse tart",
        sections: [
          {
            name: "Crust",
            ingredients: [
              // The stored amount is stale: today's parser reads this line as 2 cup.
              ingredientRef(flour!.shortcode, {
                amounts: [{ value: 999, unit: "g" }],
                rawLine: "2 cups reparse flour",
              }),
              // No source line: nothing to re-parse, and no command is offered for it.
              ingredientRef(flour!.shortcode, {
                amounts: [{ value: 1, unit: "cup" }],
              }),
            ],
            instructions: [{ instruction: "Mix." }],
          },
        ],
      }),
    });
    const recipe = await readRecipe(ctx.db, created.item.id);
    if (!recipe) throw new Error("Synthetic recipe missing");
    return { entityKernel, flour: flour!, recipe };
  };

  const usagesReport = async (flourCode: string) => {
    const out = entityReportOut.parse(
      await buildEntityReport(
        ctx.db,
        {
          slot: "ingredient.recipe-usages",
          scope: { kind: "record", id: flourCode },
        },
        async () => null,
        ctx.actor,
      ),
    );
    const block = out.blocks[0];
    if (block?.kind !== "records") throw new Error("not a records block");
    return block;
  };

  it("offers a re-parse only on a drifted line, and applies exactly the fresh parse", async () => {
    const { entityKernel, flour, recipe } = await setup();
    const line = recipe.sections[0]!.ingredients[0]!;

    const preview = dryRunReparseOut.parse(await dryRunReparse(ctx.db));
    expect(preview.wouldChange).toBe(1);
    expect(preview.sample).toEqual([
      expect.objectContaining({
        recipeId: recipe.id,
        recipeSectionIngredientId: line.id,
        storedAmounts: [{ value: 999, unit: "g" }],
        parsedAmounts: [{ value: 2, unit: "cup" }],
      }),
    ]);
    // Inspecting a repair must preserve the member’s currently stored amount.
    expect(
      (await readRecipe(ctx.db, recipe.id))?.sections[0]?.ingredients[0]
        ?.amounts,
    ).toEqual([{ value: 999, unit: "g" }]);
    const before = await usagesReport(flour.shortcode);
    const drifted = before.rows.filter((row) => (row.commands ?? []).length);
    expect(drifted).toHaveLength(1);
    expect(drifted[0]).toMatchObject({
      badges: [{ label: "Re-parse changes amount", tone: "warning" }],
      commands: [
        {
          label: "Re-parse",
          prominent: false,
          request: {
            kind: "operation",
            operation: "recipe.reparseLine",
            body: { recipeId: recipe.id, lineId: line.id },
          },
        },
      ],
    });
    // It writes the recipe, so native asks first.
    expect(drifted[0]!.commands![0]!.confirm).toMatch(/current parser/);

    const result = await reparseRecipeLine(entityKernel, {
      recipeId: recipe.id,
      lineId: line.id,
    });
    expect(result).toEqual({
      recipeId: recipe.id,
      status: "updated",
      changed: ["amount"],
    });
    const after = await executeEntity(entityKernel, {
      action: "get",
      entity: "recipe",
      id: recipe.id,
      missing: "error",
    });
    expect(after.item!.sections[0]!.ingredients[0]).toMatchObject({
      id: line.id,
      amounts: [{ value: 2, unit: "cup" }],
      rawLine: "2 cups reparse flour",
    });

    // Nothing drifts any more: no command, and a second run changes nothing.
    const settled = await usagesReport(flour.shortcode);
    expect(settled.rows.flatMap((row) => row.commands ?? [])).toEqual([]);
    expect(
      await reparseRecipeLine(entityKernel, {
        recipeId: recipe.id,
        lineId: line.id,
      }),
    ).toEqual({ recipeId: recipe.id, status: "unchanged", changed: [] });
  });

  it("refuses a line with no source text to parse", async () => {
    const { entityKernel, recipe } = await setup();
    await expect(
      reparseRecipeLine(entityKernel, {
        recipeId: recipe.id,
        lineId: recipe.sections[0]!.ingredients[1]!.id,
      }),
    ).rejects.toThrow(/no source line/i);
  });
});
