import { scoredEntities } from "@cubby/schemas/data-quality";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { QualityRoutePage } from "#web/route-page/system/ui/pages/quality-route-page";
import { qualityView } from "~/domains/system/ui/quality/quality-search";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { pageTitle } from "~/lib/page-title";

const searchSchema = z.object({
  // An unknown view shows the scorecard rather than a route error.
  view: qualityView.optional().catch(undefined),
  /** The rubric's record type and the record checked against it. */
  entity: z.enum(scoredEntities).optional().catch(undefined),
  record: z.string().optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/quality")({
  validateSearch: searchSchema,
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(
      observability.qualityOverview.queryOptions({ preferSnapshot: true }),
    );
  },
  component: QualityRoutePage,
  head: () => ({ meta: [{ title: pageTitle("Data quality") }] }),
});
