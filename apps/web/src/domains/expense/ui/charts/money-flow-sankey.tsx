import type {
  ExpenseFilters,
  ExpenseFlowSankeyNode,
  ExpenseFlowSankeyOut,
} from "@cubby/schemas/project";
import { useQuery } from "@tanstack/react-query";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo } from "react";

import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import {
  escapeTooltipHtml,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCurrency } from "~/lib/number-format";
import { ChartCard } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { FlowIcon } from "~/ui/icons/flow.gen";

const COLUMN_COLOR = {
  funder: "var(--chart-6)",
  project: "var(--chart-1)",
  spendingCategory: "var(--chart-3)",
} satisfies Record<ExpenseFlowSankeyNode["column"], string>;

/** Grouped and unresolved buckets stay quiet beside named ones. */
const QUIET_BUCKETS = new Set([
  "funder:unknown",
  "project:none",
  "project:other",
  "spendingCategory:other",
  "spendingCategory:uncategorized",
  "spendingCategory:unclassified",
]);

const pathLabel = (
  path: ExpenseFlowSankeyOut["nonPositivePaths"][number],
  labels: ReadonlyMap<string, string>,
) =>
  [path.funder, path.project, path.category]
    .map((id) => labels.get(id) ?? id)
    .join(" → ");

/**
 * Historical funder → project → root Spending Category flow. Server paths
 * are net; only positive ones draw, so the non-positive remainder is listed
 * under the chart to keep the total honest.
 */
