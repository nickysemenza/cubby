import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { QualityPage } from "~/domains/system/ui/quality/quality-page";
import { qualityView } from "~/domains/system/ui/quality/quality-search";
import { Page } from "~/entity/page/page";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { pageTitle } from "~/lib/page-title";

const searchSchema = z.object({
  // An unknown view shows the scorecard rather than a route error.
  view: qualityView.optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/quality")({
  validateSearch: searchSchema,
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(
      observability.qualityOverview.queryOptions({ preferSnapshot: true }),
    );
  },
  component: QualityRoute,
  head: () => ({ meta: [{ title: pageTitle("Data quality") }] }),
});

function QualityRoute() {
  const navigate = Route.useNavigate();
  const { view } = Route.useSearch();
  return (
    <Page
      variant="list"
      deferredBody
      title="Data quality"
      layout="full"
      bodyGutter="standard"
    >
      <QualityPage
        view={view}
        onViewChange={(next) =>
          void navigate({
            search: (previous) => ({
              ...previous,
              view: next === "scorecard" ? undefined : next,
            }),
            replace: true,
          })
        }
      />
    </Page>
  );
}
