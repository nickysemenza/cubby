import { createFileRoute } from "@tanstack/react-router";

import { ProjectGraphPage } from "#web/route-page/project/ui/pages/project-graph-page";
import { projectGraphSearchSchema } from "~/domains/project/ui/project-graph-search";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/projects/graph")({
  validateSearch: projectGraphSearchSchema,
  component: ProjectGraphPage,
  head: () => ({ meta: [{ title: pageTitle("Projects & tasks graph") }] }),
});
