import { vendorShortcode } from "@cubby/schemas/identifiers";
import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { Page } from "~/entity/page/page";
import { NOC_LENSES, NOC_WINDOWS } from "~/features/system/noc/noc-model";
import { nocTopologyInput, SystemNoc } from "~/features/system/noc/system-noc";
import { observability } from "~/integrations/tanstack-query/generated/domains/observability.gen";
import { pageTitle } from "~/lib/page-title";

// A stale or partial link still opens the map with its defaults.
const searchSchema = z.object({
  window: z.enum(NOC_WINDOWS).optional().catch(undefined),
  lens: z.enum(NOC_LENSES).optional().catch(undefined),
  vendor: vendorShortcode.optional().catch(undefined),
  node: z.string().min(1).optional().catch(undefined),
  edge: z.string().min(1).optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/")({
  validateSearch: searchSchema,
  loaderDeps: ({ search }) => ({
    window: search.window,
    vendor: search.vendor,
  }),
  loader: ({ context, deps }) => {
    void context.queryClient.prefetchQuery(
      observability.nocTopology.queryOptions(nocTopologyInput(deps)),
    );
  },
  component: SystemRoute,
  head: () => ({ meta: [{ title: pageTitle("System") }] }),
});

function SystemRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <Page variant="bare" layout="viewport">
      <div className="flex h-full min-h-0 flex-col bg-background">
        <h1 className="sr-only">System</h1>
        <SystemNoc
          search={search}
          onSearchChange={(next) =>
            void navigate({ search: next, replace: true })
          }
        />
      </div>
    </Page>
  );
}
