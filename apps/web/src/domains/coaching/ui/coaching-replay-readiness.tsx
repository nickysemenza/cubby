import type { CoachingOverviewOut } from "@cubby/schemas/coaching";
import { useMemo, useState } from "react";

import { formatCalendarDay } from "~/lib/date-format";
import { formatCount } from "~/lib/number-format";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { RecordDot } from "~/ui/domain/record-list";
import { Badge, type BadgeVariant } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Row } from "~/ui/surfaces/row";
import { Section } from "~/ui/surfaces/section";
import { Stack } from "~/ui/surfaces/stack";

import {
  type ReadinessCheckStatus,
  evaluateSwitchReadiness,
  formatKcal,
  formatSignedWeightDelta,
  formatWeight,
  summarizeReplayComparison,
} from "./coaching-model";

function readinessBadge(
  overall: ReturnType<typeof evaluateSwitchReadiness>["overall"],
): { label: string; variant: BadgeVariant } {
  switch (overall) {
    case "ready":
      return { label: "Core checks met", variant: "secondary" };
    case "in_progress":
      return { label: "Building coverage", variant: "warning" };
    case "setup_needed":
      return { label: "Program setup needed", variant: "outline" };
  }
}

function dotStateForReadiness(status: ReadinessCheckStatus) {
  switch (status) {
    case "ready":
      return "done" as const;
    case "attention":
      return "warning" as const;
    case "optional":
      return "skipped" as const;
  }
}

export function ReplayComparisonSection({
  overview,
}: {
  overview: CoachingOverviewOut;
}) {
  const [showAll, setShowAll] = useState(false);
  const replay = useMemo(
    () => summarizeReplayComparison(overview.series),
    [overview.series],
  );
  const history = overview.historySummary;
  const visibleRows = showAll ? replay.rows : replay.rows.slice(0, 14);

  const hasReplayRows = replay.rows.length > 0;
  const historySpan =
    history.earliestDate && history.latestDate
      ? `${formatCalendarDay(history.earliestDate, "dateShort")} – ${formatCalendarDay(history.latestDate, "dateShort")}`
      : null;

  return (
    <Section
      title="Replay comparison (imported vs computed)"
      headingAs="h3"
      count={replay.rows.length}
      caption="Imported benchmarks stay separate from computed Cubby trends and expenditure—never blended into targets or double-counted."
    >
      {!hasReplayRows ? (
        <Stack gap="sm">
          <EmptyState size="inline">
            No imported trend or expenditure benchmarks in this window.
            {history.hasHistoricalData
              ? ` ${formatCount(history.dailyIntakeCount + history.foodEntryCount)} imported intake records and ${formatCount(history.bodyMeasurementCount)} body measurements exist (${historySpan ?? "dated history"}); widen the date range if benchmarks are older.`
              : " Optional historical records and separate benchmarks can be replayed later via authorized MCP batches."}
          </EmptyState>
        </Stack>
      ) : (
        <Stack gap="md">
          <KeyNumbers
            layout="strip"
            glance
            label="Imported vs computed replay comparison summary"
            items={[
              {
                label: "Trend weight MAE",
                value:
                  replay.trendMaeKg != null
                    ? formatWeight(replay.trendMaeKg, 2)
                    : "—",
                context:
                  replay.trendPairedCount > 0
                    ? `Mean Δ ${formatSignedWeightDelta(replay.trendMeanDeltaKg, 2)} · ${formatCount(replay.trendPairedCount)} paired days`
                    : "No paired trend benchmarks",
              },
              {
                label: "Expenditure MAE",
                value:
                  replay.expenditureMaeKcal != null
                    ? formatKcal(replay.expenditureMaeKcal)
                    : "—",
                context:
                  replay.expenditurePairedCount > 0
                    ? `Mean Δ ${formatKcal(replay.expenditureMeanDeltaKcal, { signed: true })} · ${formatCount(replay.expenditurePairedCount)} paired days`
                    : "No paired expenditure benchmarks",
              },
              {
                label: "Imported targets",
                value: formatCount(replay.targetSnapshotDays),
                context:
                  replay.sources.length > 0
                    ? `Sources: ${replay.sources.join(", ")}`
                    : "Separate target snapshots",
              },
              {
                label: "Historical archive",
                value: formatCount(
                  history.dailyIntakeCount +
                    history.foodEntryCount +
                    history.bodyMeasurementCount,
                ),
                context: historySpan ?? "Imported records",
              },
            ]}
          />

          <StaticTable
            rows={visibleRows}
            rowKey={(row) => row.date}
            columns={
              [
                {
                  id: "date",
                  header: "Date",
                  cellClassName: "font-medium",
                  cell: (row) => formatCalendarDay(row.date, "dateShort"),
                },
                {
                  id: "computedTrend",
                  header: "Computed trend",
                  numeric: true,
                  cell: (row) => formatWeight(row.computedTrendKg, 2),
                },
                {
                  id: "importedTrend",
                  header: "Imported trend",
                  numeric: true,
                  cellClassName: "text-muted-foreground",
                  cell: (row) => formatWeight(row.importedTrendKg, 2),
                },
                {
                  id: "trendDelta",
                  header: "Trend Δ",
                  numeric: true,
                  cell: (row) => formatSignedWeightDelta(row.trendDeltaKg, 2),
                },
                {
                  id: "computedExp",
                  header: "Computed exp.",
                  numeric: true,
                  cell: (row) =>
                    formatKcal(row.computedExpenditureKcal, {
                      withUnit: false,
                    }),
                },
                {
                  id: "importedExp",
                  header: "Imported exp.",
                  numeric: true,
                  cellClassName: "text-muted-foreground",
                  cell: (row) =>
                    formatKcal(row.importedExpenditureKcal, {
                      withUnit: false,
                    }),
                },
                {
                  id: "expDelta",
                  header: "Exp. Δ",
                  numeric: true,
                  cell: (row) =>
                    formatKcal(row.expenditureDeltaKcal, {
                      signed: true,
                      withUnit: false,
                    }),
                },
                {
                  id: "importedTarget",
                  header: "Imported target",
                  numeric: true,
                  cellClassName: "text-muted-foreground",
                  cell: (row) =>
                    formatKcal(row.historicalTargetKcal, {
                      withUnit: false,
                    }),
                },
                {
                  id: "source",
                  header: "Source",
                  cellClassName: "font-mono text-2xs text-muted-foreground",
                  cell: (row) => {
                    const rowSources = [
                      ...new Set(
                        [
                          row.trendSource,
                          row.expenditureSource,
                          row.historicalTargetSource,
                        ].filter((value): value is string => value != null),
                      ),
                    ];
                    return rowSources.length > 0 ? rowSources.join(", ") : "—";
                  },
                },
              ] satisfies StaticTableColumn<(typeof visibleRows)[number]>[]
            }
          />

          {replay.rows.length > 14 && (
            <Row justify="start">
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setShowAll((prev) => !prev)}
              >
                {showAll
                  ? "Show recent 14 paired days"
                  : `Show all ${formatCount(replay.rows.length)} paired days`}
              </Button>
            </Row>
          )}
        </Stack>
      )}
    </Section>
  );
}

