import type { diaryFoodHistoryOut } from "@cubby/schemas/diary";
import { testShortcode } from "@cubby/schemas/testing";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import type { z } from "zod";

import { diary } from "~/integrations/tanstack-query/generated/domains/diary.gen";

import { FoodHistory } from "./food-history";

vi.mock("~/entity/components/entity-ref-link", () => ({
  EntityRefLink: ({ data }: { data: { id: string; name: string } }) => (
    <a href={`/recipes/${data.id}`}>{data.name}</a>
  ),
}));

describe("Food history", () => {
  it("shows recipe usage independently of direct servings", async () => {
    const subject = {
      kind: "ingredient",
      ingredientId: testShortcode("ingredient", "ING-2AAA"),
    } as const;
    const recipeId = testShortcode("recipe", "RCP-2AAA");
    const fixture: z.output<typeof diaryFoodHistoryOut> = {
      subject,
      name: "Squash",
      windowFrom: "2026-06-17",
      windowTo: "2026-12-14",
      people: [],
      usedInRecipeCount: 1,
      usedInRecipes: [
        {
          recipeId,
          name: "Roasted vegetable stew",
          sectionName: "Vegetables",
          role: "option",
          quantityText: "2 cups",
        },
      ],
    };
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity } },
    });
    client.setQueryData(
      diary.foodHistory.queryOptions({ subject }).queryKey,
      fixture,
    );
    render(
      <QueryClientProvider client={client}>
        <FoodHistory subject={subject} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Food history" }));

    const usages = await screen.findByRole("region", {
      name: "Used in recipes",
    });
    expect(
      screen.getByText("No servings recorded in this period."),
    ).toBeVisible();
    expect(
      within(usages).getByRole("link", { name: "Roasted vegetable stew" }),
    ).toHaveAttribute("href", `/recipes/${recipeId}`);
    expect(
      within(usages).getByText("Vegetables · Alternative · 2 cups"),
    ).toBeVisible();
  });
});
