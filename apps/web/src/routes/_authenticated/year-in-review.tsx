import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { readReview } from "~/domains/year-in-review/read-review";
import { chapterFromSearch } from "~/domains/year-in-review/review";
import { YearInReviewPage } from "~/domains/year-in-review/ui/year-in-review-page";
import { pageTitle } from "~/lib/page-title";

const search = z.object({
  year: z.coerce.number().int().optional().catch(undefined),
  chapter: z.unknown().optional().transform(chapterFromSearch),
});

export const Route = createFileRoute("/_authenticated/year-in-review")({
  validateSearch: search,
  loaderDeps: ({ search }) => ({ year: search.year }),
  loader: ({ deps }) => readReview({ data: deps }),
  head: () => ({ meta: [{ title: pageTitle("Year in Review") }] }),
  component: YearInReviewPage,
});
