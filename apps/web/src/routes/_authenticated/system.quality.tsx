import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

import { QualityRoutePage } from "#web/route-page/system/ui/pages/quality-route-page";
import {
  isRetiredQualityView,
  qualitySearchView,
} from "~/domains/system/ui/quality/quality-search";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { pageTitle } from "~/lib/page-title";

const searchSchema = z.object({
  // An unknown view shows Integrity rather than a route error.
  view: qualitySearchView.optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/quality")({
  validateSearch: searchSchema,
  beforeLoad: ({ search }) => {
    if (isRetiredQualityView(search.view)) {
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({
        to: "/work",
        search: { tab: "checklists" },
        replace: true,
      });
    }
  },
  loaderDeps: ({ search }) => ({ view: search.view ?? "integrity" }),
  loader: ({ context, deps }) => {
    if (deps.view === "external-ids" || deps.view === "lineage") {
      void context.queryClient.prefetchQuery(
        observability.qualityOverview.queryOptions({ preferSnapshot: true }),
      );
    }
  },
  component: QualityRoutePage,
  head: () => ({ meta: [{ title: pageTitle("Data quality") }] }),
});