export function SwitchReadinessSection({
  overview,
  healthConnected,
  onEditProgram,
}: {
  overview: CoachingOverviewOut;
  healthConnected: boolean | null;
  onEditProgram?: () => void;
}) {
  const assessment = useMemo(
    () =>
      evaluateSwitchReadiness(overview, {
        healthConnected,
      }),
    [healthConnected, overview],
  );
  const badge = readinessBadge(assessment.overall);

  return (
    <Section
      title="Independent switch readiness"
      headingAs="h3"
      count={`${assessment.readyRequiredCount}/${assessment.totalRequiredCount}`}
      caption={`Evaluated independently for ${overview.member.name}. Neither member waits on the other or on full Apple Health archive backfill.`}
      actions={
        <Badge variant={badge.variant} size="sm">
          {badge.label}
        </Badge>
      }
    >
      <Stack gap="sm">
        <ul
          aria-label={`${overview.member.name} independent switch readiness checklist`}
          className="divide-y divide-border border-y border-border"
        >
          {assessment.items.map((item) => (
            <li key={item.key} className="py-2.5">
              <Row align="start" gap="sm">
                <RecordDot
                  state={dotStateForReadiness(item.status)}
                  label={
                    item.status === "ready"
                      ? "Ready"
                      : item.status === "attention"
                        ? "Needs attention"
                        : "Optional"
                  }
                />
                <div className="min-w-0 flex-1">
                  <Row justify="between" align="center" gap="sm" wrap>
                    <span className="text-sm font-medium text-foreground">
                      {item.label}
                    </span>
                    <Badge
                      variant={
                        item.status === "ready"
                          ? "secondary"
                          : item.status === "attention"
                            ? "warning"
                            : "outline"
                      }
                      size="xs"
                    >
                      {item.status === "ready"
                        ? "Ready"
                        : item.status === "attention"
                          ? "Needs attention"
                          : "Optional"}
                    </Badge>
                  </Row>
                  <Description size="xs" className="mt-0.5">
                    {item.detail}
                  </Description>
                </div>
              </Row>
            </li>
          ))}
        </ul>

        <Row justify="between" align="center" gap="sm" wrap>
          <Description size="xs">
            Informational readiness view only — no automatic migration or
            cutover runs from here.
          </Description>
          {overview.member.isOwner && onEditProgram && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onEditProgram}
            >
              {overview.program
                ? "Adjust program or cutover"
                : "Configure program"}
            </Button>
          )}
        </Row>
      </Stack>
    </Section>
  );
}
