import { purchaseAgentConnectionStatus } from "@cubby/schemas/purchase-import-debug";
import {
  createFileRoute,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { z } from "zod";

import { legacySettingsDestination } from "~/features/account/settings-redirect";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings")({
  validateSearch: z.object({
    purchaseAgent: purchaseAgentConnectionStatus.optional().catch(undefined),
  }),
  component: LegacySettingsRoute,
  head: () => ({ meta: [{ title: pageTitle("Settings") }] }),
});

function LegacySettingsRoute() {
  const navigate = useNavigate();
  const location = useLocation();
  const { purchaseAgent } = Route.useSearch();
  useEffect(() => {
    const destination = legacySettingsDestination(
      location.hash,
      purchaseAgent !== undefined,
    );
    if (destination.to === "/system/infra") {
      void navigate({
        to: destination.to,
        search: { view: "usage" },
        hash: destination.hash,
        replace: true,
      });
    } else {
      void navigate({
        to: destination.to,
        search: (previous) => ({ ...previous, purchaseAgent }),
        hash: destination.hash,
        replace: true,
      });
    }
  }, [location.hash, navigate, purchaseAgent]);
  return null;
}
