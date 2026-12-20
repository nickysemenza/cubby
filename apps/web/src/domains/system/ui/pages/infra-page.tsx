import { getRouteApi } from "@tanstack/react-router";

import { AiFundingSettings } from "~/domains/account/ui/ai-funding";
import { AiModelsPage } from "~/domains/ai/ui/ai-models-page";
import { AiUsagePage } from "~/domains/ai/ui/ai-usage-page";
import { DbMetrics } from "~/domains/ai/ui/db-metrics";
import { DecisionsCatalog } from "~/domains/ai/ui/decisions-catalog";
import { ExecutionMetricsSection } from "~/domains/system/ui/execution-metrics";
import {
  infraViewSchema,
  type InfraView,
} from "~/domains/system/ui/infra-search";
import { FetchesContent } from "~/domains/system/ui/pages/fetches-page";
import { Page } from "~/entity/page/page";
import { useTabParam } from "~/lib/hooks/use-tab-param";
import { Picker } from "~/ui/forms/picker";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

const route = getRouteApi("/_authenticated/system/infra");

const INFRA_VIEWS = [
  { value: "execution", label: "Execution" },
  { value: "database", label: "Database" },
  { value: "decisions", label: "AI decisions" },
  { value: "models", label: "Models" },
  { value: "usage", label: "AI usage" },
  { value: "fetches", label: "Fetches" },
] as const satisfies readonly { value: InfraView; label: string }[];

export function InfraPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const viewTab = useTabParam(
    search.view,
    "execution",
    infraViewSchema,
    (next) =>
      void navigate({
        search: (previous) => ({ ...previous, view: next }),
      }),
  );
  const activeView = viewTab.value;

  return (
    <Page
      variant="list"
      deferredBody
      title="Infra"
      layout="full"
      bodyGutter="standard"
    >
      <Stack gap="lg">
        <div className="flex max-w-full min-w-0 items-center gap-2 overflow-x-auto">
          <Picker
            mode="segmented"
            label="Infra view"
            compact
            options={INFRA_VIEWS}
            value={viewTab.value}
            onValueChange={viewTab.onValueChange}
          />
        </div>
        {activeView === "execution" ? <ExecutionMetricsSection /> : null}
        {activeView === "database" ? (
          <DbMetrics
            selectedOp={search.op}
            onSelectOp={(op) =>
              void navigate({
                replace: true,
                search: (previous) => ({
                  ...previous,
                  view: "database",
                  op: op ?? undefined,
                }),
              })
            }
          />
        ) : null}
        {activeView === "decisions" ? (
          <DecisionsCatalog
            selected={search.decision}
            onSelect={(decision) =>
              void navigate({
                search: (previous) => ({ ...previous, decision }),
              })
            }
          />
        ) : null}
        {activeView === "models" ? <AiModelsPage /> : null}
        {activeView === "usage" ? (
          <Stack gap="lg">
            <Section id="ai-funding" headingAs="h2" title="AI funding">
              <AiFundingSettings />
            </Section>
            <AiUsagePage />
          </Stack>
        ) : null}
        {activeView === "fetches" ? <FetchesContent /> : null}
      </Stack>
    </Page>
  );
}
