import type { MealRecipePreparationOut } from "@cubby/schemas/meal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";

import {
  budgetsFixture,
  DINERS,
  DINNER,
  portionFixture,
  preparationFixture,
} from "./portion-plan.fixtures";
import { SharedPortionBalancer } from "./shared-portion-balancer";

afterEach(() => vi.restoreAllMocks());

function setup(
  overrides: Partial<MealRecipePreparationOut> = {},
  budgets = budgetsFixture(300, 300),
) {
  const preparation = preparationFixture(overrides);
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, enabled: false } },
  });
  client.setQueryData(
    meal.getPreparations.queryOptions({ mealId: DINNER }).queryKey,
    { mealId: DINNER, preparations: [preparation] },
  );
  const mutationFn = vi.fn().mockResolvedValue({});
  const options = meal.savePreparation.mutationOptions();
  vi.spyOn(meal.savePreparation, "mutationOptions").mockImplementation(
    (extra) => ({ ...options, ...extra, mutationFn }),
  );
  render(
    <QueryClientProvider client={client}>
      <SharedPortionBalancer
        sourceMealId={DINNER}
        targetMealId={DINNER}
        mealRecipeId={preparation.mealRecipeId}
        budgets={budgets}
        onClose={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return mutationFn;
}

const amount = (name: string) =>
  screen.findByLabelText<HTMLInputElement>(new RegExp(`${name} amount in`));
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));

describe("SharedPortionBalancer", () => {
  it("opens on portions that fit, shows the leftovers and saves them as plans", async () => {
    const save = setup();
    expect(await amount("Alex")).toHaveValue("150");
    expect(await amount("Sam")).toHaveValue("150");
    expect(screen.getByText("300 g left over")).toBeVisible();
    expect(save).not.toHaveBeenCalled();
    press("Save portions");
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[0]).toMatchObject({
      changes: [DINERS[0], DINERS[1]].map(({ id }) => ({
        action: "set",
        ledgerPartyId: id,
        amount: { value: 150, unit: "g" },
        intakeIntent: "planned",
      })),
    });
  });

  it("divides everything, or evenly splits what is served, only on request", async () => {
    setup({}, budgetsFixture(200, 100));
    expect(await amount("Alex")).toHaveValue("100");
    press("Divide all");
    expect(await amount("Alex")).toHaveValue("400");
    expect(await amount("Sam")).toHaveValue("200");
    expect(screen.getByText("0 g left over")).toBeVisible();
    press("Fit remaining budgets");
    expect(await amount("Sam")).toHaveValue("50");
    press("Split evenly");
    expect(await amount("Alex")).toHaveValue("75");
    expect(await amount("Sam")).toHaveValue("75");
  });

  it("never replaces portions that were already chosen", async () => {
    setup({ portions: [portionFixture(DINERS[0], DINNER, 90)] });
    expect(await amount("Alex")).toHaveValue("90");
    expect(await amount("Sam")).toHaveValue("");
  });

  it("edits a previously chosen recipe portion on the existing preparation", async () => {
    const portion = portionFixture(DINERS[0], DINNER, 90);
    const save = setup({ portions: [portion] });
    fireEvent.change(await amount("Alex"), { target: { value: "120" } });
    press("Save portions");
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0]?.[0].changes).toEqual([
      {
        action: "set",
        mealId: DINNER,
        ledgerPartyId: DINERS[0].id,
        amount: { value: 120, unit: "g" },
      },
    ]);
  });

  it("refits an untouched suggestion around food shared with guests", async () => {
    setup();
    expect(await amount("Alex")).toHaveValue("150");
    fireEvent.change(screen.getByLabelText(/Shared with guests/), {
      target: { value: "400" },
    });
    await waitFor(async () => expect(await amount("Alex")).toHaveValue("100"));
    press("Clear");
    expect(await amount("Alex")).toHaveValue("");
  });

  it.each([
    ["200", "At least 100 g left over"],
    ["300", "Up to 100 g left or 100 g over batch"],
    ["350", "Up to 200 g over batch"],
    ["400", "At least 100 g over batch"],
  ])("keeps both ends of a ranged yield at %s g each", async (each, label) => {
    setup({
      actualYieldGrams: null,
      yieldBasis: { kind: "estimated", lowerGrams: 500, upperGrams: 700 },
    });
    for (const name of ["Alex", "Sam"])
      fireEvent.change(await amount(name), { target: { value: each } });
    expect(await screen.findByText(label)).toBeVisible();
  });

  it("does not ask for an amount when nothing is left to split", async () => {
    setup({ portions: [portionFixture(DINERS[2], DINNER, 600)] });
    await amount("Alex");
    expect(screen.getByRole("button", { name: "Split evenly" })).toBeDisabled();
    expect(screen.getByText(/enough left in this batch/)).toBeVisible();
    expect(screen.queryByText(/Enter an amount to split/)).toBeNull();
  });

  it("asks for an amount when only the batch size is uncertain", async () => {
    setup(
      {
        actualYieldGrams: null,
        yieldBasis: { kind: "estimated", lowerGrams: 500, upperGrams: 700 },
      },
      budgetsFixture(0, 0),
    );
    await amount("Alex");
    expect(screen.getByText(/Enter an amount to split/)).toBeVisible();
  });

  it("explains why it cannot fit and still splits evenly", async () => {
    setup({}, budgetsFixture(0, 0));
    expect(await amount("Alex")).toHaveValue("");
    expect(
      screen.getByRole("button", { name: "Fit remaining budgets" }),
    ).toBeDisabled();
    expect(screen.getByText(/enough calories left/)).toBeVisible();
    press("Split evenly");
    expect(await amount("Alex")).toHaveValue("300");
  });
});
