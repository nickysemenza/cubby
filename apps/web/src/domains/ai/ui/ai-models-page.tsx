import type {
  AiModelPricingItem,
  AiRunUsageBenchmarkRow,
  AiUsageSummaryRow,
} from "@cubby/schemas/ai";
import { RUN_PURPOSE_LABEL, type RunPurpose } from "@cubby/schemas/run-fields";
import { useSuspenseQueries } from "@tanstack/react-query";
import { cn } from "cn";
import { groupBy } from "es-toolkit";
import { useMemo, useState } from "react";

import { AI_USAGE_DEFAULT_DAYS } from "~/domains/system/ui/infra-search";
import { RUN_PURPOSE_ICONS } from "~/entity/generated/run-purpose-icons.gen";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import {
  formatAiCost,
  formatAiCostSubtotal,
  formatCompactAiCost,
  formatCount,
  formatDecimal,
} from "~/lib/number-format";
import { CurrencyTooltip } from "~/ui/data-ink/currency-value";
import {
  HEAT_CLASSES,
  heatBucket,
  type HeatBucket,
} from "~/ui/data-ink/heat-scale";
import { emptyCell } from "~/ui/data-ink/matrix-chrome";
import type { FlattenedMatrixRow } from "~/ui/data-ink/matrix/matrix-tree";
import {
  RelationalMatrix,
  type RelationalMatrixCell,
  type RelationalMatrixColumn,
  type RelationalMatrixTrailingColumn,
} from "~/ui/data-ink/matrix/relational-matrix";
import { RecordList } from "~/ui/domain/record-list";
import { Picker } from "~/ui/forms/picker";
import type { Icon } from "~/ui/icon";
import { AiIcon } from "~/ui/icons/ai.gen";
import { ProviderAnthropicIcon } from "~/ui/icons/provider-anthropic.gen";
import { ProviderCloudflareIcon } from "~/ui/icons/provider-cloudflare.gen";
import { ProviderGoogleIcon } from "~/ui/icons/provider-google.gen";
import { ProviderOpenaiIcon } from "~/ui/icons/provider-openai.gen";
import { ProviderTypesafeIcon } from "~/ui/icons/provider-typesafe.gen";
import { QuerySection } from "~/ui/primitives/query-section";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { usageTotals, USAGE_WINDOW_OPTIONS } from "./ai-usage-page";

