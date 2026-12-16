import type {
  DiaryRecipeSuggestion,
  DiarySuggestionsOut,
} from "@cubby/schemas/diary";
import { mealRecipeId } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { DiaryRecipeSuggestions, DiarySuggestions } from "./diary-suggestions";

const memberId = testShortcode("ledgerParty", "PTY-2AAA");
const apple = {
  sourceKind: "product",
  productId: testShortcode("product", "PRD-2AAA"),
} as const;
const oatmeal = {
  sourceKind: "ingredient",
  ingredientId: testShortcode("ingredient", "ING-2BBB"),
} as const;
const appleAmount = { value: 1, unit: "serving" };
const oatmealAmount = { value: 60, unit: "g" };
const appleDraft = {
  ...apple,
  ledgerPartyId: memberId,
  amount: appleAmount,
  isEstimate: false,
};
const oatmealDraft = {
  ...oatmeal,
  ledgerPartyId: memberId,
  amount: oatmealAmount,
  isEstimate: false,
};
const data: DiarySuggestionsOut = {
  ledgerPartyId: memberId,
  mealType: "breakfast",
  date: "2026-12-14",
  windowFrom: "2026-11-14",
  windowTo: "2026-12-13",
  foods: [
    {
      key: "apple",
      name: "Apple",
      source: apple,
      reason: "frequent",
      usualAmount: appleAmount,
      timesLogged: 4,
      timesInMealType: 4,
      lastLoggedOn: "2026-12-13",
      inventory: { onHand: true, stockEntries: 1 },
      draft: appleDraft,
    },
  ],
  recipeSuggestions: [],
  combinations: [
    {
      key: "apple-oatmeal",
      name: "Apple and oatmeal",
      timesLogged: 3,
      lastLoggedOn: "2026-12-13",
      lastMealId: testShortcode("meal", "MEL-2AAA"),
      foods: [
        { key: "apple", name: "Apple", source: apple, amount: appleAmount },
        {
          key: "oatmeal",
          name: "Oatmeal",
          source: oatmeal,
          amount: oatmealAmount,
        },
      ],
      drafts: [appleDraft, oatmealDraft],
    },
  ],
};

