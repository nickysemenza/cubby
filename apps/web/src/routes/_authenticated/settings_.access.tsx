import { createFileRoute } from "@tanstack/react-router";

import { SettingsPage } from "~/domains/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/access")({
  component: () => <SettingsPage section="access" />,
  head: () => ({ meta: [{ title: pageTitle("Access") }] }),
});
