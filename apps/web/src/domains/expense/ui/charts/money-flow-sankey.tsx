import type {
  ExpenseFlowSankeyInput,
  ExpenseFlowSankeyNode,
  ExpenseFlowSankeyOut,
} from "@cubby/schemas/project";
import { useQuery } from "@tanstack/react-query";
import type { EChartsCoreOption } from "echarts/core";
import { useEffect, useMemo, useState } from "react";

import { expense } from "~/integrations/tanstack-query/generated/domains/expense.gen";
import {
  escapeTooltipHtml,
  orchardBaseOption,
  resolvePartyColorVar,
  useChartTokens,
} from "~/lib/chart-theme";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCompactCurrency, formatCurrency } from "~/lib/number-format";
import { ChartCard, ChartRows } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { FlowIcon } from "~/ui/icons/flow.gen";
import { Disclosure } from "~/ui/surfaces/disclosure";

import {
  SuggestedCategoriesNote,
  suggestedSpendText,
} from "../suggested-spend";

const COLUMN_COLOR = {
  funder: "var(--chart-6)",
  project: "var(--chart-1)",
  spendingCategory: "var(--chart-3)",
} satisfies Record<ExpenseFlowSankeyNode["column"], string>;

/** Unresolved gap buckets stay hatched neutral; folded "other" stays quiet remainder. */
const GAP_BUCKETS = new Set([
  "funder:unknown",
  "project:none",
  "spendingCategory:uncategorized",
  "spendingCategory:unclassified",
]);

const REMAINDER_BUCKETS = new Set(["project:other", "spendingCategory:other"]);

function useIsNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia("(max-width: 639px)");
    setNarrow(mql.matches);
    const onChange = (event: MediaQueryListEvent) => setNarrow(event.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return narrow;
}

const pathLabel = (
  path: ExpenseFlowSankeyOut["nonPositivePaths"][number],
  labels: ReadonlyMap<string, string>,
) =>
  [path.funder, path.project, path.category]
    .map((id) => labels.get(id) ?? id)
    .join(" → ");

/**
 * Historical funder → project → root Spending Category flow. Server paths
 * are net; only positive ones draw, so the non-positive remainder is folded
 * into a Disclosure footer to keep the total honest without visual clutter.
 */
