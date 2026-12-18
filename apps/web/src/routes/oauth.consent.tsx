import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { OAuthConsentPage } from "#web/route-page/auth/ui/pages/oauth-consent-page";
import { pageTitle } from "~/lib/page-title";
import { urlStringParam } from "~/lib/search-params";

// Only the two params this screen renders from. The rest of the signed
// authorize query stays in the address bar untouched — the oauthProviderClient
// fetch hook reads it from `window.location.search` when consent is submitted.
// See auth.$authView for why widening this is the wrong move.
const searchSchema = z.object({
  client_id: urlStringParam,
  scope: urlStringParam,
});

export const Route = createFileRoute("/oauth/consent")({
  validateSearch: searchSchema,
  head: () => ({ meta: [{ title: pageTitle("Authorize app") }] }),
  component: OAuthConsentPage,
});
