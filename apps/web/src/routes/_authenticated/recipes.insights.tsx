import { createFileRoute, redirect } from "@tanstack/react-router";

// Legacy `/recipes/insights` links open the Insights view inside Recipes.
export const Route = createFileRoute("/_authenticated/recipes/insights")({
  beforeLoad: () => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      to: "/recipes",
      search: { view: "insights" },
      replace: true,
    });
  },
});
