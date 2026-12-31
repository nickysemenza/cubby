import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

import { redirectSearchFromPipelines } from "~/domains/system/ui/background/background-search";

const legacyPipelinesSearch = z.object({
  view: z.enum(["overview", "queue", "map"]).optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/pipelines")({
  validateSearch: legacyPipelinesSearch,
  beforeLoad: ({ search }) => {
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      to: "/system/background",
      search: redirectSearchFromPipelines(search),
      replace: true,
    });
  },
});
