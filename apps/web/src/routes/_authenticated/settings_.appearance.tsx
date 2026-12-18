import { createFileRoute } from "@tanstack/react-router";

import { SettingsAppearancePage } from "#web/route-page/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/appearance")({
  component: SettingsAppearancePage,
  head: () => ({ meta: [{ title: pageTitle("Appearance") }] }),
});
