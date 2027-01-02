import { workResearchInput } from "@cubby/schemas/work-queue";
import { createFileRoute, redirect } from "@tanstack/react-router";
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
  beforeLoad: ({ search }) => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect control flow
    throw redirect({
      to: "/work",
      search: {
        ...(search.entity ? { entity: search.entity } : {}),
        ...(search.query ? { query: search.query } : {}),
      },
      replace: true,
    });
  },
  head: () => ({ meta: [{ title: pageTitle("Research") }] }),
  component: ResearchPage,
});
