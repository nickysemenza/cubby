import { createFileRoute } from "@tanstack/react-router";

import { FetchesPage } from "~/features/system/pages/fetches-page";
import { webFetch } from "~/integrations/tanstack-query/generated/domains/webFetch.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/fetches")({
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(webFetch.summary.queryOptions({}));
  },
  component: FetchesPage,
  head: () => ({ meta: [{ title: pageTitle("Fetches") }] }),
});
