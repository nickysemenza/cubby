import { testShortcode } from "@cubby/schemas/testing";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { DetailRecordOf } from "~/entity/entity-detail/detail-record";

import {
  useRecipeReportSetting,
  useRecipeWorkflow,
} from "./recipe-workflow-state";

const recipe = {
  id: testShortcode("recipe", "RCP-4K7M"),
  sections: [],
} as unknown as DetailRecordOf<"recipe">;

function Controls() {
  const workflow = useRecipeWorkflow(recipe);
  const setting = useRecipeReportSetting(recipe);
  return (
    <>
      <button type="button" onClick={() => workflow.setView("cook")}>
        Cook
      </button>
      <button type="button" onClick={() => workflow.setScale(2)}>
        Double
      </button>
      <button
        type="button"
        onClick={() => workflow.setNutritionBasis("serving")}
      >
        Per serving
      </button>
      <output>{JSON.stringify(setting ?? null)}</output>
    </>
  );
}

async function openRecipe(path: string) {
  const root = createRootRoute();
  const signedIn = createRoute({
    getParentRoute: () => root,
    id: "_authenticated",
  });
  const page = createRoute({
    getParentRoute: () => signedIn,
    path: "recipes/$shortcode",
    component: Controls,
  });
  const router = createRouter({
    routeTree: root.addChildren([signedIn.addChildren([page])]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  render(<RouterProvider router={router as never} />);
  return router;
}

describe("the recipe's view, scale and basis", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["tab:nutrition", "all"])(
    "keeps #%s open when one of them changes",
    async (hash) => {
      vi.spyOn(window, "scrollTo").mockImplementation(() => {});
      const router = await openRecipe(`/recipes/${recipe.id}#${hash}`);
      for (const [name, search] of [
        ["Per serving", { nutritionBasis: "serving" }],
        ["Double", { nutritionBasis: "serving", scale: 2 }],
        ["Cook", { nutritionBasis: "serving", scale: 2, view: "cook" }],
      ] as const) {
        fireEvent.click(await screen.findByRole("button", { name }));
        await waitFor(() =>
          expect(router.state.location.search).toMatchObject(search),
        );
        expect(router.state.location.hash).toBe(hash);
      }
      // The pantry and cost reports answer for the same batch.
      expect(screen.getByRole("status")).toHaveTextContent('{"scale":2}');
    },
  );
});
