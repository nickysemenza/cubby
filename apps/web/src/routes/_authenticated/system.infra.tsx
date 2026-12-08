import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { Page } from "~/entity/page/page";
import { AiFundingSettings } from "~/features/account/ai-funding";
import {
  AI_USAGE_DEFAULT_DAYS,
  AiUsagePage,
} from "~/features/ai/ai-usage-page";
import { DbMetrics } from "~/features/ai/db-metrics";
import { DecisionsCatalog } from "~/features/ai/decisions-catalog";
import { DeveloperDiagnostics } from "~/features/system/developer-diagnostics";
import {
  ExecutionMetricsSection,
  executionMetricsQueryOptions,
} from "~/features/system/execution-metrics";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { aiFunding } from "~/integrations/tanstack-query/generated/domains/aiFunding.gen";
import { useTabParam } from "~/lib/hooks/use-tab-param";
import { pageTitle } from "~/lib/page-title";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

const viewSchema = z.enum([
  "execution",
  "decisions",
  "usage",
  "database",
  "diagnostics",
]);

const searchSchema = z.object({
  view: viewSchema.optional().catch(undefined),
  decision: z.string().max(200).optional().catch(undefined),
});

export const Route = createFileRoute("/_authenticated/system/infra")({
  validateSearch: searchSchema,
  loaderDeps: ({ search }) => ({ view: search.view }),
  // Starts the open view's first read; the Usage view's recent calls stay a
  // browser read because their search and filters keep previous rows.
  loader: ({ context, deps }) => {
    const { queryClient } = context;
    switch (deps.view ?? "execution") {
      case "execution":
        void queryClient.prefetchQuery(executionMetricsQueryOptions());
        void queryClient.prefetchQuery(aiFunding.status.queryOptions({}));
        return;
      case "database":
        void queryClient.prefetchQuery(ai.dbMetrics.queryOptions(undefined));
        return;
      case "usage":
        void queryClient.prefetchQuery(
          ai.usageSummary.queryOptions({ days: AI_USAGE_DEFAULT_DAYS }),
        );
        return;
      case "decisions":
        void queryClient.prefetchQuery(
          ai.decisionCatalog.queryOptions(undefined),
        );
        return;
      case "diagnostics":
        return;
    }
  },
  component: InfraRoute,
  head: () => ({ meta: [{ title: pageTitle("Infra") }] }),
});

function InfraRoute() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const tabs = useTabParam(search.view, "execution", viewSchema, (next) =>
    navigate({
      search: (previous) => ({
        ...previous,
        view: next === "execution" ? undefined : next,
      }),
    }),
  );
  return (
    <Page variant="list" listChrome="workbench" title="Infra">
      <Tabs value={tabs.value} onValueChange={tabs.onValueChange}>
        <TabsList
          variant="line"
          className="h-auto max-w-full flex-wrap justify-start gap-2 [&>[data-slot=tabs-trigger]]:flex-none"
        >
          <TabsTrigger value="execution">Execution &amp; funding</TabsTrigger>
          <TabsTrigger value="decisions">AI decisions</TabsTrigger>
          <TabsTrigger value="usage">AI usage</TabsTrigger>
          <TabsTrigger value="database">Database</TabsTrigger>
          <TabsTrigger value="diagnostics">Diagnostics</TabsTrigger>
        </TabsList>
        <TabsContent value="execution">
          {tabs.value === "execution" ? (
            <Stack gap="lg">
              <ExecutionMetricsSection />
              <Section id="ai-funding" headingAs="h2" title="AI funding">
                <AiFundingSettings />
              </Section>
            </Stack>
          ) : null}
        </TabsContent>
        <TabsContent value="decisions">
          {tabs.value === "decisions" ? (
            <DecisionsCatalog
              selected={search.decision}
              onSelect={(decision) =>
                void navigate({
                  search: (previous) => ({ ...previous, decision }),
                })
              }
            />
          ) : null}
        </TabsContent>
        <TabsContent value="usage">
          {tabs.value === "usage" ? <AiUsagePage /> : null}
        </TabsContent>
        <TabsContent value="database">
          {tabs.value === "database" ? <DbMetrics /> : null}
        </TabsContent>
        <TabsContent value="diagnostics">
          {tabs.value === "diagnostics" ? <DeveloperDiagnostics /> : null}
        </TabsContent>
      </Tabs>
    </Page>
  );
}
