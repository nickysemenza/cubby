import { createFileRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";

import { redirectFromPipelines } from "~/domains/system/ui/background/background-search";

const legacyPipelinesSearch = z.object({
  view: z.string().max(40).optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/pipelines")({
  validateSearch: legacyPipelinesSearch,
  beforeLoad: ({ search }) => {
    const target = redirectFromPipelines(search);
    // oxlint-disable-next-line typescript/only-throw-error -- TanStack Router redirect/notFound control flow
    throw redirect({ ...target, replace: true });
  },
});
