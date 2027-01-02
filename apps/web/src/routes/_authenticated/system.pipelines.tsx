import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

import { redirectSearchFromPipelines } from "~/domains/system/ui/background/background-search";

const legacyPipelinesSearch = z.object({
  view: z.string().max(40).optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/pipelines")({
  validateSearch: legacyPipelinesSearch,
  beforeLoad: ({ search }) => {
    const targetSearch = redirectSearchFromPipelines(search);
    if (targetSearch) {
      // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
      throw redirect({
        to: "/system/background",
        search: targetSearch,
        replace: true,
      });
    }
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({
      to: "/work",
      replace: true,
    });
  },
});
