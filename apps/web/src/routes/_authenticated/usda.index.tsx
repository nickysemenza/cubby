import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { USDAPage } from "#web/route-page/usda-food/ui/pages/usda-list-pages";
import { search as usdaSearch } from "~/entity/generated/entity-search.usda-food.gen";
import { ensureEntityMetadata } from "~/entity/metadata";
import { pageTitle } from "~/lib/page-title";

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
