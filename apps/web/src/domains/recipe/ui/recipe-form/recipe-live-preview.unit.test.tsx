import { cleanup, render, screen, within } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { afterEach, expect, it } from "vite-plus/test";

import { RecipeLivePreview } from "./recipe-live-preview";
import type { RecipeFormValues } from "./types";

afterEach(cleanup);

function Preview() {
  const { control } = useForm<RecipeFormValues>({
    defaultValues: {
      name: "Soup",
      yield: { value: 4, upperValue: null, unit: "servings" },
      sections: [
        {
          name: null,
          ingredients: [
            {
              type: "ingredient",
              ingredient: { id: "ING-SOUP", name: "Stock" },
              recipe: null,
              amounts: [{ value: 1, upperValue: 3, unit: "cup" }],
            },
          ],
          instructions: [],
        },
      ],
    },
  });
  return <RecipeLivePreview control={control} />;
}

it("keeps both quantity endpoints in the ingredient preview", () => {
  render(<Preview />);
  expect(
    within(screen.getByRole("list", { name: "Ingredients" })).getByText(
      /1.*3.*cup/i,
    ),
  ).toBeVisible();
});