export function MoneyFlowSankey({
  filters,
  onOpenLedger,
}: {
  filters: ExpenseFilters;
  onOpenLedger: (filter: Record<string, string>) => void;
}) {
  const hydrated = useHydrated();
  const tokens = useChartTokens();
  const query = useQuery(expense.flowSankey.queryOptions(filters));
  const data = hydrated ? query.data : undefined;
  const visualization = visualizationState({
    data,
    isLoading: !hydrated || query.isLoading,
    error: hydrated ? query.error : null,
    empty: (data?.links.length ?? 0) === 0,
    onRetry: () => void query.refetch(),
  });

  const view = useMemo(() => {
    if (!data) return null;
    const linked = new Set(
      data.links.flatMap((link) => [link.source, link.target]),
    );
    const nodeById = new Map(data.nodes.map((node) => [node.id, node]));
    const names = new Map(data.nodes.map((node) => [node.id, node.label]));
    const labels = new Map(
      data.nodes.map((node) => [
        node.id,
        node.emoji ? `${node.emoji} ${node.label}` : node.label,
      ]),
    );
    const topLinks = [...data.links]
      .filter((link) => link.source.startsWith("project:"))
      .sort((a, b) => b.value - a.value)
      .slice(0, 5)
      .map(
        (link) =>
          `${names.get(link.source)} to ${names.get(link.target)} ${formatCurrency(link.value)}`,
      );

    const nodes = data.nodes
      .filter((node) => linked.has(node.id))
      .map((node) => {
        const cssColor = QUIET_BUCKETS.has(node.id)
          ? "var(--chart-neutral)"
          : COLUMN_COLOR[node.column];
        return {
          name: node.id,
          depth:
            node.column === "funder" ? 0 : node.column === "project" ? 1 : 2,
          itemStyle: {
            color: tokens.resolveColor(cssColor),
            borderWidth: 0,
          },
          label: {
            formatter: () => labels.get(node.id) ?? node.id,
            position:
              node.column === "funder"
                ? ("left" as const)
                : node.column === "spendingCategory"
                  ? ("right" as const)
                  : ("right" as const),
          },
        };
      });

    const links = data.links.map(({ source, target, value }) => ({
      source,
      target,
      value,
    }));

    const option: EChartsCoreOption = {
      ...orchardBaseOption(tokens),
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "item",
        formatter: (params: unknown) => {
          const item = params as {
            dataType?: string;
            data?: {
              source?: string;
              target?: string;
              name?: string;
              value?: number;
            };
            value?: number;
          };
          if (
            item.dataType === "edge" &&
            item.data?.source &&
            item.data.target
          ) {
            const src = labels.get(item.data.source) ?? item.data.source;
            const tgt = labels.get(item.data.target) ?? item.data.target;
            return `${escapeTooltipHtml(src)} → ${escapeTooltipHtml(tgt)} — <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCurrency(Number(item.data.value ?? item.value ?? 0)))}</strong>`;
          }
          const id = item.data?.name ?? "";
          return `<strong>${escapeTooltipHtml(labels.get(id) ?? id)}</strong> — <span style="font-family:var(--font-mono);font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCurrency(Number(item.value ?? 0)))}</span>`;
        },
      },
      series: [
        {
          type: "sankey",
          left: 148,
          right: 160,
          top: 8,
          bottom: 8,
          nodeWidth: 12,
          nodeGap: 14,
          nodeAlign: "justify",
          draggable: false,
          emphasis: { focus: "adjacency" },
          lineStyle: {
            color: "source",
            opacity: 0.3,
            curveness: 0.5,
          },
          label: {
            color: tokens.foreground,
            fontFamily: tokens.fontSans,
            fontSize: 11,
          },
          data: nodes,
          links,
        },
      ],
    };

    return {
      nodeById,
      labels,
      option,
      linkFilter: new Map(
        data.links.map((link) => [
          `${link.source}\u0000${link.target}`,
          link.filter,
        ]),
      ),
      summary: `Money flow of ${formatCurrency(data.totals.linked)} from funders through projects to spending categories. Largest flows: ${topLinks.join("; ")}`,
    };
  }, [data, tokens]);

  const labels = view?.labels ?? new Map<string, string>();

  return (
    <div className="space-y-3">
      <Visualization
        state={visualization}
        icon={FlowIcon}
        message="No positive money flow to chart."
        height={420}
      >
        {data && view ? (
          <ChartCard
            rows={[...data.links]
              .sort((a, b) => b.value - a.value)
              .map(({ filter, ...link }) => ({
                key: `${link.source}\u0000${link.target}`,
                label: `${view.labels.get(link.source) ?? link.source} → ${view.labels.get(link.target) ?? link.target}`,
                value: link.value,
                color: QUIET_BUCKETS.has(link.target)
                  ? "var(--chart-neutral)"
                  : COLUMN_COLOR[
                      view.nodeById.get(link.target)?.column ??
                        "spendingCategory"
                    ],
                pattern: QUIET_BUCKETS.has(link.target)
                  ? ("hatch" as const)
                  : undefined,
                onSelect: filter ? () => onOpenLedger(filter) : undefined,
              }))}
            rowsLabel="Money flow paths"
            total={null}
          >
            <figure aria-label={view.summary} className="space-y-3">
              <figcaption className="sr-only">{view.summary}.</figcaption>
              <div style={{ height: 420 }}>
                <EChart
                  option={view.option}
                  ariaLabel={view.summary}
                  interactive
                  onClick={(event) => {
                    const raw = event.data as
                      | { source?: string; target?: string; name?: string }
                      | undefined;
                    if (
                      event.dataType === "edge" &&
                      raw?.source &&
                      raw.target
                    ) {
                      const filter = view.linkFilter.get(
                        `${raw.source}\u0000${raw.target}`,
                      );
                      if (filter) onOpenLedger(filter);
                    } else if (raw?.name) {
                      const filter = view.nodeById.get(raw.name)?.filter;
                      if (filter) onOpenLedger(filter);
                    }
                  }}
                />
              </div>
            </figure>
          </ChartCard>
        ) : null}
      </Visualization>
      {data && data.nonPositivePaths.length > 0 ? (
        <div className="text-xs text-muted-foreground">
          <p>
            Not drawn: paths netting to zero or below, totalling{" "}
            {formatCurrency(data.totals.nonPositive, 2)}.
          </p>
          <ul className="mt-1 space-y-0.5 tabular-nums">
            {data.nonPositivePaths.map((path) => (
              <li key={`${path.funder}|${path.project}|${path.category}`}>
                {pathLabel(path, labels)} · {formatCurrency(path.net, 2)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
