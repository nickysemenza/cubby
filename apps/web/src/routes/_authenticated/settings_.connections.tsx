import { createFileRoute } from "@tanstack/react-router";

import { SettingsPage } from "~/features/account/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/connections")({
  component: () => <SettingsPage section="connections" />,
  head: () => ({ meta: [{ title: pageTitle("Connections") }] }),
});
