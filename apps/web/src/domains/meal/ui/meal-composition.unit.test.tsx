import { entityFieldEnvelopeSchemas } from "@cubby/schemas/entity-field-envelopes";
import { mealRecipeId } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createEditorBrowserTestHarness } from "#web/tests/editor-metadata.fixtures.ts";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { sectionPlace } from "~/entity/entity-detail/section-place.fixtures";
import { fieldValueFixture } from "~/entity/fields/field-envelope.fixtures";
import { meal as mealOperations } from "~/integrations/tanstack-query/generated/domains/meal.gen";

import { MealComposition } from "./slots";

const mealId = testShortcode("meal", "MEL-4K7M");
const { shape } = entityFieldEnvelopeSchemas.meal.detail.shape.fields;

const takeout = {
  id: mealId,
  date: "2026-06-16",
  fields: {
    mealKind: fieldValueFixture(shape.mealKind, "takeout"),
    displayImages: fieldValueFixture(shape.displayImages, []),
  },
  recipes: [
    {
      id: mealRecipeId.parse("00000000-0000-4000-8000-000000000001"),
      recipeId: testShortcode("recipe", "RCP-4K7M"),
      recipe: { id: testShortcode("recipe", "RCP-4K7M"), name: "Slaw" },
      scale: 1.5,
      decisions: null,
    },
  ],
} as unknown as DetailRecordOf<"meal">;

describe("the dishes of a meal that was not cooked", () => {
  let harness: ReturnType<typeof createEditorBrowserTestHarness>;
  afterEach(() => harness.dispose());

  it("can still scale and remove its recipes, but has no Shopping", async () => {
    harness = createEditorBrowserTestHarness();
    harness.queryClient.setQueryData(
      mealOperations.getPreparations.queryOptions({ mealId }).queryKey,
      { preparations: [] },
    );
    render(<MealComposition record={takeout} place={sectionPlace()} />, {
      wrapper: harness.wrapper,
    });

    expect(screen.queryByRole("button", { name: "Shopping" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Recipes" }));
    expect(await screen.findByLabelText("Scale for Slaw")).toHaveValue("1.5");
    fireEvent.click(
      screen.getByRole("button", { name: "More actions for Slaw" }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Remove recipe" }),
    ).toBeInTheDocument();
  });
});
