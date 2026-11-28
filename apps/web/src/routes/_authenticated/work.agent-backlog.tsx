import { createFileRoute } from "@tanstack/react-router";

import { RoutePending } from "~/entity/navigation/route-pending";
import { WorkQueuePage } from "~/features/work-queue/work-queue-page";
import { agentBacklogSearch } from "~/features/work-queue/work-queue-search";
import { pageTitle } from "~/lib/page-title";
import { RouteErrorComponent } from "~/ui/feedback/route-error";

export const Route = createFileRoute("/_authenticated/work/agent-backlog")({
  validateSearch: agentBacklogSearch,
  component: AgentBacklogRoute,
  pendingComponent: RoutePending,
  errorComponent: RouteErrorComponent,
  head: () => ({ meta: [{ title: pageTitle("Agent backlog") }] }),
});

function AgentBacklogRoute() {
  return <WorkQueuePage search={Route.useSearch()} preset="agent" />;
}
