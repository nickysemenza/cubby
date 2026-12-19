import { createFileRoute } from "@tanstack/react-router";

import { ProjectMatrixPage } from "#web/route-page/project/ui/pages/project-matrix-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/projects/matrix")({
  component: ProjectMatrixPage,
  head: () => ({ meta: [{ title: pageTitle("Project matrix") }] }),
});
