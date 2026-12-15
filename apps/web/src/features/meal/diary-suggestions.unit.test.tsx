import type { DiarySuggestionsOut } from "@cubby/schemas/diary";
import { testShortcode } from "@cubby/schemas/testing";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { DiarySuggestions } from "./diary-suggestions";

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
