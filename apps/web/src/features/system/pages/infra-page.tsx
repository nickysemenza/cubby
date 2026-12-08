import { getRouteApi } from "@tanstack/react-router";

import { Page } from "~/entity/page/page";
import { AiFundingSettings } from "~/features/account/ai-funding";
import { AiUsagePage } from "~/features/ai/ai-usage-page";
import { DbMetrics } from "~/features/ai/db-metrics";
import { DecisionsCatalog } from "~/features/ai/decisions-catalog";
import { DeveloperDiagnostics } from "~/features/system/developer-diagnostics";
import { ExecutionMetricsSection } from "~/features/system/execution-metrics";
import { infraViewSchema } from "~/features/system/infra-search";
import { useTabParam } from "~/lib/hooks/use-tab-param";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

const route = getRouteApi("/_authenticated/system/infra");

export function InfraPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const tabs = useTabParam(search.view, "execution", infraViewSchema, (next) =>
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
