import { purchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { SettingsPurchasesPage } from "#web/route-page/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/purchases")({
  validateSearch: z.object({
    purchaseAgent: purchaseAgentConnectionStatus.optional().catch(undefined),
  }),
  component: SettingsPurchasesPage,
  head: () => ({ meta: [{ title: pageTitle("Mail & purchases") }] }),
});
