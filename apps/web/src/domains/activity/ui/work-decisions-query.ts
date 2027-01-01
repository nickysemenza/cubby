import type { NeedsYouDomain, NeedsYouUrgency } from "@cubby/schemas/needs-you";
import { z } from "zod";

import { machinery } from "~/integrations/tanstack-query/generated/domains/machinery.gen";

export function workDecisionsQuery({
  limit = 50,
  domain,
  urgency,
}: {
  limit?: number;
  domain?: NeedsYouDomain;
  urgency?: NeedsYouUrgency;
} = {}) {
  return machinery.needsYou.infiniteQueryOptions(
    { limit, ...(domain ? { domain } : {}), ...(urgency ? { urgency } : {}) },
    {
      pageParamSchema: z.number().int().nonnegative(),
      initialPageParam: 0,
      page: (input, offset) => ({ ...input, offset }),
      getNextPageParam: (last, _pages, offset) =>
        offset + limit < last.clusterCount ? offset + limit : undefined,
    },
  );
}