describe("Diary suggestions", () => {
  it("shows one actionable recipe with its open preparation and serving basis", () => {
    const pick = vi.fn();
    const recipe = {
      recipeId: testShortcode("recipe", "RCP-2AAA"),
      name: "Roasted squash",
      reason: "frequent" as const,
      usualAmount: { value: 1, unit: "serving" },
      timesLogged: 3,
      timesInMealType: 2,
      lastLoggedOn: "2026-12-13",
      servings: 4,
      yieldGrams: 800,
      kcalPerServing: 140,
      recentPreparation: {
        mealRecipeId: mealRecipeId.parse(
          "00000000-0000-4000-8000-000000000001",
        ),
        mealId: testShortcode("meal", "MEL-2AAA"),
        cookedOn: "2026-12-13",
        remainingGrams: 400,
        remainingServings: 2,
        totalYieldGrams: 800,
      },
    };
    render(
      <DiaryRecipeSuggestions
        suggestions={[recipe]}
        isSubmitting={false}
        onPickRecipe={pick}
      />,
    );
    const [row] = screen.getAllByRole("button", { name: /Roasted squash/ });
    expect(row?.textContent).toMatch(
      /Leftovers.*Cooked Dec 13.*400 g.*140 kcal per serving/,
    );
    fireEvent.click(row!);
    expect(pick).toHaveBeenCalledExactlyOnceWith(recipe);
  });

  it("groups named variations and opens the exact recipe picked", () => {
    const pick = vi.fn();
    const base: DiaryRecipeSuggestion = {
      recipeId: testShortcode("recipe", "RCP-2AAA"),
      name: "Lentil stew",
      reason: "frequent",
      usualAmount: null,
      timesLogged: 2,
      timesInMealType: 2,
      lastLoggedOn: "2026-12-13",
      servings: 4,
      yieldGrams: 800,
      kcalPerServing: null,
      recentPreparation: null,
    };
    const variation: DiaryRecipeSuggestion = {
      ...base,
      recipeId: testShortcode("recipe", "RCP-2BBB"),
      baseRecipeId: base.recipeId,
      name: "Lentil stew with kale",
    };
    const unrelated: DiaryRecipeSuggestion = {
      ...base,
      recipeId: testShortcode("recipe", "RCP-2CCC"),
      name: "Tomato soup",
    };
    render(
      <DiaryRecipeSuggestions
        suggestions={[variation, unrelated, base]}
        isSubmitting={false}
        onPickRecipe={pick}
      />,
    );

    const group = screen
      .getByRole("heading", { name: base.name })
      .closest("li");
    expect(group).toBeInTheDocument();
    expect(within(group!).getAllByRole("button")).toHaveLength(2);
    fireEvent.click(
      within(group!).getByRole("button", { name: variation.name }),
    );
    expect(pick).toHaveBeenCalledExactlyOnceWith(variation);
    expect(screen.getByRole("button", { name: unrelated.name })).toBeVisible();
  });

  it("keeps unmeasured manual estimates selectable but excludes their repeated combinations", () => {
    const manual = {
      sourceKind: "manual",
      name: "Snack estimate",
      nutrients: { kcal: 200 },
    } as const;
    const draft = {
      ...manual,
      ledgerPartyId: memberId,
      amount: null,
      isEstimate: true,
    };
    const combo = data.combinations[0]!;
    const save = vi.fn().mockResolvedValue(false);
    render(
      <DiarySuggestions
        data={{
          ...data,
          foods: [
            ...data.foods,
            {
              ...data.foods[0]!,
              key: "quick",
              name: manual.name,
              source: manual,
              draft,
              usualAmount: null,
              inventory: null,
            },
          ],
          combinations: [
            combo,
            {
              ...combo,
              key: "apple-quick",
              name: "Apple and snack estimate",
              foods: [
                combo.foods[0]!,
                {
                  key: "quick",
                  name: manual.name,
                  source: manual,
                  amount: null,
                },
              ],
              drafts: [appleDraft, draft],
            },
          ],
        }}
        isLoading={false}
        isSubmitting={false}
        memberName="Alex"
        maxEntries={64}
        onSave={save}
      />,
    );

    expect(screen.getByRole("heading", { name: "Manual foods" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Apple and snack estimate/ }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: /Apple and oatmeal/ }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /Snack estimate/ }));
    fireEvent.click(screen.getByRole("button", { name: "Log 1 food" }));
    expect(save).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ draft }),
    ]);
  });

  it(
    "submits a combination as one editable set and retains it after a failed save",
    { timeout: 20_000 },
    async () => {
      const save = vi
        .fn()
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true);
      render(
        <DiarySuggestions
          data={data}
          isLoading={false}
          isSubmitting={false}
          memberName="Alex"
          maxEntries={64}
          onSave={save}
        />,
      );

      expect(
        screen.getByRole("button", { name: /Apple.*In stock/i }),
      ).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: /Apple and oatmeal/ }),
      );
      fireEvent.change(screen.getByLabelText("Oatmeal amount"), {
        target: { value: "90" },
      });
      const submit = screen.getByRole("button", { name: "Log 2 foods" });
      fireEvent.click(submit);
      await waitFor(() =>
        expect(save).toHaveBeenCalledWith([
          expect.objectContaining({
            name: "Apple",
            amount: appleAmount,
            draft: appleDraft,
          }),
          expect.objectContaining({
            name: "Oatmeal",
            amount: { value: 90, unit: "g" },
            draft: oatmealDraft,
          }),
        ]),
      );
      expect(screen.getByLabelText("Oatmeal amount")).toHaveValue("90");

      fireEvent.click(submit);
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Log 2 foods" }),
        ).not.toBeInTheDocument(),
      );
    },
  );

  it(
    "allows dropping part of a repeated combination before saving",
    { timeout: 20_000 },
    async () => {
      const save = vi.fn().mockResolvedValue(true);
      render(
        <DiarySuggestions
          data={data}
          isLoading={false}
          isSubmitting={false}
          memberName="Alex"
          maxEntries={64}
          onSave={save}
        />,
      );

      fireEvent.click(
        screen.getByRole("button", { name: /Apple and oatmeal/ }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Remove Oatmeal" }));
      fireEvent.click(screen.getByRole("button", { name: "Log 1 food" }));
      expect(save).toHaveBeenCalledWith([
        expect.objectContaining({ name: "Apple" }),
      ]);
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "Log 1 food" }),
        ).not.toBeInTheDocument(),
      );
    },
  );
});
