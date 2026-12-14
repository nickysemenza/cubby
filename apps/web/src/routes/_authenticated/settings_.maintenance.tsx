import { createFileRoute } from "@tanstack/react-router";

import { SettingsPage } from "~/features/account/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/maintenance")({
  component: () => <SettingsPage section="maintenance" />,
  head: () => ({ meta: [{ title: pageTitle("Maintenance") }] }),
});
