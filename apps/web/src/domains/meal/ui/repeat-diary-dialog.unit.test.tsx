import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { meal } from "~/integrations/tanstack-query/generated/domains/meal.gen";

import { lastWeekRange } from "./copy-meals";
import { RepeatDiaryDialog } from "./repeat-diary-dialog";

afterEach(() => vi.restoreAllMocks());

const lunch = testShortcode("meal", "MEL-2AAA");
const TARGET = "2026-06-16";

function setup(copyRange: () => Promise<{ copied: number }>) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, enabled: false } },
  });
  for (const date of ["2026-06-15", "2026-06-09"])
    client.setQueryData<unknown>(
      meal.getNutrition.queryOptions({ date }).queryKey,
      {
        people: [],
        meals: [
          {
            id: lunch,
            name: null,
            displayName: `Lunch on ${date}`,
            fields: { mealType: { result: { kind: "missing" } } },
          },
        ],
      },
    );
  const range = vi.fn(async (_input: unknown) => ({
    ...(await copyRange()),
    mealIds: [],
    skippedPortions: 0,
  }));
  const one = vi.fn().mockResolvedValue({ id: lunch });
  const rangeOptions = meal.copyRange.mutationOptions();
  const oneOptions = meal.duplicate.mutationOptions();
  vi.spyOn(meal.copyRange, "mutationOptions").mockImplementation((extra) => ({
    ...rangeOptions,
    ...extra,
    mutationFn: range,
  }));
  vi.spyOn(meal.duplicate, "mutationOptions").mockImplementation((extra) => ({
    ...oneOptions,
    ...extra,
    mutationFn: one,
  }));
  const onOpenChange = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <RepeatDiaryDialog
        open
        targetDate={TARGET}
        weekStart="2026-06-15"
        onOpenChange={onOpenChange}
      />
    </QueryClientProvider>,
  );
  return { range, one, onOpenChange };
}
const press = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));

describe("RepeatDiaryDialog", () => {
  it("repeats a meal, a day or last week with the dates each one needs", async () => {
    const success = vi.spyOn(toast, "success");
    const { range, one, onOpenChange } = setup(async () => ({ copied: 2 }));
    press("Repeat meal");
    await waitFor(() =>
      expect(success).toHaveBeenLastCalledWith("Meal planned for Jun 16"),
    );
    expect(one.mock.calls[0]?.[0]).toEqual({ mealId: lunch, date: TARGET });
    expect(onOpenChange).not.toHaveBeenCalled();

    press(/^Repeat day/);
    await waitFor(() =>
      expect(success).toHaveBeenLastCalledWith("2 meals planned for Jun 16"),
    );
    expect(range.mock.lastCall?.[0]).toEqual({
      from: "2026-06-15",
      to: "2026-06-15",
      targetFrom: TARGET,
    });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    press("Repeat last week");
    await waitFor(() =>
      expect(success).toHaveBeenLastCalledWith(
        "2 meals planned for the week of Jun 15",
      ),
    );
    expect(range.mock.lastCall?.[0]).toEqual({
      from: "2026-06-08",
      to: "2026-06-14",
      targetFrom: "2026-06-15",
    });
  });

  it("stays open with the chosen source day when nothing is copied or it fails", async () => {
    const info = vi.spyOn(toast, "info");
    let fail = false;
    const { range, onOpenChange } = setup(async () => {
      if (fail) throw new Error("Synthetic failure");
      return { copied: 0 };
    });
    press("Same day last week");
    expect(await screen.findByText("Lunch on 2026-06-09")).toBeVisible();
    press(/^Repeat day/);
    await waitFor(() =>
      expect(info).toHaveBeenCalledWith("No meals found on that day to copy."),
    );
    fail = true;
    press(/^Repeat day/);
    await waitFor(() => expect(range).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Repeat day/ })).toBeEnabled(),
    );
    expect(screen.getByText("Lunch on 2026-06-09")).toBeVisible();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("shifts whole calendar days across both daylight saving changes", () => {
    expect(lastWeekRange("2026-03-09")).toEqual({
      from: "2026-03-02",
      to: "2026-03-08",
      targetFrom: "2026-03-09",
    });
    expect(lastWeekRange("2026-11-02")).toEqual({
      from: "2026-10-26",
      to: "2026-11-01",
      targetFrom: "2026-11-02",
    });
  });
});
