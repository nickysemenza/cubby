import { purchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { SettingsPage } from "~/domains/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/purchases")({
  validateSearch: z.object({
    purchaseAgent: purchaseAgentConnectionStatus.optional().catch(undefined),
  }),
  component: PurchasesSettingsRoute,
  head: () => ({ meta: [{ title: pageTitle("Mail & purchases") }] }),
});

function PurchasesSettingsRoute() {
  const { purchaseAgent } = Route.useSearch();
  return <SettingsPage section="purchases" purchaseAgent={purchaseAgent} />;
}
