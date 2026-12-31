import type { EntityReportOut } from "@cubby/schemas/entity-report";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { AvailabilityService } from "~/domains/recipe/server/service/availability.service";
import { entityKernelContextSchema } from "~/server/entity-kernel/adapter";
import { entityCommandSchema } from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { buildEntityReports } from "~/server/generic/entity-report/repo";
import { drainFixtureDerivedWrites } from "~/server/testing/derived-refresh";
import {
  createIngredientFixture,
  createInventoryFixture,
  createLocationFixture,
  createProductFixture,
  createRecipeFixture,
  ingredientRef,
  makeExpenseInput,
  makeLocationInput,
  makeProductInput,
  makeRecipeInput,
} from "~/server/testing/repo.fixtures";
import { createTestRequestContext } from "~/server/testing/request-context";

import { RecipeCostingService } from "./recipe-costing";

const figure = (report: EntityReportOut | undefined, label: string) =>
  report?.blocks
    .flatMap((block) => (block.kind === "stats" ? block.figures : []))
    .find((entry) => entry.label === label)?.text;

// The pantry and cost reports once answered for one batch whatever the page
// showed, so a doubled recipe still read "Have enough".
describe("recipe reports at the member's scale", () => {
  const ctx = withTestDb();

  it("finds a covered ingredient short at 2x and scales the weight", async () => {
    const rice = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic rice" },
      ctx.actor,
    );
    const bag = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic rice bag",
        ingredientId: rice.id,
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 310, unit: "g" },
            source: null,
          },
        ],
      }),
      ctx.actor,
    );
    const shelf = await createLocationFixture(
      ctx.db,
      makeLocationInput({ name: "Synthetic shelf" }),
      ctx.actor,
    );
    await createInventoryFixture(
      ctx.db,
      {
        productId: bag.id,
        locationId: shelf.id,
        amount: { value: 1, unit: "each" },
      },
      ctx.actor,
    );
    const recipe = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Synthetic pilaf",
        sections: [
          {
            name: "Main",
            ingredients: [
              ingredientRef(rice.id, { amounts: [{ value: 250, unit: "g" }] }),
            ],
          },
        ],
      }),
      ctx.actor,
    );
    const usda = {
      findFoodsBatch: async (lookups: readonly unknown[]) =>
        lookups.map(() => null),
    };
    const read = async (scale?: number) => {
      const { reports } = await buildEntityReports(
        ctx.db,
        {
          id: recipe.id,
          slots: ["recipe.availability", "recipe.costing-coverage"],
          setting: scale === undefined ? undefined : { scale },
        },
        async () => null,
        ctx.actor,
        {
          availability: new AvailabilityService(
            ctx.db,
            usda as unknown as ConstructorParameters<
              typeof AvailabilityService
            >[1],
          ),
          recipeCosting: new RecipeCostingService(ctx.db, usda),
        },
      );
      return {
        covered: figure(reports[0]?.report, "Can I make this?"),
        weight: figure(reports[1]?.report, "Total weight"),
      };
    };

    expect(await read()).toEqual({
      covered: "1 of 1 covered",
      weight: "250 g",
    });
    expect(await read(2)).toEqual({
      covered: "0 of 1 covered",
      weight: "500 g",
    });
  });

  it("keeps both buy and used figures visible when average used exceeds package checkout with no pantry stock", async () => {
    const pasta = await createIngredientFixture(
      ctx.db,
      { name: "Synthetic pasta" },
      ctx.actor,
    );
    const box = await createProductFixture(
      ctx.db,
      makeProductInput({
        name: "Synthetic pasta box",
        ingredientId: pasta.id,
        unitMappings: [
          {
            a: { value: 1, unit: "each" },
            b: { value: 500, unit: "g" },
            source: null,
          },
        ],
      }),
      ctx.actor,
    );
    const kernel = (command: unknown) =>
      executeEntity(
        entityKernelContextSchema.parse(
          createTestRequestContext(ctx.db, {
            auth: { userId: ctx.actor.userId },
          }),
        ),
        entityCommandSchema.parse(command),
      );
    // $4 paid (package price at checkout) + $8 saved -> $6 average (used).
    await kernel({
      action: "create",
      entity: "expense",
      data: makeExpenseInput({
        name: "Synthetic pasta box receipt",
        productId: box.id,
        date: "2026-04-01",
        cost: 4,
        productQuantity: 1,
      }),
    });
    await kernel({
      action: "create",
      entity: "price",
      data: {
        productId: box.id,
        vendorId: null,
        seenOn: "2026-04-02",
        price: 8,
        amount: { value: 1, unit: "each" },
        estimated: false,
        sourceUrl: null,
      },
    });
    const recipe = await createRecipeFixture(
      ctx.db,
      makeRecipeInput({
        name: "Synthetic pasta bake",
        sections: [
          {
            name: "Main",
            ingredients: [
              ingredientRef(pasta.id, { amounts: [{ value: 500, unit: "g" }] }),
            ],
          },
        ],
      }),
      ctx.actor,
    );
    await drainFixtureDerivedWrites(ctx.db);
    const usda = {
      findFoodsBatch: async (lookups: readonly unknown[]) =>
        lookups.map(() => null),
    };
    const { reports } = await buildEntityReports(
      ctx.db,
      { id: recipe.id, slots: ["recipe.availability"] },
      async () => null,
      ctx.actor,
      {
        availability: new AvailabilityService(
          ctx.db,
          usda as unknown as ConstructorParameters<
            typeof AvailabilityService
          >[1],
        ),
        recipeCosting: new RecipeCostingService(ctx.db, usda),
      },
    );
    const estToBuy = figure(reports[0]?.report, "Est. to buy");
    expect(estToBuy).toBe("~$4 to buy · ~$6 used");
  });
});
