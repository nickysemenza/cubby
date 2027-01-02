import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { mealRecipeId as mealRecipeIdSchema } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import { entityDetailFor } from "~/entity/entity-detail";
import { testDetailPresentation } from "~/entity/entity-detail/page/detail-presentation.fixtures";
import type { EntityDetailByEntity } from "~/entity/model/detail-contracts";
import { getEntityDetailOutputSchema } from "~/entity/model/read-schemas/detail-contracts";
import { overrideOperationDispatch } from "~/integrations/tanstack-query/operation-call";
import { mock } from "~/lib/test/mock-schema";

import { MealComposition } from "./slots";

afterEach(cleanup);

const mealId = testShortcode("meal", "MEL-2D1A");
const recipeId = testShortcode("recipe", "RCP-2D1A");
const mealRecipeId = mealRecipeIdSchema.parse(
  "00000000-0000-4000-8000-000000000411",
);

function buildMealDetail(
  harness: ReturnType<typeof createEditorBrowserTestHarness>,
): EntityDetailByEntity["meal"] {
  const schema = getEntityDetailOutputSchema("meal");
  const base = mock(schema, {
    seed: 11,
    overrides: {
      id: mealId,
      name: "Pasta night",
      date: "2026-06-15",
      foodEntries: [],
    },
  });
  const baseRecipe = mock(schema.shape.recipes.element, {
    seed: 21,
    overrides: {
      id: mealRecipeId,
      mealId,
      recipeId,
      scale: 1,
    },
  });
  const recipeEntry = {
    ...baseRecipe,
    recipe: {
      ...baseRecipe.recipe,
      id: recipeId,
      name: "Weeknight pasta",
      displayCover: null,
    },
  };
  return {
    ...base,
    recipes: [recipeEntry],
    presentation: testDetailPresentation(
      harness.queryClient,
      "meal",
      base,
      "page",
    ),
  };
}

describe("MealComposition recipe edits", () => {
  it("preserves detail presentation when updateRecipe and removeRecipe return list-shaped meal payloads", async () => {
    const harness = createEditorBrowserTestHarness();
    const detail = buildMealDetail(harness);
    const mealKey = entityDetailFor("meal").queryKey(mealId);
    harness.queryClient.setQueryData(mealKey, detail);

    const listSchema = entityFieldEnvelopeSchemas.meal.list;
    const baseList = mock(listSchema, {
      seed: 12,
      overrides: {
        id: mealId,
        name: "Pasta night",
        date: "2026-06-15",
        foodEntries: [],
      },
    });
    const listShapedUpdated = {
      ...baseList,
      recipes: [{ ...detail.recipes[0]!, scale: 2 }],
    };
    const listShapedRemoved = {
      ...baseList,
      recipes: [],
    };

    const restore = overrideOperationDispatch(async (operation) => {
      if (operation === "meal.updateRecipe") {
        return { ok: true, data: listShapedUpdated } as never;
      }
      if (operation === "meal.removeRecipe") {
        return { ok: true, data: listShapedRemoved } as never;
      }
      // Keep refetch and shopping queries pending so we observe the mutation's setQueryData result directly.
      return new Promise(() => {});
    });

    try {
      render(
        <MealComposition
          record={detail}
          place={{
            surface: "page",
            rows: null,
            opening: "finished",
            anchor: (part) => part,
            onOpenAll: () => {},
            reportLoad: () => {},
          }}
        />,
        { wrapper: harness.wrapper },
      );

      fireEvent.click(screen.getByRole("button", { name: "Ingredients" }));
      const scaleInput = await screen.findByLabelText(
        /Scale for Weeknight pasta/i,
      );
      fireEvent.change(scaleInput, { target: { value: "2" } });
      fireEvent.blur(scaleInput);

      await waitFor(() => {
        const cached =
          harness.queryClient.getQueryData<EntityDetailByEntity["meal"]>(
            mealKey,
          );
        expect(cached?.recipes[0]?.scale).toBe(2);
        expect(cached?.presentation).toEqual(detail.presentation);
      });

      const menuTrigger = screen.getByRole("button", {
        name: /More actions for Weeknight pasta/i,
      });
      fireEvent.click(menuTrigger);
      fireEvent.click(await screen.findByText("Remove recipe"));

      await waitFor(() => {
        const cached =
          harness.queryClient.getQueryData<EntityDetailByEntity["meal"]>(
            mealKey,
          );
        expect(cached?.recipes).toEqual([]);
        expect(cached?.presentation).toEqual(detail.presentation);
      });
    } finally {
      restore();
      harness.dispose();
    }
  });
});
