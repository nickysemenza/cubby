import type {
  DiaryLogRecipeOut,
  DiaryRecentPreparation,
} from "@cubby/schemas/diary";
import { mealRecipeId } from "@cubby/schemas/identifiers";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";

import { entityDetailFor } from "~/entity/entity-detail";
import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";
import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";
import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";
import { recipe } from "~/integrations/tanstack-query/generated/domains/recipe.gen";
import { manualFoodTotals } from "~/lib/meal-food-nutrition";

import { RecipeLogEditor } from "./recipe-log-editor";

const recipeId = testShortcode("recipe", "RCP-2AAA");
const mealId = testShortcode("meal", "MEL-2AAA");
const first = testShortcode("ledgerParty", "PTY-2AAA");
const second = testShortcode("ledgerParty", "PTY-2BBB");
const batch: DiaryRecentPreparation = {
  mealRecipeId: mealRecipeId.parse("00000000-0000-4000-8000-000000000001"),
  mealId,
  cookedOn: "2026-12-13",
  remainingGrams: 400,
  remainingServings: 2,
  totalYieldGrams: 800,
};
const olderBatch: DiaryRecentPreparation = {
  mealRecipeId: mealRecipeId.parse("00000000-0000-4000-8000-000000000002"),
  mealId: testShortcode("meal", "MEL-2BBB"),
  cookedOn: "2026-12-11",
  remainingGrams: 250,
  remainingGramsUpper: 350,
  remainingServings: 1,
  remainingServingsUpper: 2,
  totalYieldGrams: 600,
};
const subject = { kind: "recipe", recipeId } as const;

async function setup(options?: {
  closedAt?: Date | null;
  cooks?: DiaryRecentPreparation[];
}) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, enabled: false } },
  });
  client.setQueryData(
    entityDetailFor("recipe").queryOptions(recipeId).queryKey,
    {
      fields: { servings: { result: { kind: "missing" } } },
      yield: { value: 800, unit: "g" },
    } as unknown as DetailRecordOf<"recipe">,
  );
  for (const summary of options?.cooks ?? [batch]) {
    const range = summary.mealRecipeId === olderBatch.mealRecipeId;
    client.setQueryData(
      meal.getPreparations.queryOptions({ mealId: summary.mealId }).queryKey,
      {
        preparations: [
          {
            mealRecipeId: summary.mealRecipeId,
            preparedHere: true,
            sourceMeal: {
              id: summary.mealId,
              date: summary.cookedOn,
              name: null,
            },
            recipe: { id: recipeId, name: "Lentil stew" },
            scale: 1,
            closedAt: options?.closedAt ?? null,
            recipeServings: range ? 3 : 4,
            recipeServingsUpper: range ? 5 : undefined,
            sharedGrams: 0,
            recipeYield: { value: 800, unit: "g" },
            yieldBasis: {
              kind: "recipe",
              lowerGrams: range ? 750 : 800,
              upperGrams: range ? 850 : 800,
            },
            totals: manualFoodTotals({}),
            sourceSummary: {
              unassignedGrams: range ? null : 400,
              assignedShare: { status: "complete", lower: 0.5, upper: 0.5 },
            },
            warnings: [],
            portions: [
              {
                amount: { value: range ? 500 : 400, unit: "g" },
                intakeState: "planned",
              },
            ],
          },
        ],
      },
    );
  }
  client.setQueryData(
    diary.usualAmounts.queryOptions({
      subjects: [subject],
      ledgerPartyIds: [first, second],
      mealType: "dinner",
    }).queryKey,
    {
      amounts: [
        {
          subject,
          ledgerPartyId: first,
          usualAmount: { value: 240, unit: "g" },
          lastConfirmedAmount: { value: 150, unit: "g" },
        },
        {
          subject,
          ledgerPartyId: second,
          usualAmount: { value: 2, unit: "serving" },
          lastConfirmedAmount: { value: 1, unit: "serving" },
        },
      ],
    },
  );
  client.setQueryData(
    recipe.explainCosting.queryOptions({ id: recipeId }).queryKey,
    { computed: {} },
  );
  const saved = vi.fn();
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute({
      component: () => (
        <RecipeLogEditor
          recipeId={recipeId}
          name="Lentil stew"
          date="2026-12-14"
          mealType="dinner"
          eaters={[
            { id: first, name: "Alex" },
            { id: second, name: "Sam" },
          ]}
          recentPreparation={batch}
          recentPreparations={options?.cooks}
          onSaved={saved}
          onCancel={vi.fn()}
        />
      ),
    }),
  });
  await router.load();
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { saved, client };
}

