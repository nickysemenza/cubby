import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { entityListLoader } from "~/entity/entity-list-ssr";
import { entitySearch } from "~/entity/generated/entity-search.gen";
import { ensureEntityMetadata } from "~/entity/metadata";
import { listPage } from "~/entity/routing/list-page";
import { pageTitle } from "~/lib/page-title";

// Bound to a const, not inlined into the options object: the router plugin's
// splitter re-parses an inlined call expression with a JSX-less babel config.
const RunsPage = listPage({ entity: "run" });
const loadRuns = entityListLoader("run");

/** The Runs list inside System; a Run's record stays at `/runs/$shortcode`. */
export const Route = createFileRoute("/_authenticated/system/runs")({
  beforeLoad: ({ context }) =>
    ensureEntityMetadata(context.queryClient, "run").then(() => undefined),
  validateSearch: entitySearch.run.validate,
  search: { middlewares: [stripSearchParams(entitySearch.run.defaults)] },
  loaderDeps: ({ search }) => search,
  loader: loadRuns,
  head: () => ({ meta: [{ title: pageTitle("Runs") }] }),
  component: RunsPage,
});
