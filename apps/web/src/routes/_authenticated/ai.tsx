import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";

import { Page } from "~/entity/page/page";
import {
  AI_USAGE_DEFAULT_DAYS,
  AiUsagePage,
} from "~/features/ai/ai-usage-page";
import { DbMetrics } from "~/features/ai/db-metrics";
import { DecisionsCatalog } from "~/features/ai/decisions-catalog";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { pageTitle } from "~/lib/page-title";
import { useTabParam } from "~/ui/hooks/use-tab-param";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";

const tabSchema = z.enum(["decisions", "usage", "database"]);

const searchSchema = z.object({
  tab: tabSchema.optional().catch(undefined),
  decision: z.string().max(200).optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/ai")({
  validateSearch: searchSchema,
  loaderDeps: ({ search }) => ({ tab: search.tab }),
  // Starts the open tab's first read; the Usage tab's recent calls stay a
  // browser read because their search and filters keep previous rows.
  loader: ({ context, deps }) => {
    if (deps.tab === "database") {
      void context.queryClient.prefetchQuery(
        ai.dbMetrics.queryOptions(undefined),
      );
      return;
    }
    void (deps.tab === "usage"
      ? context.queryClient.prefetchQuery(
          ai.usageSummary.queryOptions({ days: AI_USAGE_DEFAULT_DAYS }),
        )
      : context.queryClient.prefetchQuery(
          ai.decisionCatalog.queryOptions(undefined),
        ));
  },
  component: AiRoute,
  head: () => ({ meta: [{ title: pageTitle("AI") }] }),
});

function AiRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate({ from: "/ai" });
  const tabs = useTabParam(search.tab, "decisions", tabSchema, (next) =>
    navigate({ to: ".", search: (previous) => ({ ...previous, tab: next }) }),
  );
  return (
    <Page variant="list" listChrome="workbench" title="AI">
      <Tabs value={tabs.value} onValueChange={tabs.onValueChange}>
        <TabsList
          variant="line"
          className="h-auto max-w-full flex-wrap justify-start gap-2 [&>[data-slot=tabs-trigger]]:flex-none"
        >
          <TabsTrigger value="decisions">Decisions</TabsTrigger>
          <TabsTrigger value="usage">Usage</TabsTrigger>
          <TabsTrigger value="database">Database</TabsTrigger>
        </TabsList>
        <TabsContent value="decisions">
          {tabs.value === "decisions" ? (
            <DecisionsCatalog
              selected={search.decision}
              onSelect={(decision) =>
                void navigate({
                  to: ".",
                  search: (previous) => ({ ...previous, decision }),
                })
              }
            />
          ) : null}
        </TabsContent>
        <TabsContent value="database">
          {tabs.value === "database" && <DbMetrics />}
        </TabsContent>
        <TabsContent value="usage">
          {tabs.value === "usage" ? <AiUsagePage /> : null}
        </TabsContent>
      </Tabs>
    </Page>
  );
}
