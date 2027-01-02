import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { HealthPage } from "#web/route-page/health/ui/pages/health-page";
import { pageTitle } from "~/lib/page-title";

const healthSearchSchema = z.object({
  tab: z
    .enum(["trends", "measurements", "coaching"])
    .optional()
    .catch(undefined),
});

export const Route = createFileRoute("/_authenticated/health")({
  validateSearch: healthSearchSchema,
  component: HealthPage,
  head: () => ({ meta: [{ title: pageTitle("Health") }] }),
});
