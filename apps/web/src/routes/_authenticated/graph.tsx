import { entitySchema } from "@cubby/schemas/entity";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { GraphPage } from "#web/route-page/graph/ui/pages/graph-page";
import { ensureEntityMetadata } from "~/entity/metadata";
import { pageTitle } from "~/lib/page-title";

// A partial or stale link still offers a starting-record picker.
const searchSchema = z.object({
  source: entitySchema.optional().catch(undefined),
  id: z.string().min(1).optional().catch(undefined),
  /** A curated connection view or `relation:<key>`; opens its records. */
  view: z.string().min(1).optional().catch(undefined),
  mode: z.enum(["map", "records"]).optional().catch(undefined),
  selected: z.string().optional().catch(undefined),
  destination: z.string().optional().catch(undefined),
  start: z.string().optional().catch(undefined),
});

/** The one record-rooted explorer: the connection map and each connected view's records. */
export const Route = createFileRoute("/_authenticated/graph")({
  validateSearch: searchSchema,
  beforeLoad: async ({ context, search }) => {
    if (search.source)
      await ensureEntityMetadata(context.queryClient, search.source);
  },
  head: () => ({ meta: [{ title: pageTitle("Graph") }] }),
  component: GraphPage,
});
