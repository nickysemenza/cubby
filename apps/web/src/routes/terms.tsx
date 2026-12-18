import { createFileRoute } from "@tanstack/react-router";

import { TermsPage } from "#web/route-page/legal/ui/pages/terms-page";
import { pageTitle } from "~/lib/page-title";

// Public by design: Google's OAuth consent screen requires an unauthenticated
// terms-of-service URL on an authorized domain.
export const Route = createFileRoute("/terms")({
  head: () => ({ meta: [{ title: pageTitle("Terms") }] }),
  component: TermsPage,
});
