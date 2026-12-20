import type { AiModelPricingItem, AiUsageSummaryRow } from "@cubby/schemas/ai";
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

export function modelCosts(
  rates: readonly AiModelPricingItem[],
  usage: AiUsageSummaryRow[],
  operation?: string,
) {
  const key = (row: { provider: string; model: string }) =>
    JSON.stringify([row.provider, row.model]);
  const groups = groupBy(
    usage.filter((row) => !operation || row.operation === operation),
    key,
  );
  return rates.map((rate) => {
    const rows = groups[key(rate)] ?? [];
    const totals = usageTotals(rows);
    const calls = totals.calls - totals.failedWithoutUsageCount;
    const standardKnown = rows.every(
      (row) => row.standardComplete !== false && !row.standardUnpricedCount,
    );
    const chargedKnown = rows.every(
      (row) => row.chargedComplete !== false && !row.chargedUnpricedCount,
    );
    return {
      ...rate,
      calls,
      standard:
        calls && standardKnown ? (totals.standardCost * 1000) / calls : null,
      charged:
        calls && chargedKnown ? (totals.chargedCost * 1000) / calls : null,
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
  workers_ai_fallback: "Workers AI list",
} as const;
const helper = createCubbyColumnHelper<ModelRow>();
const columns = createCubbyColumnCollection<ModelRow>((add) => {
  add(
    helper.accessor("model", {
      header: "Model",
      size: 245,
      cell: ({ row }) => (
        <div className="py-1">
          <div className="font-medium break-all whitespace-normal">
            {row.original.model}
          </div>
          <div className="text-xs text-muted-foreground">
            {row.original.provider} · {roles[row.original.role]}
            {row.original.chatTiers.length
              ? " · " + row.original.chatTiers.join(", ")
              : null}
          </div>
        </div>
      ),
    }),
  );
  for (const [key, header] of [
    ["inputPerMillion", "Input / 1M"],
    ["outputPerMillion", "Output / 1M"],
  ] as const)
    add(
      helper.accessor(key, {
        header,
        size: 118,
        meta: { numeric: true },
        cell: ({ getValue, row }) => (
          <>
            {formatAiCost(getValue())}
            {row.original.tiers.map((tier) => (
              <div
                className="text-xs text-muted-foreground"
                key={tier.inputTokensAbove}
              >
                &gt;{formatCount(tier.inputTokensAbove)} ·{" "}
                {formatAiCost(tier[key])}
              </div>
            ))}
          </>
        ),
      }),
    );
  add(
    helper.accessor("calls", {
      header: "Calls",
      size: 110,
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
        size: 138,
        meta: { numeric: true },
        cell: ({ getValue, row }) =>
          row.original.calls ? formatAiCost(getValue()) : "—",
      }),
    );
  add(
    helper.accessor("total", {
      header: "Charged total",
      size: 148,
      enableSorting: false,
      meta: { numeric: true },
      cell: ({ getValue }) => getValue() ?? "—",
    }),
  );
  add(
    helper.accessor("pricingSource", {
      header: "Rate source",
      size: 145,
      cell: ({ row }) =>
        row.original.pricingSource ? sources[row.original.pricingSource] : "—",
    }),
  );
});

function ModelComparison({ days }: { days: number }) {
  const [catalog, summary] = useSuspenseQueries({
    queries: [
      ai.modelPricing.queryOptions({}),
      ai.usageSummary.queryOptions({ days }),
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
  const data = useMemo(
    () => modelCosts(catalog.data.items, summary.data.items, operation),
    [catalog.data.items, summary.data.items, operation],
  );
  const table = useUsageTable({
    data,
    columns,
    getRowId: (row) => row.provider + "/" + row.model,
    enableSorting: true,
  });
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
      <RTable
        table={table}
        ariaLabel="AI model prices and measured costs"
        embedded
        withoutImages="Rows are model rates."
        emptyState="No models configured"
      />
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
        Rates are USD per million tokens. Compare the same operation to see cost
        per 1,000 calls before and after credits. Failed calls without usage are
        excluded.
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
