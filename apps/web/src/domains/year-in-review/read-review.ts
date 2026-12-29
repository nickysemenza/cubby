import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { z } from "zod";

// oxlint-disable-next-line cubby/domain-layers -- TanStack Start strips the authenticated handler and its server import from browser output.
import { readYearInReview } from "#web/year-in-review-boundary";

export const readReview = createServerFn({ method: "GET" })
  .validator(z.object({ year: z.number().int().optional() }))
  .handler(({ data }) => {
    setResponseHeader("Cache-Control", "private, no-store");
    return readYearInReview(getRequest().headers, data.year);
  });
