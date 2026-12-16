import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { USDAFoodList } from "~/domains/usda-food/ui/usdafoodlist";
import { search as usdaSearch } from "~/entity/generated/entity-search.usda-food.gen";
import { ensureEntityMetadata } from "~/entity/metadata";
import { listChromePage } from "~/entity/routing/list-page";
import { pageTitle } from "~/lib/page-title";

// Bound to a const, not inlined into the options object: the router plugin's
// splitter re-parses an inlined call expression with a JSX-less babel config,
// so only the identifier path survives a page body that renders JSX.
const USDAPage = listChromePage({
  title: "USDA Foods",
  entity: "usda-food",
  page: USDAFoodList,
});

export const Route = createFileRoute("/_authenticated/usda/")({
  beforeLoad: ({ context }) =>
    ensureEntityMetadata(context.queryClient, "usda-food").then(
      () => undefined,
    ),
  validateSearch: usdaSearch.validate,
  search: {
    middlewares: [stripSearchParams(usdaSearch.defaults)],
  },
  head: () => ({ meta: [{ title: pageTitle("USDA") }] }),
  component: USDAPage,
});
