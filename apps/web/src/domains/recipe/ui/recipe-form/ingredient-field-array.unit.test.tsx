import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useForm, useWatch } from "react-hook-form";
import { afterEach, expect, it } from "vite-plus/test";

import { ExtraAmountInputs } from "./ingredient-field-array";
import type { RecipeFormValues } from "./types";

afterEach(cleanup);

function AmountDraft() {
  const path = "sections.0.ingredients.0.amounts" as const;
  const form = useForm<RecipeFormValues>({
    defaultValues: {
      sections: [
        {
          ingredients: [
            {
              type: "ingredient",
              ingredient: { id: "ING-SYNTH", name: "Synthetic broth" },
              recipe: null,
              amounts: [
                { value: 1, unit: "cup" },
                { value: 1, unit: "" },
                { value: 1, unit: "" },
              ],
            },
          ],
        },
      ],
    },
  });
  const amounts = useWatch({ control: form.control, name: path });
  return (
    <ExtraAmountInputs
      form={form}
      sectionIndex={0}
      ingredientIndex={0}
      amounts={amounts}
    />
  );
}

it("keeps distinct equivalent amount inputs mounted when a unit changes or its neighbor is removed", () => {
  render(<AmountDraft />);
  const [first, second] = screen.getAllByRole("textbox", { name: "Unit" });
  expect(first).toBeDefined();
  expect(second).toBeDefined();
  second!.focus();
  fireEvent.change(second!, { target: { value: "g" } });
  expect(screen.getAllByRole("textbox", { name: "Unit" })[1]).toBe(second);
  expect(second).toHaveFocus();
  fireEvent.click(
    screen.getAllByRole("button", { name: "Remove this amount" })[0]!,
  );
  expect(screen.getByRole("textbox", { name: "Unit" })).toBe(second);
  expect(second).toHaveValue("g");
});
