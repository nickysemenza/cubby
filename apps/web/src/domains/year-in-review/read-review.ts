import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeader } from "@tanstack/react-start/server";
import { z } from "zod";

// fallow-ignore-next-line boundary-violation -- TanStack keeps this conditional HTTP import inside the server handler.
import { readYearInReview } from "#web/year-in-review-boundary";

export const readReview = createServerFn({ method: "GET" })
  .validator(z.object({ year: z.number().int().optional() }))
  .handler(({ data }) => {
    setResponseHeader("Cache-Control", "private, no-store");
    return readYearInReview(getRequest().headers, data.year);
  });
