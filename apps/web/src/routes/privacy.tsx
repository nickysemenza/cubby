import { createFileRoute } from "@tanstack/react-router";

import { PrivacyPage } from "#web/route-page/legal/ui/pages/privacy-page";
import { pageTitle } from "~/lib/page-title";

// Public by design: Google's OAuth consent screen requires an unauthenticated
// privacy-policy URL on an authorized domain, and the restricted `gmail.readonly`
// and `calendar.readonly` scopes require the Limited Use disclosure below.
export const Route = createFileRoute("/privacy")({
  head: () => ({ meta: [{ title: pageTitle("Privacy") }] }),
  component: PrivacyPage,
});
