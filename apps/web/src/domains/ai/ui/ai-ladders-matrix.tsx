import type { AiLadderOverview } from "@cubby/schemas/ai";
import { useQueryClient } from "@tanstack/react-query";
import pluralize from "pluralize";
import { useMemo, useState, type ReactNode } from "react";

import { useActionMutation } from "~/entity/hooks/use-action-mutation";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import { aiFunding } from "~/integrations/tanstack-query/generated/domains/aiFunding.gen";
import { formatInstant } from "~/lib/date-format";
import { formatDuration } from "~/lib/format-duration";
import {
  formatAiCost,
  formatCount,
  formatCurrency,
  formatPercent,
} from "~/lib/number-format";
import { SeriesCursorProvider } from "~/ui/data-ink/series-cursor";
import { EChartSparkBars, EChartSparkLine } from "~/ui/data-ink/spark-echarts";
import {
  StaticTable,
  type StaticTableColumn,
} from "~/ui/data-ink/table/static-table";
import { KeyNumbers } from "~/ui/domain/key-numbers";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { AiIcon } from "~/ui/icons/ai.gen";
import { ChevronDownIcon } from "~/ui/icons/chevron-down.gen";
import { ChevronRightIcon } from "~/ui/icons/chevron-right.gen";
import { MoneyIcon } from "~/ui/icons/money.gen";
import { PendingIcon } from "~/ui/icons/pending.gen";
import { ProductCategoryIcon } from "~/ui/icons/product-category.gen";
import { ProviderCloudflareIcon } from "~/ui/icons/provider-cloudflare.gen";
import { TrendIcon } from "~/ui/icons/trend.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { countedProgress, ProgressMeter } from "~/ui/primitives/progress-meter";
import { FloatingInspectorLayout } from "~/ui/surfaces/floating-inspector";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  buildLadderPivot,
  formatCompactRate,
  formatCoveredCostCell,
  savingsBreakdownText,
  type LadderPivotGroup,
  type LadderPivotLeafRow,
  type PivotGroupMode,
  type SparkMeasure,
  type UsageTotals,
} from "./ai-ladders-model";
import {
  AiRungInspector,
  PROVIDER_ICONS,
  RungRefusalAction,
  RungStatusPill,
} from "./ai-rung-inspector";

const GROUP_MODE_OPTIONS: readonly PickerOption[] = [
  { value: "ladder", label: "Ladder → Rung" },
  { value: "provider", label: "Provider → Model" },
  { value: "channel", label: "Billing channel" },
];

const SPARK_MEASURE_OPTIONS: readonly PickerOption[] = [
  { value: "calls", label: "Calls" },
  { value: "cost", label: "Cost" },
  { value: "errors", label: "Errors" },
];

type PivotDisplayRow =
  | { readonly kind: "group"; readonly group: LadderPivotGroup }
  | {
      readonly kind: "leaf";
      readonly group: LadderPivotGroup;
      readonly leaf: LadderPivotLeafRow;
    };

function formatKpiCurrency(value: number | null | undefined): ReactNode {
  if (value == null) return "unpriced";
  return (
    <span title={`Exact: ${formatAiCost(value)}`}>
      {formatCurrency(value, 2, { fixedCents: true })}
    </span>
  );
}

function unpricedContext(unpriced: number, totals: UsageTotals): string {
  const pricedEligible = totals.calls - totals.failedWithoutUsageCount;
  const known =
    unpriced > 0 && unpriced < pricedEligible ? "Known subtotal · " : "";
  if (totals.failedWithoutUsageCount > 0) {
    return `${known}${formatCount(unpriced)} unpriced · ${formatCount(totals.failedWithoutUsageCount)} failed without usage`;
  }
  return `${known}${formatCount(unpriced)} unpriced`;
}

