import { workResearchInput } from "@cubby/schemas/work-queue";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { ResearchPage } from "#web/route-page/work-queue/ui/pages/research-page";
import { pageTitle } from "~/lib/page-title";

export const Route = createFileRoute("/_authenticated/work/research")({
  validateSearch: z.object({
    view: workResearchInput.shape.view.unwrap().optional().catch(undefined),
    entity: workResearchInput.shape.entity.catch(undefined),
    query: workResearchInput.shape.query.catch(undefined),
    pageIndex: workResearchInput.shape.pageIndex
      .unwrap()
      .optional()
      .catch(undefined),
  }),
  head: () => ({ meta: [{ title: pageTitle("Research") }] }),
  component: ResearchPage,
});
