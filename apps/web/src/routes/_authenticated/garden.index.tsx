import { gardenCropKey } from "@cubby/schemas/garden-guide";
import { locationShortcode } from "@cubby/schemas/identifiers";
import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { z } from "zod";

import { GardenWorkbenchPage } from "#web/route-page/garden/ui/pages/garden-workbench-page";
import { pageTitle } from "~/lib/page-title";

const searchSchema = z.object({
  mode: z.enum(["timing", "practice", "plan"]).optional().catch(undefined),
  year: z.coerce.number().int().min(2000).max(2100).optional().catch(undefined),
  crop: gardenCropKey.optional().catch(undefined),
  location: locationShortcode.optional().catch(undefined),
});

const searchDefaults = {
  mode: undefined,
  year: undefined,
  crop: undefined,
  location: undefined,
} as const;

export const Route = createFileRoute("/_authenticated/garden/")({
  validateSearch: searchSchema,
  search: { middlewares: [stripSearchParams(searchDefaults)] },
  head: () => ({ meta: [{ title: pageTitle("Garden workbench") }] }),
  component: GardenWorkbenchPage,
});
