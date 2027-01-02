import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useForm, useWatch } from "react-hook-form";
import { afterEach, expect, it } from "vite-plus/test";

import { ensureEntityWebPlugin } from "~/entity/plugin-registry";
import { createBrowserTestHarness } from "~/lib/test/browser-harness";

import {
  ExtraAmountInputs,
  IngredientFieldArray,
} from "./ingredient-field-array";
import type { IngItem, RecipeFormValues } from "./types";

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

it("clears stale primary v2 metadata when promoting an alternative option to primary", async () => {
  await Promise.all([
    ensureEntityWebPlugin("ingredient"),
    ensureEntityWebPlugin("recipe"),
  ]);
  const harness = createBrowserTestHarness();
  function PromoteDraft() {
    const form = useForm<RecipeFormValues>({
      defaultValues: {
        name: "Synthetic Recipe",
        meta: null,
        yield: null,
        servings: null,
        tags: [],
        notes: null,
        sections: [
          {
            name: null,
            instructions: [],
            ingredients: [
              {
                id: "11111111-1111-4111-8111-111111111111",
                type: "ingredient",
                ingredient: {
                  id: "ING-BUTTR",
                  name: "Synthetic butter",
                },
                recipe: null,
                amounts: [{ value: 2, unit: "tbsp" }],
                rawLine: "2 tbsp melted unsalted butter or olive oil",
                modifier: "melted",
                parserVersion: "v2",
                optional: true,
                usage: "frying_medium",
                form: "unsalted",
                densityQualifier: "melted",
                itemsRelation: "alternate",
                retainedFraction: 0.5,
                parseQuality: {
                  confidence: "high",
                  fell_back: false,
                  unparsed_digit: false,
                  ambiguous_unit: false,
                  compound_sum: false,
                  container_size: false,
                  alternate_items: true,
                },
                options: [
                  {
                    type: "ingredient",
                    ingredientId: "ING-OLIVE",
                    name: "Synthetic olive oil",
                    modifier: null,
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    const row = useWatch({
      control: form.control,
      name: "sections.0.ingredients.0",
    });
    return (
      <>
        <IngredientFieldArray form={form} sectionIndex={0} />
        <output data-testid="promoted-row">{JSON.stringify(row)}</output>
      </>
    );
  }

  try {
    render(<PromoteDraft />, { wrapper: harness.wrapper });
    fireEvent.click(
      await screen.findByRole("button", { name: "Make primary" }),
    );
    const latestRow = JSON.parse(
      screen.getByTestId("promoted-row").textContent ?? "null",
    ) as IngItem | null;

    expect(latestRow).toMatchObject({
      type: "ingredient",
      ingredient: { id: "ING-OLIVE", name: "Synthetic olive oil" },
      rawLine: "2 tbsp melted unsalted butter or olive oil",
      optional: true,
      itemsRelation: "alternate",
      form: null,
      densityQualifier: null,
      parseQuality: null,
      usage: null,
      retainedFraction: null,
      parserVersion: null,
    });
    expect(latestRow?.id).toBeUndefined();
    expect(latestRow?.options).toEqual([
      {
        type: "ingredient",
        ingredientId: "ING-BUTTR",
        name: "Synthetic butter",
        quantity: null,
        modifier: "melted",
      },
    ]);
  } finally {
    harness.dispose();
  }
});
