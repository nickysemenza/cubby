import { createFileRoute } from "@tanstack/react-router";

import { ExplorePage } from "#web/route-page/plot/ui/pages/explore-page";
import { exploreSearchSchema } from "~/domains/plot/ui/explore-search";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/explore")({
  validateSearch: (raw) => exploreSearchSchema.parse(raw),
  component: ExplorePage,
  head: () => ({ meta: [{ title: pageTitle("Explore") }] }),
});
