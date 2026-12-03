import { purchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { entityMetadataQueryOptions } from "~/entity/metadata";
import { SettingsPage } from "~/features/account/settings-page";
import { aiFunding } from "~/integrations/tanstack-query/generated/domains/aiFunding.gen";
import { ledgerParty } from "~/integrations/tanstack-query/generated/domains/ledgerParty.gen";
import { oauth } from "~/integrations/tanstack-query/generated/domains/oauth.gen";
import { run } from "~/integrations/tanstack-query/generated/domains/run.gen";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings")({
  validateSearch: z.object({
    purchaseAgent: purchaseAgentConnectionStatus.optional().catch(undefined),
  }),
  // Starts the reads the cards stream. Better Auth's lists (sessions, sign-in
  // methods, API keys) and the ChatGPT status are browser requests.
  loader: ({ context }) => {
    const { queryClient } = context;
    void Promise.allSettled([
      queryClient.prefetchQuery(oauth.listConnectedApps.queryOptions(null)),
      queryClient.prefetchQuery(aiFunding.status.queryOptions({})),
      queryClient.prefetchQuery(run.agentConnection.queryOptions()),
      queryClient.prefetchQuery(ledgerParty.memberLogins.queryOptions(null)),
      queryClient.prefetchQuery(entityMetadataQueryOptions("ledgerParty")),
    ]);
  },
  component: SettingsRoute,
  head: () => ({ meta: [{ title: pageTitle("Settings") }] }),
});

function SettingsRoute() {
  const purchaseAgent = Route.useSearch({
    select: (search) => search.purchaseAgent,
  });
  return <SettingsPage purchaseAgent={purchaseAgent} />;
}
