import type {
  CollectionOverlapReport,
  CollectionOverlapStatus,
  EntertainmentSpendingReport,
  TasteOverTimeReport,
} from "@cubby/schemas/plot";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo, useState } from "react";

import { useChartTokens } from "~/lib/chart-theme";
import { formatCalendarDay } from "~/lib/date-format";
import {
  formatCount,
  formatCurrency,
  formatDecimal,
  formatPercent,
} from "~/lib/number-format";
import { CurrencyValue } from "~/ui/data-ink/currency-value";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import { Badge } from "~/ui/primitives/badge";
import { Panel } from "~/ui/surfaces/panel";

import {
  countStat,
  decimalOrDash,
  formatMonth,
  paletteColor,
  RecordRef,
  ReportChart,
  reportChartStyle,
  ReportList,
  stackedBar,
} from "./report-kit";

// ─── 7. Taste over time ─────────────────────────────────────────────────────

export function TasteOverTimeView({ report }: { report: TasteOverTimeReport }) {
  const tokens = useChartTokens();
  const { byAttendanceYear, votingActivity } = report;

  const boxplotOption = useMemo<EChartsCoreOption>(() => {
    const style = reportChartStyle(tokens);
    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 28, left: 42 },
      tooltip: style.tooltip("item"),
      xAxis: style.categoryAxis(byAttendanceYear.map((b) => b.label)),
      yAxis: style.valueAxis({ min: 1, max: 10, interval: 3 }),
      series: [
        {
          name: "Retrospective rating distribution",
          type: "boxplot",
          data: byAttendanceYear.map((b) => {
            const box = [b.min, b.p25, b.median, b.p75, b.max];
            return box.includes(null) ? null : box;
          }),
          itemStyle: {
            color: tokens.card,
            borderColor: tokens.palette[0],
            borderWidth: 2,
          },
        },
      ],
    };
  }, [byAttendanceYear, tokens]);

  const votingOption = useMemo<EChartsCoreOption>(() => {
    const style = reportChartStyle(tokens);
    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 28, left: 42 },
      tooltip: style.tooltip("axis"),
      xAxis: style.categoryAxis(
        votingActivity.map((v) => v.period),
        { label: { formatter: formatMonth } },
      ),
      yAxis: style.valueAxis({ minInterval: 1 }),
      series: [
        stackedBar(
          "votes",
          "Decisive",
          votingActivity.map((v) => v.decisiveCount),
          tokens.palette[0],
        ),
        stackedBar(
          "votes",
          "Draws",
          votingActivity.map((v) => v.drawCount),
          tokens.palette[1],
        ),
        stackedBar(
          "votes",
          "Skips",
          votingActivity.map((v) => v.skipCount),
          tokens.neutral,
        ),
      ],
    };
  }, [votingActivity, tokens]);

  return (
    <div className="space-y-4">
      <Panel tone="muted" flush className="p-3 text-xs text-muted-foreground">
        <Badge size="xs" variant="warning" className="mr-2">
          Retrospective
        </Badge>
        {report.retrospectiveNotice}
      </Panel>

      <div className="grid gap-4 lg:grid-cols-2">
        <ReportChart
          title="Ratings by attendance year (retrospective)"
          meta="Min, quartiles (p25/median/p75), and max of 1–10 set ratings by the year the show occurred."
          rows={byAttendanceYear.map((b) => ({
            key: b.key,
            label: b.label,
            value: b.median,
            formatValue: (v) =>
              v !== null ? `Median ${formatDecimal(v, 1)}/10` : "No ratings",
            detail: `n=${formatCount(b.count)} · IQR ${decimalOrDash(b.p25)}–${decimalOrDash(b.p75)} · Retrospective`,
            color: tokens.palette[0],
          }))}
          rowsLabel="Rating distribution by attendance year"
          total={null}
          legend={[
            {
              key: "iqr",
              label: "IQR (p25–p75) & median",
              color: paletteColor(tokens, 0),
            },
            {
              key: "whisker",
              label: "Whiskers (min–max)",
              color: "var(--muted-foreground)",
            },
          ]}
          howCalculated={report.howCalculated}
          empty={
            byAttendanceYear.length === 0 &&
            "No rated sets recorded in this window."
          }
          height="h-[240px]"
          option={boxplotOption}
          ariaLabel="Boxplot of set ratings grouped by attendance year"
        />

        <ReportChart
          title="Pairwise voting activity over time"
          meta="When ranking comparisons were actually recorded (separate from show attendance dates)."
          rows={votingActivity.map((v) => ({
            key: v.period,
            label: v.period,
            value: v.comparisonsCount,
            detail: `${formatCount(v.decisiveCount)} decisive · ${formatCount(v.drawCount)} draws · ${formatCount(v.skipCount)} skips`,
            color: tokens.palette[0],
          }))}
          rowsLabel="Pairwise comparisons by month recorded"
          formatValue={(v) => `${formatCount(v)} votes`}
          legend={[
            {
              key: "decisive",
              label: "Decisive",
              color: paletteColor(tokens, 0),
            },
            { key: "draws", label: "Draws", color: paletteColor(tokens, 1) },
            { key: "skips", label: "Skips", color: tokens.neutral },
          ]}
          empty={
            votingActivity.length === 0 &&
            "No active pairwise comparisons recorded in this window."
          }
          height="h-[240px]"
          option={votingOption}
          ariaLabel="Monthly pairwise comparison voting activity"
        />
      </div>

      <ReportList
        title="Distribution by set type (retrospective)"
        empty="No rated sets in this period."
        rows={report.bySetType}
        rowKey={(bucket) => bucket.key}
      >
        {(bucket) => (
          <>
            <span className="font-medium text-foreground-strong">
              {bucket.label}
            </span>
            <span className="font-mono text-muted-foreground tabular-nums">
              n={formatCount(bucket.count)} · median{" "}
              {decimalOrDash(bucket.median)} · mean {decimalOrDash(bucket.mean)}{" "}
              · range {decimalOrDash(bucket.min)}–{decimalOrDash(bucket.max)}
            </span>
          </>
        )}
      </ReportList>
    </div>
  );
}

