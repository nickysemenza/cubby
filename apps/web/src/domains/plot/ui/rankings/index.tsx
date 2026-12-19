import type {
  PlotRankingMember,
  PlotRankingRecipePool,
  PlotRankingsOutput,
} from "@cubby/schemas/plot";
import {
  RANKING_SCOPE_LABELS,
  rankingScopeValues,
  type RankingScope,
} from "@cubby/schemas/ranking";

import { formatHumanDateRange } from "~/domains/plot/ui/plot-format";
import { formatCalendarDay } from "~/lib/date-format";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { RankingEvolutionView } from "./evolution-view";
import { FoodFavoritesView } from "./food-favorites-view";
import {
  ForgottenFavoritesView,
  type CriteriaControls,
} from "./forgotten-favorites-view";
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

type RankingReportId = (typeof RANKING_REPORTS)[number]["id"];

export interface RankingReportProps extends CriteriaControls {
  data: PlotRankingsOutput;
  highlightedRowKeys?: ReadonlySet<string>;
  report: string;
  onChangeReport: (id: string) => void;
  /** Optional scope switcher wired by parent hosts (Live shows vs Recipes). */
  onChangeScope?: (scope: RankingScope) => void;
  /** Optional member switcher wired by parent hosts. */
  onChangeMember?: (memberId: PlotRankingMember["id"]) => void;
  /** Optional recipe pool switcher for Food & Forgotten favorites (`tried` vs `all`). */
  onChangeRecipePool?: (pool: PlotRankingRecipePool) => void;
}

const RECIPE_ONLY_REPORTS = new Set<RankingReportId>([
  "food-favorites",
  "forgotten-favorites",
]);

const NO_RECIPE_COMPARISONS_WARNING =
  "No active recipe comparisons recorded yet; food favorites are ordered by recipe shortcode until compared.";

function selectVisibleWarnings(
  data: PlotRankingsOutput,
  isRecipeOnlyReport: boolean,
): string[] {
  if (isRecipeOnlyReport) {
    if (data.foodFavorites.coverage.rankedRecipes === 0) {
      return [NO_RECIPE_COMPARISONS_WARNING];
    }
    return data.warnings.filter(
      (warning) =>
        data.scope === "recipes" && warning !== NO_RECIPE_COMPARISONS_WARNING,
    );
  }
  return data.scope === "recipes"
    ? [...data.warnings]
    : data.warnings.filter(
        (warning) => warning !== NO_RECIPE_COMPARISONS_WARNING,
      );
}

/**
 * Curated ranking and food preference reports for Plot:
 * - Ranking evolution (Report 7)
 * - Food favorites (Report 8)
 * - Forgotten favorites (Cross-domain)
 * - Fitted vs direct & household consensus comparison
 */
export function RankingReport({
  highlightedRowKeys,
  data,
  report,
  onChangeReport,
  onChangeScope,
  onChangeMember,
  onChangeRecipePool,
  criteria,
  onChangeCriteria,
}: RankingReportProps) {
  const activeReport =
    RANKING_REPORTS.find((entry) => entry.id === report) ?? RANKING_REPORTS[0]!;
  const isRecipeOnlyReport = RECIPE_ONLY_REPORTS.has(activeReport.id);
  const visibleWarnings = selectVisibleWarnings(data, isRecipeOnlyReport);

  return (
    <Stack gap="md">
      <Stack gap="xs">
        <Row justify="between" align="center" className="flex-wrap gap-2">
          <div>
            <h2 className="text-base font-semibold text-foreground">
              {activeReport.title}
            </h2>
            <p className="text-xs text-muted-foreground">
              {activeReport.subtitle} · {data.member.name} ·{" "}
              {formatHumanDateRange(data.dateFrom, data.dateTo)} · as of{" "}
              {formatCalendarDay(data.asOf, "dateShort")}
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

        <Row
          justify="between"
          align="center"
          className="flex-wrap gap-2 border-b border-hairline-soft pb-2"
        >
          <Row align="center" gap="xs" className="flex-wrap">
            {isRecipeOnlyReport ? (
              onChangeRecipePool ? (
                <Picker
                  mode="segmented"
                  compact
                  label="Recipe pool"
                  value={data.foodFavorites.recipePool}
                  onValueChange={(value) => {
                    if (value === "tried" || value === "all") {
                      onChangeRecipePool(value);
                    }
                  }}
                  options={[
                    { value: "tried", label: "Tried recipes" },
                    { value: "all", label: "All recipes" },
                  ]}
                />
              ) : (
                <Badge variant="outline" size="sm">
                  Recipes ·{" "}
                  {data.foodFavorites.recipePool === "tried"
                    ? "Tried pool"
                    : "All recipes"}
                </Badge>
              )
            ) : onChangeScope ? (
              <Picker
                mode="segmented"
                compact
                label="Ranking scope"
                value={data.scope}
                onValueChange={(value) => {
                  if (value === "outing_sets:shows" || value === "recipes") {
                    onChangeScope(value);
                  }
                }}
                options={rankingScopeValues.map((scope) => ({
                  value: scope,
                  label: RANKING_SCOPE_LABELS[scope],
                }))}
              />
            ) : (
              <Badge variant="outline" size="sm">
                Scope: {RANKING_SCOPE_LABELS[data.scope]}
              </Badge>
            )}
          </Row>

          {onChangeMember && data.availableMembers.length > 1 ? (
            <Picker
              mode="segmented"
              compact
              label="Member"
              value={data.member.id}
              onValueChange={(value) => {
                const match = data.availableMembers.find((m) => m.id === value);
                if (match) onChangeMember(match.id);
              }}
              options={data.availableMembers.map((member) => ({
                value: member.id,
                label: member.name,
              }))}
            />
          ) : null}
        </Row>
      </Stack>

      {visibleWarnings.length > 0 ? (
        <Panel tone="warning" role="note" className="text-xs">
          {visibleWarnings.join(" ")}
        </Panel>
      ) : null}

      {activeReport.id === "ranking-evolution" ? (
        <RankingEvolutionView
          highlightedRowKeys={highlightedRowKeys}
          data={data}
        />
      ) : activeReport.id === "food-favorites" ? (
        <FoodFavoritesView
          highlightedRowKeys={highlightedRowKeys}
          data={data}
        />
      ) : activeReport.id === "forgotten-favorites" ? (
        <ForgottenFavoritesView
          highlightedRowKeys={highlightedRowKeys}
          data={data}
          criteria={criteria}
          onChangeCriteria={onChangeCriteria}
        />
      ) : (
        <MethodComparisonView
          highlightedRowKeys={highlightedRowKeys}
          data={data}
        />
      )}
    </Stack>
  );
}
