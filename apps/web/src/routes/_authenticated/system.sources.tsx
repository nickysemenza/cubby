import { mailCoverageView } from "@cubby/schemas/mail-coverage";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { ensureEntityMetadata } from "~/entity/metadata";
import { SourcesPage } from "~/features/system/pages/sources-page";
import { sourcesOverviewQueryOptions } from "~/features/system/sources/sources-observability";
import { purchaseImport } from "~/integrations/tanstack-query/generated/domains/purchaseImport.gen";
import { pageTitle } from "~/lib/page-title";

const searchSchema = z.object({
  vendor: z.string().optional(),
  mailbox: z.string().optional(),
  account: z.string().optional(),
  // An unknown view shows all Vendors rather than a route error.
  view: mailCoverageView.optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/sources")({
  validateSearch: searchSchema,
  beforeLoad: async ({ context }) => {
    // Disclosed Email rows and receipt evidence must work without a prior entity-page visit.
    await Promise.all(
      (
        [
          "email",
          "vendor",
          "vendorAccount",
          "purchase",
          "run",
          "shopOrder",
        ] as const
      ).map((entity) => ensureEntityMetadata(context.queryClient, entity)),
    );
  },
  loader: ({ context }) => {
    void context.queryClient.prefetchQuery(
      purchaseImport.mailCoverage.queryOptions({}),
    );
    void context.queryClient.prefetchQuery(sourcesOverviewQueryOptions());
  },
  head: () => ({ meta: [{ title: pageTitle("Sources") }] }),
  component: SourcesPage,
});
