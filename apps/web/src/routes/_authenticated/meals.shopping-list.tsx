import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import {
  parseExcludedMeals,
  shoppingListSearchDefaults,
  shoppingListSearchSchema,
} from "~/features/meal/meal-search";
import { ShoppingListRoutePage } from "~/features/meal/pages/shopping-list-page";
import { shoppingListRead } from "~/features/meal/use-shopping-list";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/meals/shopping-list")({
  validateSearch: shoppingListSearchSchema,
  search: { middlewares: [stripSearchParams(shoppingListSearchDefaults)] },
  loaderDeps: ({ search: { from, to, excluded } }) => ({ from, to, excluded }),
  loader: ({ context, deps }) => {
    void context.queryClient.prefetchQuery(
      shoppingListRead(deps.from, deps.to, parseExcludedMeals(deps.excluded))
        .options,
    );
  },
  component: ShoppingListRoutePage,
  head: () => ({ meta: [{ title: pageTitle("Shopping list") }] }),
});