// ─── 8. Entertainment spending ──────────────────────────────────────────────

/** Spend buckets in palette order. */
const BUCKETS = [
  { key: "tickets", label: "Tickets", field: "ticketsCents" },
  { key: "travel", label: "Travel", field: "travelCents" },
  { key: "lodging", label: "Lodging", field: "lodgingCents" },
  { key: "other_trip", label: "Other trip", field: "otherTripCents" },
] as const;

const formatCents = (cents: number) => formatCurrency(cents / 100);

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
    const style = reportChartStyle(tokens);
    return {
      animation: false,
      grid: { top: 16, right: 16, bottom: 28, left: 56 },
      tooltip: style.tooltip("axis"),
      xAxis: style.categoryAxis(monthly.map((m) => m.month)),
      yAxis: style.valueAxis({
        label: { formatter: (val: number) => formatCurrency(val) },
      }),
      series: BUCKETS.map(({ label, field }, slot) =>
        stackedBar(
          "spend",
          label,
          monthly.map((m) => m[field] / 100),
          tokens.palette[slot],
        ),
      ),
    };
  }, [monthly, tokens]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge size="xs" variant="info">
          {report.dateBasis === "outing"
            ? "Outing-date view"
            : "Purchase-date view"}
        </Badge>
        <span>{report.dateBasisLabel}</span>
        {summary.deduplicatedOverlapCount > 0 && (
          <Badge size="xs" variant="positive">
            {formatCount(summary.deduplicatedOverlapCount)} dual-linked expenses
            deduplicated
          </Badge>
        )}
        {summary.undatedExcludedCount > 0 && (
          <Badge size="xs" variant="warning">
            {formatCount(summary.undatedExcludedCount)} undated excluded
          </Badge>
        )}
      </div>

      <KeyNumbers
        layout="strip"
        label="Outing spending totals"
        items={[
          { label: "Total", value: formatCents(summary.totalCents) },
          ...BUCKETS.map(({ label, field }) => ({
            label,
            value: formatCents(summary[field]),
          })),
          countStat("Expenses", summary.expenseCount),
        ]}
      />

      <ReportChart
        title="Monthly entertainment & trip spending"
        meta="Expenses linked to both an outing and its trip project are counted once."
        rows={monthly.map((m) => ({
          key: m.month,
          label: m.month,
          value: m.totalCents / 100,
          detail: `Tickets ${formatCents(m.ticketsCents)} · Travel ${formatCents(m.travelCents)} · Lodging ${formatCents(m.lodgingCents)}`,
          color: tokens.palette[0],
        }))}
        rowsLabel="Monthly entertainment spending"
        legend={BUCKETS.map(({ key, label, field }, slot) => ({
          key,
          label,
          value: formatCents(summary[field]),
          color: paletteColor(tokens, slot),
        }))}
        howCalculated={report.howCalculated}
        empty={
          monthly.length === 0 &&
          "No entertainment or outing-project expenses in this period."
        }
        height="h-[260px]"
        option={option}
        ariaLabel="Stacked bar chart of monthly tickets, travel, lodging, and other trip spending"
      />

      <ReportList
        title="Deduplicated expenses"
        count={rows.length}
        empty="No matching expenses in this date range."
        rows={rows}
        rowKey={(row) => row.expenseId}
        highlightedRowKeys={highlightedRowKeys}
      >
        {(row, highlightBadge) => (
          <>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <RecordRef
                entity="expense"
                record={{ id: row.expenseId, name: row.name }}
              />
              {highlightBadge}
              <Badge size="xs" variant="secondary">
                {BUCKETS.find((bucket) => bucket.key === row.bucket)?.label}
              </Badge>
              {row.linkSource === "both_outing_and_project" && (
                <Badge size="xs" variant="outline">
                  Outing + Project (deduped)
                </Badge>
              )}
              <RecordRef entity="outing" record={row.outing} />
              <RecordRef entity="project" record={row.project} />
              <RecordRef
                entity="spendingCategory"
                record={row.spendingCategory}
              />
            </div>
            <div className="flex items-center gap-3 font-mono tabular-nums">
              <span className="text-2xs text-muted-foreground">
                {row.effectiveDate
                  ? formatCalendarDay(row.effectiveDate, "dateShort")
                  : "Undated"}
              </span>
              <CurrencyValue value={row.costCents / 100} />
            </div>
          </>
        )}
      </ReportList>
    </div>
  );
}

