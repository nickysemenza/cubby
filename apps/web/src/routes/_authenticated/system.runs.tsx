import { createFileRoute, stripSearchParams } from "@tanstack/react-router";

import { RunsPage } from "#web/route-page/run/ui/pages/runs-page";
import { entityListLoader } from "~/entity/entity-list-ssr";
import { listLoaderDeps } from "~/entity/entity-list/list-loader-deps";
import { search as runSearch } from "~/entity/generated/entity-search.run.gen";
import { ensureEntityMetadata } from "~/entity/metadata";
import { pageTitle } from "~/lib/page-title";

const loadRuns = entityListLoader("run");

/** The Runs list inside System; a Run's record stays at `/runs/$shortcode`. */
export const Route = createFileRoute("/_authenticated/system/runs")({
  beforeLoad: ({ context }) =>
    ensureEntityMetadata(context.queryClient, "run").then(() => undefined),
  validateSearch: runSearch.validate,
  search: { middlewares: [stripSearchParams(runSearch.defaults)] },
  loaderDeps: listLoaderDeps,
  loader: loadRuns,
  head: () => ({ meta: [{ title: pageTitle("Runs") }] }),
  component: RunsPage,
});
