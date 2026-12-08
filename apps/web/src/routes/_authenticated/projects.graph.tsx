import { createFileRoute } from "@tanstack/react-router";

import { ProjectGraphPage } from "~/features/project/pages/project-graph-page";
import { projectGraphSearchSchema } from "~/features/project/project-graph-search";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/projects/graph")({
  validateSearch: projectGraphSearchSchema,
  component: ProjectGraphPage,
  head: () => ({ meta: [{ title: pageTitle("Projects & tasks graph") }] }),
});
