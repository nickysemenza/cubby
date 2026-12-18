import { createFileRoute } from "@tanstack/react-router";

import { SettingsMaintenancePage } from "#web/route-page/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/maintenance")({
  component: SettingsMaintenancePage,
  head: () => ({ meta: [{ title: pageTitle("Maintenance") }] }),
});