interface TokenProfile {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

interface DecisionBaseline {
  calls: number;
  operation?: string;
  avgInputTokens: number;
  avgOutputTokens: number;
  avgCacheReadTokens: number;
  avgCacheWriteTokens: number;
  avgPromptPerCall: number;
}

const modelKey = (row: { provider: string; model: string }) =>
  JSON.stringify([row.provider, row.model]);

/**
 * Extrapolates standard USD cost for a measured token profile against a target
 * model's published rates. Selects context pricing tiers by per-call prompt
 * size, and bills cache-write tokens at the input rate whenever a model lacks
 * a separate positive cache-write rate (e.g. Gemini implicit caching).
 */
export function extrapolateModelCost(
  rate: AiModelPricingItem,
  profile: TokenProfile,
  avgPromptPerCall: number,
): number | null {
  if (rate.inputPerMillion == null || rate.outputPerMillion == null) {
    return null;
  }
  const tier = rate.tiers
    .filter((candidate) => avgPromptPerCall > candidate.inputTokensAbove)
    .reduce<AiModelPricingItem["tiers"][number] | undefined>(
      (widest, candidate) =>
        widest && widest.inputTokensAbove >= candidate.inputTokensAbove
          ? widest
          : candidate,
      undefined,
    );
  const inputRate = tier?.inputPerMillion ?? rate.inputPerMillion;
  const outputRate = tier?.outputPerMillion ?? rate.outputPerMillion;
  const cacheReadRate =
    (tier ? tier.cacheReadPerMillion : rate.cacheReadPerMillion) ?? inputRate;
  const rawCacheWriteRate = tier
    ? tier.cacheWritePerMillion
    : rate.cacheWritePerMillion;
  const cacheWriteRate =
    rawCacheWriteRate != null && rawCacheWriteRate > 0
      ? rawCacheWriteRate
      : inputRate;
  return (
    (profile.inputTokens * inputRate +
      profile.outputTokens * outputRate +
      profile.cacheReadTokens * cacheReadRate +
      profile.cacheWriteTokens * cacheWriteRate) /
    1_000_000
  );
}

/**
 * Average token shape of a decision call in the window. Narrows to `operation`
 * when that operation has measured decision-model calls; otherwise uses all
 * decision-model calls in the window.
 */
function decisionBaseline(
  rates: readonly AiModelPricingItem[],
  usage: AiUsageSummaryRow[],
  operation?: string,
): DecisionBaseline | null {
  const decisionModels = new Set(
    rates.filter((rate) => rate.role === "decision").map(modelKey),
  );
  const allRows = usage.filter((row) => decisionModels.has(modelKey(row)));
  const opRows = operation
    ? allRows.filter((row) => row.operation === operation)
    : [];
  const opTotals = usageTotals(opRows);
  const opCalls = opTotals.calls - opTotals.failedWithoutUsageCount;
  const useOp = Boolean(operation && opCalls > 0);
  const totals = useOp ? opTotals : usageTotals(allRows);
  const calls = useOp ? opCalls : totals.calls - totals.failedWithoutUsageCount;
  if (calls <= 0) return null;
  return {
    calls,
    ...(useOp && operation ? { operation } : {}),
    avgInputTokens: totals.inputTokens / calls,
    avgOutputTokens: totals.outputTokens / calls,
    avgCacheReadTokens: totals.cacheReadTokens / calls,
    avgCacheWriteTokens: totals.cacheWriteTokens / calls,
    avgPromptPerCall:
      (totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens) /
      calls,
  };
}

export function modelCosts(
  rates: readonly AiModelPricingItem[],
  usage: AiUsageSummaryRow[],
  operation?: string,
  runBenchmarks: readonly AiRunUsageBenchmarkRow[] = [],
  decisions = decisionBaseline(rates, usage, operation),
) {
  const groups = groupBy(
    usage.filter((row) => !operation || row.operation === operation),
    modelKey,
  );
  return rates.map((rate) => {
    const rows = groups[modelKey(rate)] ?? [];
    const totals = usageTotals(rows);
    const calls = totals.calls - totals.failedWithoutUsageCount;
    const standardKnown = rows.every(
      (row) => row.standardComplete !== false && !row.standardUnpricedCount,
    );
    const chargedKnown = rows.every(
      (row) => row.chargedComplete !== false && !row.chargedUnpricedCount,
    );
    const estPer1kDecisions =
      decisions && (rate.role === "decision" || rate.role === "chat")
        ? extrapolateModelCost(
            rate,
            {
              inputTokens: decisions.avgInputTokens * 1000,
              outputTokens: decisions.avgOutputTokens * 1000,
              cacheReadTokens: decisions.avgCacheReadTokens * 1000,
              cacheWriteTokens: decisions.avgCacheWriteTokens * 1000,
            },
            decisions.avgPromptPerCall,
          )
        : null;
    const estByRunPurpose: Partial<Record<RunPurpose, number | null>> = {};
    if (rate.role === "chat") {
      for (const bench of runBenchmarks) {
        const avgPromptPerCall =
          (bench.inputTokens + bench.cacheReadTokens + bench.cacheWriteTokens) /
          bench.calls;
        estByRunPurpose[bench.purpose] = extrapolateModelCost(
          rate,
          {
            inputTokens: bench.inputTokens / bench.runs,
            outputTokens: bench.outputTokens / bench.runs,
            cacheReadTokens: bench.cacheReadTokens / bench.runs,
            cacheWriteTokens: bench.cacheWriteTokens / bench.runs,
          },
          avgPromptPerCall,
        );
      }
    }
    return {
      ...rate,
      calls,
      standard:
        calls && standardKnown ? (totals.standardCost * 1000) / calls : null,
      charged:
        calls && chargedKnown ? (totals.chargedCost * 1000) / calls : null,
      estPer1kDecisions,
      estByRunPurpose,
      total: calls
        ? formatAiCostSubtotal(
            totals.chargedCost,
            totals.chargedUnpricedCount,
            calls,
            chargedKnown,
          )
        : null,
    };
  });
}

type ModelRow = ReturnType<typeof modelCosts>[number];
const roles = {
  decision: "Decision",
  chat: "Frontier",
  extraction: "Extraction",
  embedding: "Embedding",
  reranker: "Reranker",
} as const;
const sources = {
  pi_sdk: "Provider SDK",
  "models.dev": "models.dev",
  provider_list: "Provider list",
} as const;

const providerIcons: Partial<Record<string, Icon>> = {
  openai: ProviderOpenaiIcon,
  anthropic: ProviderAnthropicIcon,
  "google-ai-studio": ProviderGoogleIcon,
  cloudflare: ProviderCloudflareIcon,
  typesafe: ProviderTypesafeIcon,
};

type MatrixGroup = "rates" | "estimated" | "measured";
const GROUP_LABELS: Record<MatrixGroup, string> = {
  rates: "Rates / 1M",
  estimated: "Estimated",
  measured: "Measured",
};

type PricingColumnSpec =
  | {
      kind: "rate";
      field: "inputPerMillion" | "outputPerMillion";
      label: string;
    }
  | { kind: "estDecisions"; label: string }
  | { kind: "estRun"; purpose: RunPurpose; label: string }
  | { kind: "calls"; label: string }
  | { kind: "measured"; field: "standard" | "charged"; label: string };

const HEAT_LEGEND_BUCKETS: readonly HeatBucket[] = [1, 2, 3, 4, 5];
const COMPACT_COL_HEADER = "min-w-0 px-1.5";

function tokenSummaryParts(profile: TokenProfile): string[] {
  const parts = [`${formatCount(Math.round(profile.inputTokens))} in`];
  if (profile.cacheReadTokens >= 1) {
    parts.push(
      `${formatCount(Math.round(profile.cacheReadTokens))} cache read`,
    );
  }
  if (profile.cacheWriteTokens >= 1) {
    parts.push(
      `${formatCount(Math.round(profile.cacheWriteTokens))} cache write`,
    );
  }
  if (profile.outputTokens >= 1) {
    parts.push(`${formatCount(Math.round(profile.outputTokens))} out`);
  }
  return parts;
}

function priceCell(
  applicable: boolean,
  value: number | null,
  columnMax: number,
): RelationalMatrixCell {
  if (!applicable) {
    return {
      content: "—",
      numericValue: null,
      exportText: "",
      className: emptyCell,
    };
  }
  if (value == null) {
    return {
      content: "unpriced",
      numericValue: null,
      exportText: "unpriced",
      className: "text-muted-foreground",
    };
  }
  const compact = formatCompactAiCost(value);
  const exact = formatAiCost(value);
  const content =
    compact !== exact ? (
      <CurrencyTooltip
        label={`Exact: ${exact}`}
        details={`Exact: ${exact}`}
        className="cursor-help underline decoration-current/35 decoration-dotted underline-offset-2"
      >
        {compact}
      </CurrencyTooltip>
    ) : (
      compact
    );
  return {
    content,
    numericValue: value,
    exportText: exact,
    heatBucket: value > 0 && columnMax > 0 ? heatBucket(value, columnMax) : 0,
  };
}

function ModelComparisonMatrix({
  data,
  runBenchmarks,
  hasDecisions,
}: {
  data: ModelRow[];
  runBenchmarks: readonly AiRunUsageBenchmarkRow[];
  hasDecisions: boolean;
}) {
  const columns = useMemo<RelationalMatrixColumn<PricingColumnSpec>[]>(() => {
    const defs: RelationalMatrixColumn<PricingColumnSpec>[] = [
      {
        key: "inputPerMillion",
        groupKey: "rates",
        exportLabel: "Input / 1M",
        headerClassName: COMPACT_COL_HEADER,
        data: { kind: "rate", field: "inputPerMillion", label: "Input" },
      },
      {
        key: "outputPerMillion",
        groupKey: "rates",
        exportLabel: "Output / 1M",
        headerClassName: COMPACT_COL_HEADER,
        data: { kind: "rate", field: "outputPerMillion", label: "Output" },
      },
      {
        key: "estPer1kDecisions",
        groupKey: "estimated",
        exportLabel: "Est. / 1k decisions",
        headerClassName: COMPACT_COL_HEADER,
        data: { kind: "estDecisions", label: "1k decisions" },
      },
    ];
    for (const bench of runBenchmarks) {
      const label = RUN_PURPOSE_LABEL[bench.purpose];
      defs.push({
        key: `estRun:${bench.purpose}`,
        groupKey: "estimated",
        exportLabel: `Est. / ${label}`,
        headerClassName: COMPACT_COL_HEADER,
        data: { kind: "estRun", purpose: bench.purpose, label },
      });
    }
    defs.push(
      {
        key: "calls",
        groupKey: "measured",
        exportLabel: "Calls",
        headerClassName: COMPACT_COL_HEADER,
        data: { kind: "calls", label: "Calls" },
      },
      {
        key: "standard",
        groupKey: "measured",
        exportLabel: "Standard / 1k",
        headerClassName: COMPACT_COL_HEADER,
        data: { kind: "measured", field: "standard", label: "Std / 1k" },
      },
      {
        key: "charged",
        groupKey: "measured",
        exportLabel: "Charged / 1k",
        headerClassName: COMPACT_COL_HEADER,
        data: { kind: "measured", field: "charged", label: "Chg / 1k" },
      },
    );
    return defs;
  }, [runBenchmarks]);

  const columnMax = useMemo(() => {
    const maxByKey = new Map<string, number>();
    const bump = (key: string, value: number | null | undefined) => {
      if (value != null && Number.isFinite(value) && value > 0) {
        const prev = maxByKey.get(key) ?? 0;
        if (value > prev) maxByKey.set(key, value);
      }
    };
    for (const row of data) {
      bump("inputPerMillion", row.inputPerMillion);
      bump("outputPerMillion", row.outputPerMillion);
      if (hasDecisions && (row.role === "decision" || row.role === "chat")) {
        bump("estPer1kDecisions", row.estPer1kDecisions);
      }
      if (row.role === "chat") {
        for (const bench of runBenchmarks) {
          bump(`estRun:${bench.purpose}`, row.estByRunPurpose[bench.purpose]);
        }
      }
      if (row.calls > 0) {
        bump("standard", row.standard);
        bump("charged", row.charged);
      }
    }
    return maxByKey;
  }, [data, hasDecisions, runBenchmarks]);

  const rows = useMemo<FlattenedMatrixRow<ModelRow>[]>(
    () =>
      data.map((row) => ({
        id: `${row.provider}/${row.model}`,
        depth: 0,
        hasChildren: false,
        expanded: false,
        matched: true,
        childCount: 0,
        data: row,
      })),
    [data],
  );

  const trailingColumns = useMemo<RelationalMatrixTrailingColumn<ModelRow>[]>(
    () => [
      {
        key: "total",
        header: "Charged total",
        align: "right",
        cellClassName: "font-mono text-2xs tabular-nums whitespace-nowrap",
        exportValue: ({ data: row }) => row.total ?? "",
        cell: ({ data: row }) =>
          row.total ? row.total : <span className={emptyCell}>—</span>,
      },
      {
        key: "pricingSource",
        header: "Rate source",
        align: "left",
        cellClassName: "text-2xs text-muted-foreground whitespace-nowrap",
        exportValue: ({ data: row }) =>
          row.pricingSource ? sources[row.pricingSource] : "",
        cell: ({ data: row }) =>
          row.pricingSource ? (
            sources[row.pricingSource]
          ) : (
            <span className={emptyCell}>—</span>
          ),
      },
    ],
    [],
  );

  return (
    <RelationalMatrix
      cornerLabel="Model"
      rows={rows}
      columns={columns}
      trailingColumns={trailingColumns}
      rowIndent={false}
      surface="card"
      density="compact"
      columnHeaderLayout="horizontal"
      hideValueMode
      className="[--rm-row-w:12.5rem] sm:[--rm-row-w:15rem]"
      caption="AI model prices and measured costs"
      emptyMessage="No models configured"
      getRowExportLabel={({ data: row }) => `${row.model} (${row.provider})`}
      renderRowHeader={({ data: row }) => {
        const providerRole = [
          row.provider,
          roles[row.role],
          ...row.chatTiers,
        ].join(" · ");
        const ProviderIcon = providerIcons[row.provider];
        return (
          <div className="flex min-w-0 items-center gap-2">
            {ProviderIcon ? (
              <ProviderIcon
                aria-hidden="true"
                className="size-3.5 shrink-0 text-muted-foreground"
              />
            ) : null}
            <div className="min-w-0">
              <div
                className="truncate font-medium text-foreground"
                title={row.model}
              >
                {row.model}
              </div>
              <div
                className="truncate text-2xs text-muted-foreground"
                title={providerRole}
              >
                {providerRole}
              </div>
            </div>
          </div>
        );
      }}
      renderGroupHeader={(groupKey) =>
        GROUP_LABELS[groupKey as MatrixGroup] ?? groupKey
      }
      renderColumnHeader={(column) => {
        const spec = column.data;
        if (spec.kind === "estDecisions") {
          return (
            <span className="inline-flex items-center gap-1">
              <AiIcon
                aria-hidden="true"
                className="size-3 shrink-0 opacity-75"
              />
              <span>{spec.label}</span>
            </span>
          );
        }
        if (spec.kind === "estRun") {
          const PurposeIcon = RUN_PURPOSE_ICONS[spec.purpose];
          return (
            <span className="inline-flex items-center gap-1">
              <PurposeIcon
                aria-hidden="true"
                className="size-3 shrink-0 opacity-75"
              />
              <span>{spec.label}</span>
            </span>
          );
        }
        return spec.label;
      }}
      getCell={({ data: row }, column) => {
        const max = columnMax.get(column.key) ?? 0;
        const spec = column.data;
        switch (spec.kind) {
          case "rate":
            return priceCell(true, row[spec.field], max);
          case "estDecisions":
            return priceCell(
              hasDecisions && (row.role === "decision" || row.role === "chat"),
              row.estPer1kDecisions,
              max,
            );
          case "estRun":
            return priceCell(
              row.role === "chat",
              row.estByRunPurpose[spec.purpose] ?? null,
              max,
            );
          case "calls":
            return row.calls > 0
              ? {
                  content: formatCount(row.calls),
                  numericValue: row.calls,
                  exportText: String(row.calls),
                }
              : {
                  content: "No usage",
                  numericValue: 0,
                  exportText: "0",
                  className: "font-sans text-2xs text-muted-foreground",
                };
          case "measured":
            return priceCell(row.calls > 0, row[spec.field], max);
        }
      }}
    />
  );
}

function ModelComparison({ days }: { days: number }) {
  const [catalog, summary, benchmarks] = useSuspenseQueries({
    queries: [
      ai.modelPricing.queryOptions({}),
      ai.usageSummary.queryOptions({ days }),
      ai.runUsageBenchmarks.queryOptions({ days }),
    ],
  });
  const [operation, setOperation] = useState("");
  const choices = useMemo(
    () => [
      { label: "All operations", value: "" },
      ...[...new Set(summary.data.items.map((row) => row.operation))]
        .sort()
        .map((value) => ({ value, label: value })),
    ],
    [summary.data.items],
  );
  const decisions = useMemo(
    () => decisionBaseline(catalog.data.items, summary.data.items, operation),
    [catalog.data.items, summary.data.items, operation],
  );
  const data = useMemo(
    () =>
      modelCosts(
        catalog.data.items,
        summary.data.items,
        operation,
        benchmarks.data.items,
        decisions,
      ),
    [
      catalog.data.items,
      summary.data.items,
      operation,
      benchmarks.data.items,
      decisions,
    ],
  );
  return (
    <Stack gap="sm">
      <Row align="center" justify="between" wrap gap="sm">
        <Picker
          label="Operation"
          options={choices}
          value={operation}
          onValueChange={(next) => setOperation(next ?? "")}
          className="w-full max-w-sm"
        />
        <div
          aria-label="Price heat scale: shaded per column from lower to higher"
          className="flex items-center gap-1.5 text-2xs text-muted-foreground"
        >
          <span>Lower</span>
          <span aria-hidden="true" className="inline-flex items-center gap-0.5">
            {HEAT_LEGEND_BUCKETS.map((bucket) => (
              <span
                key={bucket}
                className={cn(
                  "inline-block size-3 rounded-xs border border-hairline-soft",
                  HEAT_CLASSES[bucket],
                )}
              />
            ))}
          </span>
          <span>Higher · per column</span>
        </div>
      </Row>
      {!catalog.data.catalogAvailable ? (
        <output className="text-sm">
          The live price catalog is unavailable. Missing rates are marked
          unpriced.
        </output>
      ) : null}
      <ModelComparisonMatrix
        data={data}
        runBenchmarks={benchmarks.data.items}
        hasDecisions={decisions !== null}
      />
      {decisions ? (
        <p className="text-xs text-muted-foreground">
          Est. / 1k decisions
          {decisions.operation ? ` (${decisions.operation})` : ""} · avg of{" "}
          {formatCount(decisions.calls)} calls ·{" "}
          {tokenSummaryParts({
            inputTokens: decisions.avgInputTokens,
            outputTokens: decisions.avgOutputTokens,
            cacheReadTokens: decisions.avgCacheReadTokens,
            cacheWriteTokens: decisions.avgCacheWriteTokens,
          }).join(" · ")}
        </p>
      ) : null}
      {benchmarks.data.items.map((bench) => (
        <p key={bench.purpose} className="text-xs text-muted-foreground">
          Est. / {RUN_PURPOSE_LABEL[bench.purpose]} · avg of{" "}
          {formatCount(bench.runs)} runs (
          {formatDecimal(bench.calls / bench.runs, 1)} calls/run ·{" "}
          {tokenSummaryParts({
            inputTokens: bench.inputTokens / bench.runs,
            outputTokens: bench.outputTokens / bench.runs,
            cacheReadTokens: bench.cacheReadTokens / bench.runs,
            cacheWriteTokens: bench.cacheWriteTokens / bench.runs,
          }).join(" · ")}
          )
        </p>
      ))}
      {data.flatMap(({ model, tiers }) =>
        tiers.map((tier) => (
          <p
            key={model + ":" + tier.inputTokensAbove}
            className="text-xs text-muted-foreground"
          >
            {model} above {formatCount(tier.inputTokensAbove)} input tokens ·{" "}
            {formatAiCost(tier.inputPerMillion)} input / 1M ·{" "}
            {formatAiCost(tier.outputPerMillion)} output / 1M
          </p>
        )),
      )}
    </Stack>
  );
}

export function AiModelsPage() {
  const [days, setDays] = useState(AI_USAGE_DEFAULT_DAYS);
  return (
    <Stack gap="md">
      <Row align="center" wrap gap="sm">
        <h2 className="text-sm font-medium">Model pricing</h2>
        <Picker
          mode="segmented"
          label="Usage window"
          options={USAGE_WINDOW_OPTIONS}
          value={String(days)}
          onValueChange={(next) => {
            if (next) setDays(Number(next));
          }}
        />
      </Row>
      <p className="text-sm text-muted-foreground">
        Rates are USD per million tokens. Estimated columns extrapolate standard
        list rates over measured average token shapes from the selected window
        (per-run averages reflect retained runs). Hover any rounded figure for
        full precision. Failed calls without usage are excluded.
      </p>
      <QuerySection
        key={days}
        title="Model pricing"
        fallback={
          <RecordList
            aria-label="Loading model pricing"
            state={{ status: "pending", rows: 6 }}
          />
        }
      >
        <ModelComparison days={days} />
      </QuerySection>
    </Stack>
  );
}
