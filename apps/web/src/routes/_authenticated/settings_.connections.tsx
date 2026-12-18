import { createFileRoute } from "@tanstack/react-router";

import { SettingsConnectionsPage } from "#web/route-page/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/connections")({
  component: SettingsConnectionsPage,
  head: () => ({ meta: [{ title: pageTitle("Connections") }] }),
});
