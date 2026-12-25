import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { PointsPage } from "#web/route-page/finance/ui/pages/points-page";
import { pageTitle } from "~/lib/page-title";

const pointsSearchSchema = z.object({
  from: z.string().optional().catch(undefined),
  to: z.string().optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/finance/points")({
  validateSearch: pointsSearchSchema,
  component: PointsPage,
  head: () => ({ meta: [{ title: pageTitle("Points") }] }),
});
