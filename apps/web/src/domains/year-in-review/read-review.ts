import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { z } from "zod";

import { readYearInReview } from "#web/year-in-review-boundary";

export const readReview = createServerFn({ method: "GET" })
  .validator(z.object({ year: z.number().int().optional() }))
  .handler(({ data }) => {
    setResponseHeader("Cache-Control", "private, no-store");
    return readYearInReview(getRequest().headers, data.year);
  });
