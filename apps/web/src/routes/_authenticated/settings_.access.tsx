import { createFileRoute } from "@tanstack/react-router";

import { SettingsAccessPage } from "#web/route-page/account/ui/settings-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/settings_/access")({
  component: SettingsAccessPage,
  head: () => ({ meta: [{ title: pageTitle("Access") }] }),
});