// ─── 9. Collection overlap ──────────────────────────────────────────────────

/** Overlap buckets in the order their bars stack, bottom to top. */
const OVERLAP_BARS = [
  { status: "owned_only", label: "Owned only", field: "ownedOnlyCount" },
  { status: "seen_only", label: "Seen only", field: "seenOnlyCount" },
  { status: "both", label: "Both", field: "bothCount" },
] as const;

const OVERLAP_BADGE = {
  both: { label: "Both", variant: "positive" },
  seen_only: { label: "Seen only", variant: "info" },
  owned_only: { label: "Owned only", variant: "secondary" },
} as const;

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
  const { summary } = report;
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

  const option = useMemo<EChartsCoreOption>(() => {
    const style = reportChartStyle(tokens);
    return {
      animation: false,
      grid: { top: 12, right: 20, bottom: 24, left: 140 },
      tooltip: style.tooltip("axis"),
      xAxis: style.valueAxis({ minInterval: 1 }),
      yAxis: style.categoryAxis(
        OVERLAP_BARS.map((bar) => bar.label),
        {
          axisLine: { show: false },
          axisTick: { show: false },
          label: {
            color: tokens.foreground,
            fontFamily: tokens.fontSans,
            fontSize: 12,
          },
        },
      ),
      series: [
        {
          name: "Artists",
          type: "bar",
          data: OVERLAP_BARS.map(({ field }, index) => ({
            value: summary[field],
            itemStyle: { color: tokens.palette[2 - index] },
          })),
          barMaxWidth: 28,
        },
      ],
    };
  }, [summary, tokens]);

  return (
    <div className="space-y-4">
      <KeyNumbers
        layout="strip"
        label="Live and owned media totals"
        items={[
          countStat("Seen & owned", summary.bothCount),
          countStat("Seen only", summary.seenOnlyCount),
          countStat("Owned only", summary.ownedOnlyCount),
          {
            label: "Overlap rate",
            value:
              summary.overlapRate !== null
                ? formatPercent(summary.overlapRate)
                : "—",
          },
          countStat(
            "Owned media items",
            summary.totalOwnedMediaProducts,
            `${formatCount(summary.compilationProductCount)} compilations deduped`,
          ),
        ]}
      />

      <ReportChart
        title="Live attendance vs owned physical media"
        meta={
          report.creditConvention === "include_group_members"
            ? "Includes group-member live credits (deduplicated per set)."
            : "Billed acts only; compilations are deduplicated in owned product totals."
        }
        rows={[
          {
            key: "both",
            label: "Seen live & owned media",
            value: summary.bothCount,
            color: tokens.palette[0],
            onSelect: () => setBucketFilter("both"),
          },
          {
            key: "seen_only",
            label: "Seen live only",
            value: summary.seenOnlyCount,
            color: tokens.palette[1],
            onSelect: () => setBucketFilter("seen_only"),
          },
          {
            key: "owned_only",
            label: "Owned media only",
            value: summary.ownedOnlyCount,
            color: tokens.palette[2],
            onSelect: () => setBucketFilter("owned_only"),
          },
        ]}
        rowsLabel="Artists by live vs owned overlap"
        formatValue={(v) => `${formatCount(v)} artists`}
        howCalculated={report.howCalculated}
        height="h-[180px]"
        option={option}
        ariaLabel="Horizontal bar chart of artists seen live, owned on physical media, or both"
        onClick={(event) => {
          const picked =
            typeof event.dataIndex === "number"
              ? OVERLAP_BARS[event.dataIndex]?.status
              : undefined;
          if (picked) {
            setBucketFilter(bucketFilter === picked ? "all" : picked);
          }
        }}
      />

      <ReportList
        title="Artist collection drill"
        count={filteredRows.length}
        actions={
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
        }
        empty="No artists in this overlap bucket."
        rowClassName="space-y-1.5 py-2"
        rows={filteredRows}
        rowKey={(row) => row.artist.id}
        highlightedRowKeys={highlightedRowKeys}
      >
        {(row, highlightBadge) => (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <RecordRef entity="artist" record={row.artist} />
                {highlightBadge}
                <Badge size="xs" variant={OVERLAP_BADGE[row.status].variant}>
                  {OVERLAP_BADGE[row.status].label}
                </Badge>
                {row.groupCreditSeenSetCount > 0 && (
                  <Badge size="xs" variant="outline">
                    +{formatCount(row.groupCreditSeenSetCount)} group credit
                  </Badge>
                )}
              </div>
              <span className="font-mono text-muted-foreground tabular-nums">
                {formatCount(row.seenSetCount)} sets ·{" "}
                {formatCount(row.ownedProductCount)} owned items
              </span>
            </div>
            {row.products.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pl-2">
                {row.products.map((prod) => (
                  <span
                    key={prod.id}
                    className="inline-flex items-center gap-1"
                  >
                    <RecordRef entity="product" record={prod} />
                    {prod.isCompilation && (
                      <Badge size="xs" variant="plum">
                        Compilation ({formatCount(prod.linkedArtistCount)})
                      </Badge>
                    )}
                  </span>
                ))}
              </div>
            )}
          </>
        )}
      </ReportList>
    </div>
  );
}
