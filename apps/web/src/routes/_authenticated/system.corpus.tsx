import { createFileRoute } from "@tanstack/react-router";

import { CorpusPage } from "#web/route-page/system/ui/pages/corpus-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/system/corpus")({
  component: CorpusPage,
  head: () => ({ meta: [{ title: pageTitle("Capture corpus") }] }),
});