function formatRatePair(leaf: LadderPivotLeafRow): ReactNode {
  const rate = leaf.primaryPricing;
  if (!rate) {
    return <span className="text-muted-foreground">—</span>;
  }
  if (rate.inputPerMillion === null && rate.outputPerMillion === null) {
    return <span className="text-muted-foreground">unpriced</span>;
  }
  const inCompact = formatCompactRate(rate.inputPerMillion);
  const outCompact = formatCompactRate(rate.outputPerMillion);
  const inExact =
    rate.inputPerMillion === null
      ? "unpriced"
      : rate.inputPerMillion === 0
        ? "$0"
        : formatAiCost(rate.inputPerMillion);
  const outExact =
    rate.outputPerMillion === null
      ? "unpriced"
      : rate.outputPerMillion === 0
        ? "$0"
        : formatAiCost(rate.outputPerMillion);
  return (
    <span
      className="font-mono text-2xs whitespace-nowrap tabular-nums"
      title={`${rate.model}: ${inExact} in / ${outExact} out per 1M tokens`}
    >
      {inCompact} / {outCompact}
    </span>
  );
}

function formatWaitingSummary(
  waiting: AiLadderOverview["funding"]["waiting"],
): string | null {
  if (!waiting.resumeAt || (!waiting.runs && !waiting.work)) return null;
  const parts = [
    waiting.runs ? pluralize("Run", waiting.runs, true) : null,
    waiting.work ? pluralize("work item", waiting.work, true) : null,
  ].filter(Boolean);
  return `${parts.join(" and ")} waiting · retries ${formatInstant(waiting.resumeAt, "clock")}`;
}

