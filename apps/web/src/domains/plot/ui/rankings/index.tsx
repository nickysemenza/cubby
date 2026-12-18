import type { PlotRankingsOutput } from "@cubby/schemas/plot";

import { formatHumanDateRange } from "~/domains/plot/ui/plot-format";
import { Picker } from "~/ui/forms/picker";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { RankingEvolutionView } from "./evolution-view";
import { FoodFavoritesView } from "./food-favorites-view";
import { ForgottenFavoritesView } from "./forgotten-favorites-view";
import { MethodComparisonView } from "./method-comparison-view";

export interface RankingReportDescriptor {
  id: string;
  title: string;
  subtitle: string;
}

export const RANKING_REPORTS: readonly RankingReportDescriptor[] = [
  {
    id: "ranking-evolution",
    title: "Ranking evolution",
    subtitle:
      "Retrospective rank movement by comparison session, pool changes, and head-to-head evidence",
  },
  {
    id: "food-favorites",
    title: "Food favorites",
    subtitle:
      "Recipe preference versus actual eater-scoped meal frequency, cost per serving, and recency",
  },
  {
    id: "forgotten-favorites",
    title: "Forgotten favorites",
    subtitle:
      "Highly ranked recipes sorted by days since last eaten with editable rank and recency thresholds",
  },
  {
    id: "method-comparison",
    title: "Fitted vs direct & consensus",
    subtitle:
      "Direct ratings, personal pairwise preference, and equal-weight household consensus side by side",
  },
] as const;

export type RankingReportId = (typeof RANKING_REPORTS)[number]["id"];

export interface RankingReportProps {
  data: PlotRankingsOutput;
  report: string;
  onChangeReport: (id: string) => void;
}

/**
 * Curated ranking and food preference reports for Plot:
 * - Ranking evolution (Report 7)
 * - Food favorites (Report 8)
 * - Forgotten favorites (Cross-domain)
 * - Fitted vs direct & household consensus comparison
 */
export function RankingReport({
  data,
  report,
  onChangeReport,
}: RankingReportProps) {
  const activeReport =
    RANKING_REPORTS.find((entry) => entry.id === report) ?? RANKING_REPORTS[0]!;

  return (
    <Stack gap="md">
      <Row justify="between" align="center" className="flex-wrap gap-2">
        <div>
          <h2 className="text-base font-semibold text-foreground">
            {activeReport.title}
          </h2>
          <p className="text-xs text-muted-foreground">
            {activeReport.subtitle} · {data.member.name} ·{" "}
            {formatHumanDateRange(data.dateFrom, data.dateTo)}
          </p>
        </div>
        <Picker
          mode="segmented"
          compact
          label="Ranking report"
          value={activeReport.id}
          onValueChange={(value) => {
            if (value) onChangeReport(value);
          }}
          options={RANKING_REPORTS.map((entry) => ({
            value: entry.id,
            label: entry.title,
          }))}
        />
      </Row>

      {data.warnings.length > 0 ? (
        <div
          role="note"
          className="rounded-well border border-border bg-well/50 px-3 py-2 text-xs text-muted-foreground"
        >
          {data.warnings.join(" ")}
        </div>
      ) : null}

      {activeReport.id === "ranking-evolution" ? (
        <RankingEvolutionView data={data} />
      ) : activeReport.id === "food-favorites" ? (
        <FoodFavoritesView data={data} />
      ) : activeReport.id === "forgotten-favorites" ? (
        <ForgottenFavoritesView data={data} />
      ) : (
        <MethodComparisonView data={data} />
      )}
    </Stack>
  );
}
