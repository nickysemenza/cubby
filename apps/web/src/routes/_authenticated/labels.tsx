import { createFileRoute, stripSearchParams } from "@tanstack/react-router";
import { z } from "zod";

import { LabelsPage } from "#web/route-page/labels/ui/pages/labels-page";
import { pageTitle } from "~/lib/page-title";
import { urlStringParam } from "~/lib/search-params";

const searchParamsSchema = z.object({
  codes: urlStringParam,
  format: z.enum(["pls134", "pls763", "ptouch"]).optional().catch(undefined),
  skip: z.coerce.number().int().min(0).optional().catch(undefined),
  copies: z.coerce.number().int().min(1).optional().catch(undefined),
});

const searchDefaults = {
  codes: undefined,
  format: undefined,
  skip: undefined,
  copies: undefined,
} as const;

export const Route = createFileRoute("/_authenticated/labels")({
  validateSearch: searchParamsSchema,
  search: { middlewares: [stripSearchParams(searchDefaults)] },
  component: LabelsPage,
  head: () => ({ meta: [{ title: pageTitle("Print labels") }] }),
});