describe("Recipe logging", () => {
  it.each(["existingPreparation", "newBatch"] as const)(
    "writes %s only on confirm with independent portions and a pending guard",
    { timeout: 20_000 },
    async (mode) => {
      const mutationFn =
        vi.fn<
          NonNullable<
            ReturnType<typeof diary.logRecipe.mutationOptions>["mutationFn"]
          >
        >();
      let resolveMutation!: (out: Pick<DiaryLogRecipeOut, "mealId">) => void;
      mutationFn.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveMutation = resolve as typeof resolveMutation;
          }),
      );
      const options = diary.logRecipe.mutationOptions();
      vi.spyOn(diary.logRecipe, "mutationOptions").mockReturnValue({
        ...options,
        mutationFn,
      });
      const { saved } = await setup();

      expect(screen.getByRole("button", { name: "Leftovers" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(screen.getByLabelText("Alex’s portion")).toHaveValue("150");
      expect(screen.getByLabelText("Sam’s portion")).toHaveValue("1");
      if (mode === "newBatch") {
        fireEvent.click(screen.getByRole("button", { name: "New batch" }));
        fireEvent.change(
          screen.getByLabelText("Actual cooked yield (g, optional)"),
          {
            target: { value: "750" },
          },
        );
      }
      expect(mutationFn).not.toHaveBeenCalled();

      const button = screen.getByRole("button", { name: "Log for both" });
      fireEvent.click(button);
      fireEvent.click(button);
      await waitFor(() => expect(mutationFn).toHaveBeenCalledTimes(1));
      expect(mutationFn.mock.calls[0]?.[0]).toMatchObject({
        mode,
        ...(mode === "newBatch"
          ? { recipeId, actualYieldGrams: 750 }
          : { mealRecipeId: batch.mealRecipeId }),
        portions: [
          { ledgerPartyId: first, amount: { value: 150, unit: "g" } },
          { ledgerPartyId: second, amount: { value: 1, unit: "serving" } },
        ],
      });
      expect(
        await screen.findByRole("button", { name: "Logging…" }),
      ).toBeDisabled();
      resolveMutation({ mealId });
      await waitFor(() =>
        expect(saved).toHaveBeenCalledExactlyOnceWith(mealId),
      );
    },
  );

  it("falls back to new batch when a suggested preparation is already finished", async () => {
    await setup({ closedAt: new Date("2026-12-14T12:00:00Z") });
    expect(screen.queryByRole("button", { name: "Leftovers" })).toBeNull();
    expect(
      screen.getByLabelText("Actual cooked yield (g, optional)"),
    ).toBeInTheDocument();
  });

  it("lists distinct cooks and logs portions from the selected older batch", async () => {
    const mutationFn = vi.fn().mockResolvedValue({ mealId });
    const options = diary.logRecipe.mutationOptions();
    vi.spyOn(diary.logRecipe, "mutationOptions").mockReturnValue({
      ...options,
      mutationFn,
    });
    await setup({ cooks: [batch, olderBatch, olderBatch] });
    expect(
      screen.getByRole("button", { name: /Cooked Dec 13.*400 g/ }),
    ).toHaveAttribute("aria-pressed", "true");
    const older = screen.getByRole("button", {
      name: /Cooked Dec 11.*250.*350 g.*1.*2\.05 servings left/,
    });
    fireEvent.click(older);
    expect(older).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByLabelText("Alex’s portion")).toHaveValue("150");
    expect(mutationFn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Log for both" }));
    await waitFor(() =>
      expect(mutationFn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          mode: "existingPreparation",
          mealRecipeId: olderBatch.mealRecipeId,
        }),
        expect.anything(),
      ),
    );
  });

  it("requires another cook choice if the selected batch closes during editing", async () => {
    const { client } = await setup({ cooks: [batch, olderBatch] });
    client.setQueryData(
      meal.getPreparations.queryOptions({ mealId }).queryKey,
      { preparations: [] },
    );

    expect(await screen.findByText(/choose another batch/i)).toBeVisible();
    const save = screen.getByRole("button", { name: "Log for both" });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Cooked Dec 11/ }));
    expect(save).toBeEnabled();
  });

  it("requires explicit new-batch selection when the only leftover closes", async () => {
    const { client } = await setup();
    expect(screen.getByRole("button", { name: "Leftovers" })).toBeVisible();
    expect(
      screen.queryByLabelText("Actual cooked yield (g, optional)"),
    ).toBeNull();

    client.setQueryData(
      meal.getPreparations.queryOptions({ mealId }).queryKey,
      {
        preparations: [],
      },
    );

    expect(
      await screen.findByText(/leftover batch is no longer available/i),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Log for both" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "New batch" }));
    expect(
      screen.getByLabelText("Actual cooked yield (g, optional)"),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Log for both" })).toBeEnabled();
  });

  it("numbers same-day batches per day rather than by global cook index", async () => {
    const olderSecondBatch: DiaryRecentPreparation = {
      ...olderBatch,
      mealRecipeId: mealRecipeId.parse("00000000-0000-4000-8000-000000000003"),
      mealId: testShortcode("meal", "MEL-2CCC"),
      remainingGrams: 180,
      remainingGramsUpper: undefined,
      remainingServings: 1,
      remainingServingsUpper: undefined,
    };
    await setup({ cooks: [batch, olderBatch, olderSecondBatch] });

    expect(
      screen.getByRole("button", { name: /^Cooked Dec 13/ }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: /^Batch 1 · Cooked Dec 11/ }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: /^Batch 2 · Cooked Dec 11/ }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Batch 3 · / })).toBeNull();
  });
});