function WorkersAiFreePoolStrip({ overview }: { overview: AiLadderOverview }) {
  const { workersAi, funding } = overview;
  const waitingText = formatWaitingSummary(funding.waiting);
  const overPool =
    workersAi.neuronsUsed !== null &&
    workersAi.neuronsUsed > workersAi.dailyIncludedNeurons;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-well border border-hairline-soft bg-well px-3 py-2 text-xs">
      <div className="flex min-w-0 flex-wrap items-center gap-2.5">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <ProviderCloudflareIcon
            aria-hidden="true"
            className="size-3.5 text-muted-foreground"
          />
          Workers AI free pool ({workersAi.day} UTC)
        </span>
        {workersAi.neuronsUsed === null ? (
          <span className="text-muted-foreground">Storage unavailable</span>
        ) : (
          <div className="flex items-center gap-2">
            <ProgressMeter
              variant="row"
              paused={overPool}
              value={countedProgress({
                done: Math.min(
                  Math.round(workersAi.neuronsUsed),
                  workersAi.dailyIncludedNeurons,
                ),
                total: workersAi.dailyIncludedNeurons,
                unit: "neurons",
              })}
              label={
                <span className="font-mono text-2xs text-foreground tabular-nums">
                  {formatCount(Math.round(workersAi.neuronsUsed))} /{" "}
                  {formatCount(workersAi.dailyIncludedNeurons)} neurons
                </span>
              }
            />
            {overPool ? (
              <span className="text-2xs text-warning-ink">
                Postpaid above free tier
              </span>
            ) : null}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-2xs text-muted-foreground tabular-nums">
        <span>
          6h funding window ends {formatInstant(funding.windowEnd, "clock")}
        </span>
        {waitingText ? (
          <span className="text-warning-ink">· {waitingText}</span>
        ) : null}
      </div>
    </div>
  );
}

function SparkCell({
  values,
  periods,
  measure,
  label,
}: {
  values: readonly (number | null)[];
  periods: readonly string[];
  measure: SparkMeasure;
  label: string;
}) {
  const hasAny = values.some((v) => v !== null && v > 0);
  if (!hasAny || periods.length === 0) {
    return (
      <span className="block w-20 text-center font-mono text-2xs text-muted-foreground">
        —
      </span>
    );
  }
  if (measure === "cost") {
    return (
      <EChartSparkLine
        values={values}
        periods={periods}
        label={label}
        width={80}
        height={22}
        area
        formatValue={(v) => formatAiCost(v)}
      />
    );
  }
  return (
    <EChartSparkBars
      values={values}
      periods={periods}
      label={label}
      width={80}
      height={22}
      color={measure === "errors" ? "var(--destructive)" : undefined}
      formatValue={(v) => formatCount(v)}
    />
  );
}

function renderChargedCell(totals: UsageTotals, isFooter: boolean) {
  const covered = formatCoveredCostCell(
    totals.chargedCost,
    totals.chargedUnpricedCount,
    totals,
  );
  return (
    <span
      className={
        covered.fullyUnpriced
          ? "text-2xs text-muted-foreground"
          : isFooter
            ? "font-mono font-semibold tabular-nums"
            : "font-mono tabular-nums"
      }
      title={covered.title}
    >
      {covered.display}
    </span>
  );
}

function renderStandardSavedCell(totals: UsageTotals, isFooter: boolean) {
  const std = formatCoveredCostCell(
    totals.standardCost,
    totals.standardUnpricedCount,
    totals,
  );
  return (
    <span
      className="font-mono text-2xs whitespace-nowrap tabular-nums"
      title={`Standard: ${std.title} · Saved: ${formatAiCost(totals.savings)}`}
    >
      <span
        className={
          !isFooter || std.fullyUnpriced ? "text-muted-foreground" : undefined
        }
      >
        {std.display}
      </span>
      {totals.comparedCalls > 0 && totals.savings > 0 ? (
        <span className="text-positive">
          {" "}
          · −{formatCurrency(totals.savings, 2, { fixedCents: true })}
        </span>
      ) : null}
    </span>
  );
}

export function AiLaddersMatrix({ overview }: { overview: AiLadderOverview }) {
  const queryClient = useQueryClient();
  const [groupMode, setGroupMode] = useState<PivotGroupMode>("ladder");
  const [sparkMeasure, setSparkMeasure] = useState<SparkMeasure>("calls");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(["historical"]),
  );
  const [selectedRungId, setSelectedRungId] = useState<string | null>(null);

  const pivot = useMemo(
    () => buildLadderPivot(overview, groupMode),
    [overview, groupMode],
  );

  const retry = useActionMutation({
    mutationFn: () => aiFunding.resetFundingRefusal.mutationOptions(),
    success: "Cubby will try it on the next call",
    error: "Couldn't clear the refusal",
    onSuccess: (status) => {
      queryClient.setQueryData(
        aiFunding.status.queryOptions({}).queryKey,
        status,
      );
      queryClient.setQueryData(
        ai.ladderOverview.queryKey({ days: overview.days }),
        (current) => (current ? { ...current, funding: status } : current),
      );
    },
  });

  const displayRows = useMemo<PivotDisplayRow[]>(() => {
    const out: PivotDisplayRow[] = [];
    for (const group of pivot.groups) {
      out.push({ kind: "group", group });
      if (!collapsed.has(group.id)) {
        for (const leaf of group.children) {
          out.push({ kind: "leaf", group, leaf });
        }
      }
    }
    return out;
  }, [pivot.groups, collapsed]);

  const visibleLeaves = useMemo(
    () =>
      displayRows
        .filter(
          (row): row is Extract<PivotDisplayRow, { kind: "leaf" }> =>
            row.kind === "leaf",
        )
        .map((row) => row.leaf),
    [displayRows],
  );

  const selectedLeaf = useMemo(
    () => pivot.allLeaves.find((leaf) => leaf.id === selectedRungId) ?? null,
    [pivot.allLeaves, selectedRungId],
  );

  const selectedVisibleIndex = selectedLeaf
    ? visibleLeaves.findIndex((leaf) => leaf.id === selectedLeaf.id)
    : -1;

  const toggleGroup = (groupId: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (!next.delete(groupId)) next.add(groupId);
      return next;
    });
  };

  const activeGroups = pivot.groups.filter((group) => !group.isHistorical);
  const allActiveExpanded = activeGroups.every(
    (group) => !collapsed.has(group.id),
  );
  const toggleAllGroups = () => {
    const next = new Set(collapsed);
    if (allActiveExpanded) {
      for (const group of activeGroups) next.add(group.id);
    } else {
      for (const group of activeGroups) next.delete(group.id);
    }
    setCollapsed(next);
  };

  const seriesFor = (item: {
    dailyCalls: readonly number[];
    dailyCost: readonly (number | null)[];
    dailyErrors: readonly (number | null)[];
  }) => {
    switch (sparkMeasure) {
      case "calls":
        return item.dailyCalls;
      case "cost":
        return item.dailyCost;
      case "errors":
        return item.dailyErrors;
    }
  };

  const grandTotals = pivot.grandTotals;
  const pricedEligibleCalls =
    grandTotals.calls - grandTotals.failedWithoutUsageCount;
  const retentionSuffix =
    overview.days > overview.rawRetentionDays
      ? ` (${overview.rawRetentionDays}d raw)`
      : "";
  const savingsDetail = savingsBreakdownText(grandTotals);
  const savingsDetailExact = savingsBreakdownText(grandTotals, true);

  const renderRungStatus = (leaf: LadderPivotLeafRow) => {
    const status = leaf.liveStatus;
    if (status.kind === "historical" || status.kind === "postpaid") {
      return <RungStatusPill leaf={leaf} compact />;
    }
    return (
      <div className="flex items-center gap-1.5 pointer-coarse:gap-3">
        <RungStatusPill leaf={leaf} compact />
        <RungRefusalAction
          leaf={leaf}
          retrying={retry.isPending}
          onRetrySource={(source) => retry.mutate({ source })}
          compact
          stopPropagation
        />
      </div>
    );
  };

  const columns: readonly StaticTableColumn<PivotDisplayRow>[] = [
    {
      id: "ladder",
      header: "Ladder / Rung",
      rowHeader: true,
      cellClassName: "max-w-64",
      footer: (
        <span className="font-semibold text-foreground">Grand total</span>
      ),
      cell: (row) => {
        if (row.kind === "group") {
          const isOpen = !collapsed.has(row.group.id);
          const Chevron = isOpen ? ChevronDownIcon : ChevronRightIcon;
          return (
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => toggleGroup(row.group.id)}
              className="flex w-full min-w-0 items-start gap-1.5 rounded-chip text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-11 pointer-coarse:items-center"
            >
              <Chevron
                aria-hidden="true"
                className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 font-medium text-foreground">
                  <span className="truncate">{row.group.label}</span>
                  <span className="shrink-0 font-mono text-2xs font-normal text-muted-foreground">
                    ({row.group.children.length})
                  </span>
                </div>
                {row.group.description ? (
                  <div
                    className="truncate text-2xs font-normal text-muted-foreground"
                    title={row.group.description}
                  >
                    {row.group.description}
                  </div>
                ) : null}
              </div>
            </button>
          );
        }
        const { leaf } = row;
        const ProviderIcon = PROVIDER_ICONS[leaf.provider];
        const isSelected = selectedRungId === leaf.id;
        return (
          <button
            type="button"
            aria-pressed={isSelected}
            onClick={() =>
              setSelectedRungId((cur) => (cur === leaf.id ? null : leaf.id))
            }
            className="flex w-full min-w-0 items-center gap-2 rounded-chip pl-4 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset pointer-coarse:min-h-11"
          >
            {groupMode === "ladder" && leaf.position !== null ? (
              <span className="w-5 shrink-0 font-mono text-2xs text-muted-foreground tabular-nums">
                #{leaf.position}
              </span>
            ) : null}
            {ProviderIcon ? (
              <ProviderIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate font-medium text-foreground">
                  {leaf.label}
                </span>
                {leaf.includedCap ? (
                  <Badge
                    variant="outline"
                    size="sm"
                    title="Free-only callers (such as field suggestions) stop at this rung and never fall through to paid BYOK."
                  >
                    Free-only stop
                  </Badge>
                ) : null}
              </div>
              <div
                className="truncate font-mono text-2xs text-muted-foreground"
                title={leaf.models.join(", ")}
              >
                {leaf.models.length > 1
                  ? `${leaf.primaryModel} (+${leaf.models.length - 1})`
                  : leaf.primaryModel}
              </div>
            </div>
          </button>
        );
      },
    },
    {
      id: "status",
      header: "Status",
      footer: (
        <span className="text-2xs text-muted-foreground">
          {overview.days}d window
        </span>
      ),
      cell: (row) => {
        if (row.kind === "group") {
          return null;
        }
        return renderRungStatus(row.leaf);
      },
    },
    {
      id: "trend",
      header:
        sparkMeasure === "calls"
          ? "Calls trend"
          : sparkMeasure === "cost"
            ? "Cost trend"
            : "Errors trend",
      footer: (
        <SparkCell
          values={seriesFor(pivot)}
          periods={overview.buckets}
          measure={sparkMeasure}
          label={`All ladders ${sparkMeasure} trend`}
        />
      ),
      cell: (row) => {
        const target = row.kind === "group" ? row.group : row.leaf;
        return (
          <SparkCell
            values={seriesFor(target)}
            periods={overview.buckets}
            measure={sparkMeasure}
            label={`${target.label} ${sparkMeasure} trend`}
          />
        );
      },
    },
    {
      id: "calls",
      header: "Calls",
      numeric: true,
      footer: (
        <span className="font-mono font-semibold tabular-nums">
          {formatCount(grandTotals.calls)}
        </span>
      ),
      cell: (row) => {
        const calls =
          row.kind === "group" ? row.group.totals.calls : row.leaf.totals.calls;
        return calls > 0 ? (
          <span className="font-mono tabular-nums">{formatCount(calls)}</span>
        ) : (
          <span className="text-2xs text-muted-foreground">0</span>
        );
      },
    },
    {
      id: "health",
      header: `Err · p95${retentionSuffix}`,
      numeric: true,
      footer: (
        <span className="font-mono text-2xs tabular-nums">
          {pivot.overallErrorRate !== null
            ? formatPercent(pivot.overallErrorRate)
            : "—"}{" "}
          · —
        </span>
      ),
      cell: (row) => {
        const target = row.kind === "group" ? row.group : row.leaf;
        if (target.observedCalls === 0) {
          return <span className="text-2xs text-muted-foreground">—</span>;
        }
        const errTone =
          target.failedCalls === 0
            ? "text-muted-foreground"
            : (target.errorRate ?? 0) >= 0.05
              ? "text-destructive"
              : "text-warning-ink";
        return (
          <span
            className="font-mono text-2xs whitespace-nowrap tabular-nums"
            title={`${formatCount(target.failedCalls)} failed of ${formatCount(target.observedCalls)} raw observations`}
          >
            <span className={errTone}>
              {target.errorRate !== null
                ? formatPercent(target.errorRate)
                : "—"}
            </span>
            <span className="text-muted-foreground">
              {" "}
              ·{" "}
              {target.p95DurationMs !== null
                ? formatDuration(target.p95DurationMs)
                : "—"}
            </span>
          </span>
        );
      },
    },
    {
      id: "rates",
      header: "Rate / 1M",
      numeric: true,
      footer: <span className="text-2xs text-muted-foreground">—</span>,
      cell: (row) =>
        row.kind === "leaf" ? (
          formatRatePair(row.leaf)
        ) : (
          <span className="text-2xs text-muted-foreground">—</span>
        ),
    },
    ...(
      [
        {
          id: "charged",
          header: "Charged",
          render: renderChargedCell,
        },
        {
          id: "standardSaved",
          header: "Std · Saved",
          render: renderStandardSavedCell,
        },
      ] as const
    ).map(({ id, header, render }): StaticTableColumn<PivotDisplayRow> => ({
      id,
      header,
      numeric: true,
      footer: render(grandTotals, true),
      cell: (row) => {
        const totals =
          row.kind === "group" ? row.group.totals : row.leaf.totals;
        return totals.calls === 0 ? (
          <span className="text-2xs text-muted-foreground">—</span>
        ) : (
          render(totals, false)
        );
      },
    })),
  ];

  return (
    <FloatingInspectorLayout
      title={selectedLeaf ? selectedLeaf.label : "AI rung inspector"}
      onClose={() => setSelectedRungId(null)}
      panel={
        selectedLeaf ? (
          <AiRungInspector
            key={selectedLeaf.id}
            leaf={selectedLeaf}
            overview={overview}
            retrying={retry.isPending}
            onRetrySource={(source) => retry.mutate({ source })}
            onClose={() => setSelectedRungId(null)}
            onPrev={
              selectedVisibleIndex > 0
                ? () =>
                    setSelectedRungId(
                      visibleLeaves[selectedVisibleIndex - 1]?.id ?? null,
                    )
                : undefined
            }
            onNext={
              selectedVisibleIndex >= 0 &&
              selectedVisibleIndex < visibleLeaves.length - 1
                ? () =>
                    setSelectedRungId(
                      visibleLeaves[selectedVisibleIndex + 1]?.id ?? null,
                    )
                : undefined
            }
          />
        ) : null
      }
    >
      <Stack gap="md">
        <KeyNumbers
          layout="strip"
          label="AI ladder totals"
          items={[
            {
              id: "calls",
              label: "Calls",
              icon: AiIcon,
              value: formatCount(grandTotals.calls),
              context: `${formatCount(grandTotals.inputTokens)} in / ${formatCount(grandTotals.outputTokens)} out`,
            },
            {
              id: "charged",
              label: "Charged cost",
              icon: MoneyIcon,
              money: true,
              value: formatKpiCurrency(
                pricedEligibleCalls > 0 &&
                  grandTotals.chargedUnpricedCount === pricedEligibleCalls
                  ? null
                  : grandTotals.chargedCost,
              ),
              context: unpricedContext(
                grandTotals.chargedUnpricedCount,
                grandTotals,
              ),
            },
            {
              id: "standard",
              label: "Standard API equiv",
              icon: ProductCategoryIcon,
              money: true,
              value: formatKpiCurrency(
                pricedEligibleCalls > 0 &&
                  grandTotals.standardUnpricedCount === pricedEligibleCalls
                  ? null
                  : grandTotals.standardCost,
              ),
              context: unpricedContext(
                grandTotals.standardUnpricedCount,
                grandTotals,
              ),
            },
            {
              id: "savings",
              label: "Savings",
              icon: TrendIcon,
              money: true,
              tone: grandTotals.savings > 0 ? "positive" : undefined,
              value:
                grandTotals.comparedCalls > 0
                  ? formatKpiCurrency(grandTotals.savings)
                  : "—",
              context: savingsDetail ? (
                <span title={`Exact: ${savingsDetailExact}`}>
                  {savingsDetail}
                </span>
              ) : (
                `${formatCount(grandTotals.comparedCalls)} of ${formatCount(grandTotals.calls)} calls compared`
              ),
            },
            {
              id: "error-rate",
              label: `Error rate${retentionSuffix}`,
              icon: PendingIcon,
              tone:
                (pivot.overallErrorRate ?? 0) >= 0.05
                  ? "destructive"
                  : (pivot.overallErrorRate ?? 0) > 0
                    ? "warning"
                    : undefined,
              value:
                pivot.overallErrorRate !== null
                  ? formatPercent(pivot.overallErrorRate)
                  : "—",
              context:
                pivot.totalObservedCalls > 0
                  ? `${formatCount(pivot.totalFailedCalls)} failed of ${formatCount(pivot.totalObservedCalls)} raw calls`
                  : "No raw observations in window",
            },
          ]}
        />

        <WorkersAiFreePoolStrip overview={overview} />

        {!overview.pricing.catalogAvailable ? (
          <div role="note" className="text-xs text-warning-ink">
            The live price catalog is unavailable. Missing rates are marked
            unpriced.
          </div>
        ) : null}

        <Row align="center" justify="between" wrap gap="sm">
          <Row align="center" wrap gap="sm">
            <Picker
              mode="segmented"
              compact
              label="Group by"
              options={GROUP_MODE_OPTIONS}
              value={groupMode}
              onValueChange={(next) => {
                if (
                  next === "ladder" ||
                  next === "provider" ||
                  next === "channel"
                ) {
                  setGroupMode(next);
                }
              }}
            />
            <Picker
              mode="segmented"
              compact
              label="Trend metric"
              options={SPARK_MEASURE_OPTIONS}
              value={sparkMeasure}
              onValueChange={(next) => {
                if (next === "calls" || next === "cost" || next === "errors") {
                  setSparkMeasure(next);
                }
              }}
            />
          </Row>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={toggleAllGroups}
          >
            {allActiveExpanded ? "Collapse all" : "Expand all"}
          </Button>
        </Row>

        <SeriesCursorProvider periods={overview.buckets}>
          <StaticTable
            rows={displayRows}
            headClassName="px-2"
            cellClassName="px-2"
            footerClassName="px-2"
            rowKey={(row) =>
              row.kind === "group"
                ? `group:${row.group.id}`
                : `leaf:${row.leaf.id}`
            }
            rowClassName={(row) =>
              row.kind === "group"
                ? "bg-well/70 font-medium"
                : selectedRungId === row.leaf.id
                  ? "bg-row-current"
                  : "hover:bg-row-hover"
            }
            columns={columns}
            emptyMessage="No AI routing ladders configured"
          />
        </SeriesCursorProvider>
      </Stack>
    </FloatingInspectorLayout>
  );
}
