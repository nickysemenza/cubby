import type {
  CollectionOverlapReport,
  CollectionOverlapStatus,
  EntertainmentSpendingReport,
  TasteOverTimeReport,
} from "@cubby/schemas/plot";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo, useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import {
  formatCount,
  formatCurrency,
  formatDecimal,
  formatPercent,
} from "~/lib/number-format";
import {
  ChartCard,
  ChartInlineLegend,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { EChart } from "~/ui/data-ink/echarts";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Panel } from "~/ui/surfaces/panel";

import {
  HowCalculatedDisclosure,
  OutingStatStrip,
} from "./how-calculated-disclosure";

// ─── 7. Taste over time ─────────────────────────────────────────────────────

export function TasteOverTimeView({ report }: { report: TasteOverTimeReport }) {
  const tokens = useChartTokens();

  const boxplotOption = useMemo<EChartsCoreOption>(() => {
    const years = report.byAttendanceYear.map((b) => b.label);
    const boxData = report.byAttendanceYear.map((b) =>
      b.min !== null &&
      b.p25 !== null &&
      b.median !== null &&
      b.p75 !== null &&
      b.max !== null
        ? [b.min, b.p25, b.median, b.p75, b.max]
        : null,
    );
    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 28, left: 42 },
      tooltip: {
        trigger: "item",
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
      },
      xAxis: {
        type: "category",
        data: years,
        axisLine: { lineStyle: { color: tokens.border } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "value",
        min: 1,
        max: 10,
        interval: 3,
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      series: [
        {
          name: "Retrospective rating distribution",
          type: "boxplot",
          data: boxData,
          itemStyle: {
            color: tokens.card,
            borderColor: tokens.palette[0],
            borderWidth: 2,
          },
        },
      ],
    };
  }, [report.byAttendanceYear, tokens]);

  const votingOption = useMemo<EChartsCoreOption>(() => {
    const periods = report.votingActivity.map((v) => v.period);
    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 28, left: 42 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
      },
      xAxis: {
        type: "category",
        data: periods,
        axisLine: { lineStyle: { color: tokens.border } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
          formatter: (value: string) =>
            /^\d{4}-\d{2}$/.test(value)
              ? formatCalendarDay(`${value}-01`, "monthYearCompact")
              : value,
        },
      },
      yAxis: {
        type: "value",
        minInterval: 1,
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      series: [
        {
          name: "Decisive",
          type: "bar",
          stack: "votes",
          data: report.votingActivity.map((v) => v.decisiveCount),
          itemStyle: { color: tokens.palette[0] },
        },
        {
          name: "Draws",
          type: "bar",
          stack: "votes",
          data: report.votingActivity.map((v) => v.drawCount),
          itemStyle: { color: tokens.palette[1] },
        },
        {
          name: "Skips",
          type: "bar",
          stack: "votes",
          data: report.votingActivity.map((v) => v.skipCount),
          itemStyle: { color: tokens.neutral },
        },
      ],
    };
  }, [report.votingActivity, tokens]);

  const yearRows: ChartRowsDatum[] = useMemo(
    () =>
      report.byAttendanceYear.map((b) => ({
        key: b.key,
        label: b.label,
        value: b.median,
        formatValue: (v) =>
          v !== null ? `Median ${formatDecimal(v, 1)}/10` : "No ratings",
        detail: `n=${formatCount(b.count)} · IQR ${b.p25 !== null ? formatDecimal(b.p25, 1) : "—"}–${b.p75 !== null ? formatDecimal(b.p75, 1) : "—"} · Retrospective`,
        color: tokens.palette[0],
      })),
    [report.byAttendanceYear, tokens.palette],
  );

  const voteRows: ChartRowsDatum[] = useMemo(
    () =>
      report.votingActivity.map((v) => ({
        key: v.period,
        label: v.period,
        value: v.comparisonsCount,
        detail: `${formatCount(v.decisiveCount)} decisive · ${formatCount(v.drawCount)} draws · ${formatCount(v.skipCount)} skips`,
        color: tokens.palette[0],
      })),
    [report.votingActivity, tokens.palette],
  );

  return (
    <div className="space-y-4">
      <Panel tone="muted" flush className="p-3 text-xs text-muted-foreground">
        <Badge variant="warning" size="xs" className="mr-2">
          Retrospective
        </Badge>
        {report.retrospectiveNotice}
      </Panel>

      <div className="grid gap-4 lg:grid-cols-2">
        <ChartCard
          title="Ratings by attendance year (retrospective)"
          meta="Min, quartiles (p25/median/p75), and max of 1–10 set ratings by the year the show occurred."
          rows={yearRows}
          rowsLabel="Rating distribution by attendance year"
          total={null}
          legend={
            <ChartInlineLegend
              items={[
                {
                  key: "iqr",
                  label: "IQR (p25–p75) & median",
                  color: tokens.palette[0] ?? "var(--chart-1)",
                },
                {
                  key: "whisker",
                  label: "Whiskers (min–max)",
                  color: "var(--muted-foreground)",
                },
              ]}
            />
          }
          footer={<HowCalculatedDisclosure info={report.howCalculated} />}
        >
          {report.byAttendanceYear.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              No rated sets recorded in this window.
            </p>
          ) : (
            <div className="h-[240px] w-full">
              <EChart
                option={boxplotOption}
                ariaLabel="Boxplot of set ratings grouped by attendance year"
              />
            </div>
          )}
        </ChartCard>

        <ChartCard
          title="Pairwise voting activity over time"
          meta="When ranking comparisons were actually recorded (separate from show attendance dates)."
          rows={voteRows}
          rowsLabel="Pairwise comparisons by month recorded"
          formatValue={(v) => `${formatCount(v)} votes`}
          legend={
            <ChartInlineLegend
              items={[
                {
                  key: "decisive",
                  label: "Decisive",
                  color: tokens.palette[0] ?? "var(--chart-1)",
                },
                {
                  key: "draws",
                  label: "Draws",
                  color: tokens.palette[1] ?? "var(--chart-2)",
                },
                {
                  key: "skips",
                  label: "Skips",
                  color: tokens.neutral,
                },
              ]}
            />
          }
        >
          {report.votingActivity.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              No active pairwise comparisons recorded in this window.
            </p>
          ) : (
            <div className="h-[240px] w-full">
              <EChart
                option={votingOption}
                ariaLabel="Monthly pairwise comparison voting activity"
              />
            </div>
          )}
        </ChartCard>
      </div>

      <Panel tone="default" flush className="p-3.5">
        <h3 className="text-sm font-semibold text-foreground-strong">
          Distribution by set type (retrospective)
        </h3>
        {report.bySetType.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            No rated sets in this period.
          </p>
        ) : (
          <ul className="mt-2.5 divide-y divide-border">
            {report.bySetType.map((bucket) => (
              <li
                key={bucket.key}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs"
              >
                <span className="font-medium text-foreground-strong">
                  {bucket.label}
                </span>
                <span className="font-mono text-muted-foreground tabular-nums">
                  n={formatCount(bucket.count)} · median{" "}
                  {bucket.median !== null
                    ? formatDecimal(bucket.median, 1)
                    : "—"}{" "}
                  · mean{" "}
                  {bucket.mean !== null ? formatDecimal(bucket.mean, 1) : "—"} ·
                  range{" "}
                  {bucket.min !== null ? formatDecimal(bucket.min, 1) : "—"}–
                  {bucket.max !== null ? formatDecimal(bucket.max, 1) : "—"}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

// ─── 8. Entertainment spending ──────────────────────────────────────────────

const BUCKET_LABELS = {
  tickets: "Tickets",
  travel: "Travel",
  lodging: "Lodging",
  other_trip: "Other trip",
} as const;

export function EntertainmentSpendingView({
  report,
  highlightedRowKeys,
}: {
  report: EntertainmentSpendingReport;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const tokens = useChartTokens();
  const { summary, monthly, rows } = report;

  const option = useMemo<EChartsCoreOption>(() => {
    const months = monthly.map((m) => m.month);
    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 28, left: 56 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
      },
      xAxis: {
        type: "category",
        data: months,
        axisLine: { lineStyle: { color: tokens.border } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "value",
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
          formatter: (val: number) => formatCurrency(val),
        },
      },
      series: [
        {
          name: "Tickets",
          type: "bar",
          stack: "spend",
          data: monthly.map((m) => m.ticketsCents / 100),
          itemStyle: { color: tokens.palette[0] },
        },
        {
          name: "Travel",
          type: "bar",
          stack: "spend",
          data: monthly.map((m) => m.travelCents / 100),
          itemStyle: { color: tokens.palette[1] },
        },
        {
          name: "Lodging",
          type: "bar",
          stack: "spend",
          data: monthly.map((m) => m.lodgingCents / 100),
          itemStyle: { color: tokens.palette[2] },
        },
        {
          name: "Other trip",
          type: "bar",
          stack: "spend",
          data: monthly.map((m) => m.otherTripCents / 100),
          itemStyle: { color: tokens.palette[3] },
        },
      ],
    };
  }, [monthly, tokens]);

  const chartRows: ChartRowsDatum[] = useMemo(
    () =>
      monthly.map((m) => ({
        key: m.month,
        label: m.month,
        value: m.totalCents / 100,
        detail: `Tickets ${formatCurrency(m.ticketsCents / 100)} · Travel ${formatCurrency(m.travelCents / 100)} · Lodging ${formatCurrency(m.lodgingCents / 100)}`,
        color: tokens.palette[0],
      })),
    [monthly, tokens.palette],
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant="info" size="xs">
          {report.dateBasis === "outing"
            ? "Outing-date view"
            : "Purchase-date view"}
        </Badge>
        <span>{report.dateBasisLabel}</span>
        {summary.deduplicatedOverlapCount > 0 ? (
          <Badge variant="positive" size="xs">
            {formatCount(summary.deduplicatedOverlapCount)} dual-linked expenses
            deduplicated
          </Badge>
        ) : null}
        {summary.undatedExcludedCount > 0 ? (
          <Badge variant="warning" size="xs">
            {formatCount(summary.undatedExcludedCount)} undated excluded
          </Badge>
        ) : null}
      </div>

      <OutingStatStrip
        items={[
          { label: "Total", value: formatCurrency(summary.totalCents / 100) },
          {
            label: "Tickets",
            value: formatCurrency(summary.ticketsCents / 100),
          },
          {
            label: "Travel",
            value: formatCurrency(summary.travelCents / 100),
          },
          {
            label: "Lodging",
            value: formatCurrency(summary.lodgingCents / 100),
          },
          {
            label: "Other trip",
            value: formatCurrency(summary.otherTripCents / 100),
          },
          { label: "Expenses", value: formatCount(summary.expenseCount) },
        ]}
      />

      <ChartCard
        title="Monthly entertainment & trip spending"
        meta="Expenses linked to both an outing and its trip project are counted once."
        rows={chartRows}
        rowsLabel="Monthly entertainment spending"
        legend={
          <ChartInlineLegend
            items={[
              {
                key: "tickets",
                label: "Tickets",
                value: formatCurrency(summary.ticketsCents / 100),
                color: tokens.palette[0] ?? "var(--chart-1)",
              },
              {
                key: "travel",
                label: "Travel",
                value: formatCurrency(summary.travelCents / 100),
                color: tokens.palette[1] ?? "var(--chart-2)",
              },
              {
                key: "lodging",
                label: "Lodging",
                value: formatCurrency(summary.lodgingCents / 100),
                color: tokens.palette[2] ?? "var(--chart-3)",
              },
              {
                key: "other",
                label: "Other trip",
                value: formatCurrency(summary.otherTripCents / 100),
                color: tokens.palette[3] ?? "var(--chart-4)",
              },
            ]}
          />
        }
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      >
        {monthly.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            No entertainment or outing-project expenses in this period.
          </p>
        ) : (
          <div className="h-[260px] w-full">
            <EChart
              option={option}
              ariaLabel="Stacked bar chart of monthly tickets, travel, lodging, and other trip spending"
            />
          </div>
        )}
      </ChartCard>

      <Panel tone="default" flush className="p-3.5">
        <h3 className="text-sm font-semibold text-foreground-strong">
          Deduplicated expenses ({formatCount(rows.length)})
        </h3>
        {rows.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            No matching expenses in this date range.
          </p>
        ) : (
          <ul className="mt-2.5 divide-y divide-border">
            {rows.map((row) => {
              const highlighted =
                highlightedRowKeys?.has(row.expenseId) ?? false;
              return (
                <li
                  key={row.expenseId}
                  data-highlighted={highlighted ? "true" : undefined}
                  className={`flex flex-wrap items-center justify-between gap-2 py-2 text-xs ${
                    highlighted
                      ? "-mx-2 rounded-md bg-accent/40 px-2 ring-1 ring-accent ring-inset"
                      : ""
                  }`}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <EntityRefLink
                      entity="expense"
                      id={row.expenseId}
                      name={row.name}
                    />
                    {highlighted ? (
                      <Badge variant="info" size="xs">
                        Highlighted
                      </Badge>
                    ) : null}
                    <Badge variant="secondary" size="xs">
                      {BUCKET_LABELS[row.bucket]}
                    </Badge>
                    {row.linkSource === "both_outing_and_project" ? (
                      <Badge variant="outline" size="xs">
                        Outing + Project (deduped)
                      </Badge>
                    ) : null}
                    {row.outing ? (
                      <EntityRefLink
                        entity="outing"
                        id={row.outing.id}
                        name={row.outing.name}
                      />
                    ) : null}
                    {row.project ? (
                      <EntityRefLink
                        entity="project"
                        id={row.project.id}
                        name={row.project.name}
                      />
                    ) : null}
                    {row.spendingCategory ? (
                      <EntityRefLink
                        entity="spendingCategory"
                        id={row.spendingCategory.id}
                        name={row.spendingCategory.name}
                      />
                    ) : null}
                  </div>
                  <div className="flex items-center gap-3 font-mono tabular-nums">
                    <span className="text-2xs text-muted-foreground">
                      {row.effectiveDate
                        ? formatCalendarDay(row.effectiveDate, "dateShort")
                        : "Undated"}
                    </span>
                    <CurrencyValue value={row.costCents / 100} />
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </div>
  );
}

// ─── 9. Collection overlap ──────────────────────────────────────────────────

export function CollectionOverlapView({
  report,
  statusFilter,
  onChangeStatusFilter,
  highlightedRowKeys,
}: {
  report: CollectionOverlapReport;
  statusFilter?: "all" | CollectionOverlapStatus;
  onChangeStatusFilter?: (next: "all" | CollectionOverlapStatus) => void;
  highlightedRowKeys?: ReadonlySet<string>;
}) {
  const tokens = useChartTokens();
  const [localBucketFilter, setLocalBucketFilter] = useState<
    "all" | CollectionOverlapStatus
  >("all");
  const bucketFilter = statusFilter ?? localBucketFilter;
  const setBucketFilter = useCallback(
    (next: "all" | CollectionOverlapStatus) => {
      if (onChangeStatusFilter) {
        onChangeStatusFilter(next);
      } else {
        setLocalBucketFilter(next);
      }
    },
    [onChangeStatusFilter],
  );

  const filteredRows = useMemo(
    () =>
      bucketFilter === "all"
        ? report.rows
        : report.rows.filter((r) => r.status === bucketFilter),
    [report.rows, bucketFilter],
  );

  const chartRows: ChartRowsDatum[] = useMemo(
    () => [
      {
        key: "both",
        label: "Seen live & owned media",
        value: report.summary.bothCount,
        color: tokens.palette[0],
        onSelect: () => setBucketFilter("both"),
      },
      {
        key: "seen_only",
        label: "Seen live only",
        value: report.summary.seenOnlyCount,
        color: tokens.palette[1],
        onSelect: () => setBucketFilter("seen_only"),
      },
      {
        key: "owned_only",
        label: "Owned media only",
        value: report.summary.ownedOnlyCount,
        color: tokens.palette[2],
        onSelect: () => setBucketFilter("owned_only"),
      },
    ],
    [report.summary, setBucketFilter, tokens.palette],
  );

  const option = useMemo<EChartsCoreOption>(
    () => ({
      animation: false,
      grid: { top: 12, right: 20, bottom: 24, left: 140 },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: tokens.card,
        borderColor: tokens.border,
        textStyle: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
      },
      xAxis: {
        type: "value",
        minInterval: 1,
        splitLine: { lineStyle: { color: tokens.border, type: "dashed" } },
        axisLabel: {
          color: tokens.mutedForeground,
          fontFamily: tokens.fontMono,
          fontSize: 11,
        },
      },
      yAxis: {
        type: "category",
        data: ["Owned only", "Seen only", "Both"],
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: tokens.foreground,
          fontFamily: tokens.fontSans,
          fontSize: 12,
        },
      },
      series: [
        {
          name: "Artists",
          type: "bar",
          data: [
            {
              value: report.summary.ownedOnlyCount,
              itemStyle: { color: tokens.palette[2] },
            },
            {
              value: report.summary.seenOnlyCount,
              itemStyle: { color: tokens.palette[1] },
            },
            {
              value: report.summary.bothCount,
              itemStyle: { color: tokens.palette[0] },
            },
          ],
          barMaxWidth: 28,
        },
      ],
    }),
    [report.summary, tokens],
  );

  return (
    <div className="space-y-4">
      <OutingStatStrip
        items={[
          {
            label: "Seen & owned",
            value: formatCount(report.summary.bothCount),
          },
          {
            label: "Seen only",
            value: formatCount(report.summary.seenOnlyCount),
          },
          {
            label: "Owned only",
            value: formatCount(report.summary.ownedOnlyCount),
          },
          {
            label: "Overlap rate",
            value:
              report.summary.overlapRate !== null
                ? formatPercent(report.summary.overlapRate)
                : "—",
          },
          {
            label: "Owned media items",
            value: formatCount(report.summary.totalOwnedMediaProducts),
            detail: `${formatCount(report.summary.compilationProductCount)} compilations deduped`,
          },
        ]}
      />

      <ChartCard
        title="Live attendance vs owned physical media"
        meta={
          report.creditConvention === "include_group_members"
            ? "Includes group-member live credits (deduplicated per set)."
            : "Billed acts only; compilations are deduplicated in owned product totals."
        }
        rows={chartRows}
        rowsLabel="Artists by live vs owned overlap"
        formatValue={(v) => `${formatCount(v)} artists`}
        footer={<HowCalculatedDisclosure info={report.howCalculated} />}
      >
        <div className="h-[180px] w-full">
          <EChart
            option={option}
            ariaLabel="Horizontal bar chart of artists seen live, owned on physical media, or both"
            interactive
            onClick={(event) => {
              const map: Record<number, CollectionOverlapStatus> = {
                0: "owned_only",
                1: "seen_only",
                2: "both",
              };
              const picked =
                typeof event.dataIndex === "number"
                  ? map[event.dataIndex]
                  : undefined;
              if (picked) {
                setBucketFilter(bucketFilter === picked ? "all" : picked);
              }
            }}
          />
        </div>
      </ChartCard>

      <Panel tone="default" flush className="p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground-strong">
            Artist collection drill ({formatCount(filteredRows.length)})
          </h3>
          <Picker
            mode="segmented"
            compact
            label="Filter collection overlap"
            value={bucketFilter}
            onValueChange={(v) => {
              if (
                v === "all" ||
                v === "both" ||
                v === "seen_only" ||
                v === "owned_only"
              ) {
                setBucketFilter(v);
              }
            }}
            options={[
              { value: "all", label: "All" },
              { value: "both", label: "Both" },
              { value: "seen_only", label: "Seen only" },
              { value: "owned_only", label: "Owned only" },
            ]}
          />
        </div>
        {filteredRows.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">
            No artists in this overlap bucket.
          </p>
        ) : (
          <ul className="mt-2.5 divide-y divide-border">
            {filteredRows.map((row) => {
              const highlighted =
                highlightedRowKeys?.has(row.artist.id) ?? false;
              return (
                <li
                  key={row.artist.id}
                  data-highlighted={highlighted ? "true" : undefined}
                  className={`space-y-1.5 py-2 text-xs ${
                    highlighted
                      ? "-mx-2 rounded-md bg-accent/40 px-2 ring-1 ring-accent ring-inset"
                      : ""
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <EntityRefLink
                        entity="artist"
                        id={row.artist.id}
                        name={row.artist.name}
                      />
                      {highlighted ? (
                        <Badge variant="info" size="xs">
                          Highlighted
                        </Badge>
                      ) : null}
                      <Badge
                        variant={
                          row.status === "both"
                            ? "positive"
                            : row.status === "seen_only"
                              ? "info"
                              : "secondary"
                        }
                        size="xs"
                      >
                        {row.status === "both"
                          ? "Both"
                          : row.status === "seen_only"
                            ? "Seen only"
                            : "Owned only"}
                      </Badge>
                      {row.groupCreditSeenSetCount > 0 ? (
                        <Badge variant="outline" size="xs">
                          +{formatCount(row.groupCreditSeenSetCount)} group
                          credit
                        </Badge>
                      ) : null}
                    </div>
                    <span className="font-mono text-muted-foreground tabular-nums">
                      {formatCount(row.seenSetCount)} sets ·{" "}
                      {formatCount(row.ownedProductCount)} owned items
                    </span>
                  </div>
                  {row.products.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 pl-2">
                      {row.products.map((prod) => (
                        <span
                          key={prod.id}
                          className="inline-flex items-center gap-1"
                        >
                          <EntityRefLink
                            entity="product"
                            id={prod.id}
                            name={prod.name}
                          />
                          {prod.isCompilation ? (
                            <Badge variant="plum" size="xs">
                              Compilation ({formatCount(prod.linkedArtistCount)}
                              )
                            </Badge>
                          ) : null}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </Panel>
    </div>
  );
}
