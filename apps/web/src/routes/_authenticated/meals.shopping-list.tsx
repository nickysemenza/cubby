import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { ShoppingListRoutePage } from "#web/route-page/meal/ui/pages/shopping-list-page";
import {
  parseExcludedMeals,
  shoppingListSearchDefaults,
  shoppingListSearchSchema,
} from "~/domains/meal/ui/meal-search";
import { shoppingListRead } from "~/domains/meal/ui/use-shopping-list";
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
