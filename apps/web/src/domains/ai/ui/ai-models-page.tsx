import type {
  AiModelPricingItem,
  AiRunUsageBenchmarkRow,
  AiUsageSummaryRow,
} from "@cubby/schemas/ai";
import { RUN_PURPOSE_LABEL, type RunPurpose } from "@cubby/schemas/run-fields";
import { useSuspenseQueries } from "@tanstack/react-query";
import { groupBy } from "es-toolkit";
import { useMemo, useState } from "react";

import { AI_USAGE_DEFAULT_DAYS } from "~/domains/system/ui/infra-search";
import RTable from "~/entity/table/table";
import { ai } from "~/integrations/tanstack-query/generated/domains/ai.gen";
import {
  formatAiCost,
  formatAiCostSubtotal,
  formatCount,
  formatDecimal,
} from "~/lib/number-format";
import {
  createCubbyColumnCollection,
  createCubbyColumnHelper,
} from "~/ui/data-ink/table/table-features";
import { RecordList } from "~/ui/domain/record-list";
import { Picker } from "~/ui/forms/picker";
import { QuerySection } from "~/ui/primitives/query-section";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  usageTotals,
  useUsageTable,
  USAGE_WINDOW_OPTIONS,
} from "./ai-usage-page";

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
) {
  const groups = groupBy(
    usage.filter((row) => !operation || row.operation === operation),
    modelKey,
  );
  const decisions = decisionBaseline(rates, usage, operation);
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

function buildColumns(
  runBenchmarks: readonly AiRunUsageBenchmarkRow[],
  hasDecisions: boolean,
) {
  const helper = createCubbyColumnHelper<ModelRow>();
  return createCubbyColumnCollection<ModelRow>((add) => {
    add(
      helper.accessor("model", {
        header: "Model",
        size: 225,
        meta: { entityColumnRole: "identity" },
        cell: ({ getValue }) => (
          <span className="font-medium">{getValue()}</span>
        ),
      }),
    );
    add(
      helper.accessor(
        (row) => [row.provider, roles[row.role], ...row.chatTiers].join(" · "),
        {
          id: "providerRole",
          header: "Provider · Role",
          size: 200,
        },
      ),
    );
    for (const [key, header] of [
      ["inputPerMillion", "Input / 1M"],
      ["outputPerMillion", "Output / 1M"],
    ] as const)
      add(
        helper.accessor(key, {
          header,
          size: 108,
          meta: { numeric: true },
          cell: ({ getValue }) => formatAiCost(getValue()),
        }),
      );
    add(
      helper.accessor("estPer1kDecisions", {
        header: "Est. / 1k decisions",
        size: 152,
        meta: { numeric: true },
        cell: ({ getValue, row }) =>
          hasDecisions &&
          (row.original.role === "decision" || row.original.role === "chat")
            ? formatAiCost(getValue())
            : "—",
      }),
    );
    for (const bench of runBenchmarks) {
      const label = RUN_PURPOSE_LABEL[bench.purpose];
      add(
        helper.accessor((row) => row.estByRunPurpose[bench.purpose] ?? null, {
          id: `estRun:${bench.purpose}`,
          header: `Est. / ${label}`,
          size: 152,
          meta: { numeric: true },
          cell: ({ getValue, row }) =>
            row.original.role === "chat" ? formatAiCost(getValue()) : "—",
        }),
      );
    }
    add(
      helper.accessor("calls", {
        header: "Calls",
        size: 102,
        meta: { numeric: true },
        cell: ({ getValue }) =>
          getValue() ? formatCount(getValue()) : "No usage",
      }),
    );
    for (const [key, header] of [
      ["standard", "Standard / 1k"],
      ["charged", "Charged / 1k"],
    ] as const)
      add(
        helper.accessor(key, {
          header,
          size: 130,
          meta: { numeric: true },
          cell: ({ getValue, row }) =>
            row.original.calls ? formatAiCost(getValue()) : "—",
        }),
      );
    add(
      helper.accessor("total", {
        header: "Charged total",
        size: 142,
        enableSorting: false,
        meta: { numeric: true },
        cell: ({ getValue }) => getValue() ?? "—",
      }),
    );
    add(
      helper.accessor("pricingSource", {
        header: "Rate source",
        size: 132,
        cell: ({ row }) =>
          row.original.pricingSource
            ? sources[row.original.pricingSource]
            : "—",
      }),
    );
  });
}

function ModelComparisonTable({
  data,
  runBenchmarks,
  hasDecisions,
}: {
  data: ModelRow[];
  runBenchmarks: readonly AiRunUsageBenchmarkRow[];
  hasDecisions: boolean;
}) {
  const columns = useMemo(
    () => buildColumns(runBenchmarks, hasDecisions),
    [runBenchmarks, hasDecisions],
  );
  const table = useUsageTable({
    data,
    columns,
    getRowId: (row) => row.provider + "/" + row.model,
    enableSorting: true,
  });
  return (
    <RTable
      table={table}
      ariaLabel="AI model prices and measured costs"
      embedded
      showColumnMenu
      withoutImages="Rows are model rates."
      emptyState="No models configured"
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
      ),
    [catalog.data.items, summary.data.items, operation, benchmarks.data.items],
  );
  const tableKey = benchmarks.data.items.map((item) => item.purpose).join(",");
  return (
    <Stack gap="sm">
      <Picker
        label="Operation"
        options={choices}
        value={operation}
        onValueChange={(next) => setOperation(next ?? "")}
        className="w-full max-w-sm"
      />
      {!catalog.data.catalogAvailable ? (
        <output className="text-sm">
          The live price catalog is unavailable. Missing rates are marked
          unpriced.
        </output>
      ) : null}
      <ModelComparisonTable
        key={tableKey}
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
        (per-run averages reflect retained runs). Compare the same operation to
        see measured cost per 1,000 calls before and after credits. Failed calls
        without usage are excluded.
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