export function MoneyFlowSankey({
  filters,
  onOpenLedger,
}: {
  filters: ExpenseFlowSankeyInput;
  onOpenLedger?: (filter: Record<string, string>) => void;
}) {
  const hydrated = useHydrated();
  const isNarrow = useIsNarrowViewport();
  const tokens = useChartTokens();
  const isBeneficiary = filters.attributionRole === "beneficiary";
  const partyPlural = isBeneficiary ? "beneficiaries" : "funders";
  const partyColumnLabel = isBeneficiary ? "Beneficiary" : "Funder";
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

    // Use the canonical LedgerParty palette so Household anchors on Cobalt
    // and members match every Finance & Plot view regardless of link order.
    const linkedMemberFunders = data.nodes
      .filter(
        (node) =>
          linked.has(node.id) &&
          node.column === "funder" &&
          !GAP_BUCKETS.has(node.id) &&
          node.label.toLowerCase() !== "household",
      )
      .sort((a, b) => a.label.localeCompare(b.label));
    const memberIndexById = new Map(
      linkedMemberFunders.map((node, index) => [node.id, index]),
    );
    const nodeColorCss = new Map<string, string>();
    for (const node of data.nodes) {
      if (!linked.has(node.id)) continue;
      if (GAP_BUCKETS.has(node.id)) {
        nodeColorCss.set(node.id, resolvePartyColorVar("unattributed", 0));
      } else if (REMAINDER_BUCKETS.has(node.id)) {
        nodeColorCss.set(node.id, "var(--chart-remainder)");
      } else if (node.column === "funder") {
        // ExpenseFlowSankeyNode omits party kind; Household anchors on Cobalt by label.
        const isHousehold = node.label.toLowerCase() === "household";
        nodeColorCss.set(
          node.id,
          resolvePartyColorVar(
            isHousehold ? "household" : "member",
            memberIndexById.get(node.id) ?? 0,
          ),
        );
      } else {
        nodeColorCss.set(node.id, COLUMN_COLOR[node.column]);
      }
    }

    const outgoing = new Map<string, number>();
    const incoming = new Map<string, number>();
    for (const link of data.links) {
      outgoing.set(link.source, (outgoing.get(link.source) ?? 0) + link.value);
      incoming.set(link.target, (incoming.get(link.target) ?? 0) + link.value);
    }

    const nodes = data.nodes
      .filter((node) => linked.has(node.id))
      .map((node) => {
        const cssColor = nodeColorCss.get(node.id) ?? COLUMN_COLOR[node.column];
        const isRightCol = node.column === "spendingCategory";
        const nodeTotal = Math.max(
          outgoing.get(node.id) ?? 0,
          incoming.get(node.id) ?? 0,
        );
        const nodeLabel = labels.get(node.id) ?? node.id;
        return {
          name: node.id,
          depth:
            node.column === "funder" ? 0 : node.column === "project" ? 1 : 2,
          itemStyle: {
            color: tokens.resolveColor(cssColor),
            borderWidth: 0,
          },
          label: {
            formatter: () =>
              `${nodeLabel} · ${formatCompactCurrency(nodeTotal)}`,
            position: isRightCol ? ("left" as const) : ("right" as const),
            width: isRightCol ? 196 : 224,
            overflow: "truncate" as const,
            backgroundColor: tokens.card,
            borderRadius: 3,
            padding: [2, 5] as [number, number],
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
            return `${escapeTooltipHtml(src)} → ${escapeTooltipHtml(tgt)} — <strong style="font-family:${tokens.fontMono};font-weight:500;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCurrency(Number(item.data.value ?? item.value ?? 0)))}</strong>`;
          }
          const id = item.data?.name ?? "";
          const suggested = suggestedSpendText(nodeById.get(id)?.suggestedNet);
          return `<strong>${escapeTooltipHtml(labels.get(id) ?? id)}</strong> — <span style="font-family:${tokens.fontMono};font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCurrency(Number(item.value ?? 0)))}</span>${suggested ? `<br>${escapeTooltipHtml(suggested)}` : ""}`;
        },
      },
      series: [
        {
          type: "sankey",
          left: 8,
          right: 8,
          top: 8,
          bottom: 8,
          nodeWidth: 12,
          nodeGap: 14,
          nodeAlign: "justify",
          draggable: false,
          emphasis: { focus: "adjacency" },
          lineStyle: {
            color: "source",
            opacity: 0.32,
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
      nodeColorCss,
      labels,
      option,
      linkFilter: new Map(
        data.links.map((link) => [
          `${link.source}\u0000${link.target}`,
          link.filter,
        ]),
      ),
      summary: `Money flow of ${formatCurrency(data.totals.linked)} from ${partyPlural} through projects to spending categories. Largest flows: ${topLinks.join("; ")}`,
    };
  }, [data, partyPlural, tokens]);

  const labels = view?.labels ?? new Map<string, string>();

  const excludedFooter =
    data && data.nonPositivePaths.length > 0 ? (
      <Disclosure
        summary={`Excluded: ${data.nonPositivePaths.length} non-positive ${data.nonPositivePaths.length === 1 ? "path" : "paths"}`}
        meta={
          <span className="font-mono tabular-nums">
            {formatCurrency(data.totals.nonPositive, 2)}
          </span>
        }
        className="text-xs text-muted-foreground"
      >
        <div className="mt-2">
          <ChartRows
            label="Non-positive money flow paths"
            formatValue={(val) => formatCurrency(val, 2)}
            total={null}
            rows={data.nonPositivePaths.map((path) => ({
              key: `${path.funder}|${path.project}|${path.category}`,
              label: pathLabel(path, labels),
              value: path.net,
              color: "var(--chart-positive)",
            }))}
          />
        </div>
      </Disclosure>
    ) : null;

  return (
    <>
      <Visualization
        state={visualization}
        icon={FlowIcon}
        message="No positive money flow to chart."
        height={420}
      >
        {data && view ? (
          <ChartCard
            key={isNarrow ? "sankey-narrow" : "sankey-wide"}
            title="Money flow"
            meta={
              onOpenLedger
                ? `${partyColumnLabel} → project → spending category · select a linked project or category to open in Ledger`
                : `${partyColumnLabel} → project → spending category · scoped to active attribution filter`
            }
            initialView={isNarrow ? "rows" : "chart"}
            rows={[...data.links]
              .sort((a, b) => b.value - a.value)
              .map(({ filter, ...link }) => ({
                key: `${link.source}\u0000${link.target}`,
                label: `${view.labels.get(link.source) ?? link.source} → ${view.labels.get(link.target) ?? link.target}`,
                value: link.value,
                color:
                  view.nodeColorCss.get(link.source) ??
                  COLUMN_COLOR[
                    view.nodeById.get(link.target)?.column ?? "spendingCategory"
                  ],
                pattern: GAP_BUCKETS.has(link.target)
                  ? ("hatch" as const)
                  : undefined,
                onSelect:
                  filter && onOpenLedger
                    ? () => onOpenLedger(filter)
                    : undefined,
              }))}
            rowsLabel="Money flow paths"
            total={null}
            footer={
              <>
                <SuggestedCategoriesNote
                  categories={data.nodes.map(({ label, suggestedNet }) => ({
                    label,
                    amount: suggestedNet,
                  }))}
                />
                {excludedFooter}
              </>
            }
          >
            <figure aria-label={view.summary} className="space-y-3">
              <figcaption className="sr-only">{view.summary}.</figcaption>
              <div style={{ height: 420 }}>
                <EChart
                  option={view.option}
                  ariaLabel={view.summary}
                  interactive={Boolean(onOpenLedger)}
                  onClick={(event) => {
                    if (!onOpenLedger) return;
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
      {visualization.status === "empty" ? excludedFooter : null}
    </>
  );
}
