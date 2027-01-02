import { useNavigate } from "@tanstack/react-router";
import type { EChartsCoreOption } from "echarts/core";
import { useCallback, useMemo, useState } from "react";

import { useCategoryHierarchy } from "~/domains/product-category/ui/use-category-hierarchy";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useLocationHierarchy } from "~/entity/hooks/use-location-hierarchy";
import {
  escapeTooltipHtml,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCount, formatPercent } from "~/lib/number-format";
import { ChartCard, type ChartRowsDatum } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { branchColors, type RollupNode } from "~/ui/data-ink/rollup-tree";
import { SunburstChart } from "~/ui/data-ink/sunburst-chart";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Grid } from "~/ui/surfaces/grid";

type HierarchyEntity = "location" | "productCategory";

const NODE_INK = "var(--chart-neutral)";

const UNIT = { location: "items", productCategory: "products" } as const;
const SINGULAR = { location: "item", productCategory: "product" } as const;

type HierarchyStateProps = {
  entity: HierarchyEntity;
  height: number;
  children: (data: RollupNode) => React.ReactNode;
};

function HierarchyState(props: HierarchyStateProps) {
  return props.entity === "location" ? (
    <LocationHierarchyState {...props} />
  ) : (
    <CategoryHierarchyState {...props} />
  );
}

function LocationHierarchyState(props: HierarchyStateProps) {
  return <HierarchyResult {...props} {...useLocationHierarchy()} />;
}

function CategoryHierarchyState(props: HierarchyStateProps) {
  return <HierarchyResult {...props} {...useCategoryHierarchy()} />;
}

function HierarchyResult({
  entity,
  height,
  children,
  data,
  isLoading,
  isError,
  error,
  refetch,
}: HierarchyStateProps & {
  data: RollupNode | null;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  refetch: () => void;
}) {
  return (
    <Visualization
      state={visualizationState({
        data: data ?? (isLoading || isError ? undefined : null),
        isLoading,
        error: isError ? error : null,
        empty: !data || data.total === 0,
        onRetry: () => refetch(),
      })}
      message={`No ${UNIT[entity]} to display`}
      height={height}
    >
      {data && children(data)}
    </Visualization>
  );
}

function countNodes(node: RollupNode): number {
  return (
    1 + (node.children?.reduce((sum, child) => sum + countNodes(child), 0) ?? 0)
  );
}

function treeDepth(node: RollupNode): number {
  return 1 + Math.max(0, ...(node.children?.map(treeDepth) ?? []));
}

function HierarchyLinks({
  data,
  entity,
}: {
  data: RollupNode;
  entity: HierarchyEntity;
}) {
  return (
    <li>
      {data.linked ? (
        <EntityRefLink entity={entity} id={data.id} name={data.name} />
      ) : (
        <span>{data.name}</span>
      )}
      {": "}
      <span className="tabular-nums">{formatCount(data.total)}</span>{" "}
      {UNIT[entity]}
      {data.children?.length ? (
        <ul className="pl-3">
          {data.children.map((child) => (
            <HierarchyLinks key={child.id} data={child} entity={entity} />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

interface EChartTreeNode {
  name: string;
  label: string;
  id: string;
  linked: boolean;
  own: number;
  total: number;
  itemStyle: { color: string; borderColor: string; borderWidth: number };
  children?: EChartTreeNode[];
}

function formatShare(
  count: number,
  total: number,
  maximumFractionDigits = 0,
): string {
  if (total <= 0) return "0%";
  const ratio = count / total;
  if (ratio > 0 && ratio < 0.01) return "<1%";
  return formatPercent(ratio, { maximumFractionDigits });
}

function buildHierarchyRows(
  root: RollupNode,
  entity: HierarchyEntity,
  onSelect: (id: string) => void,
  colors?: ReadonlyMap<string, string | null>,
): ChartRowsDatum[] {
  const inkOf = (node: RollupNode) => colors?.get(node.id) ?? NODE_INK;
  const unit = UNIT[entity];
  const rows: ChartRowsDatum[] = [];
  const walk = (node: RollupNode, depth: number) => {
    const label =
      depth > 0
        ? `${"\u2003".repeat(Math.min(depth - 1, 4))}${node.name}`
        : node.name;
    rows.push({
      key: node.id,
      label,
      value: node.total,
      color: inkOf(node),
      detail:
        node.own !== node.total
          ? `${formatCount(node.own)} direct · ${formatShare(node.total, root.total, 1)}`
          : formatShare(node.total, root.total, 1),
      onSelect: node.linked ? () => onSelect(node.id) : undefined,
    });
    const sorted = [...(node.children ?? [])].sort((a, b) => b.total - a.total);
    for (const child of sorted) {
      if (child.total > 0) walk(child, depth + 1);
    }
  };
  for (const child of [...(root.children ?? [])].sort(
    (a, b) => b.total - a.total,
  )) {
    walk(child, 1);
  }
  if (rows.length === 0 && root.total > 0) {
    rows.push({
      key: root.id,
      label: root.name,
      value: root.total,
      color: inkOf(root),
      detail: `100% of ${unit}`,
      onSelect: root.linked ? () => onSelect(root.id) : undefined,
    });
  }
  return rows;
}

function useOpenRecord() {
  const navigate = useNavigate();
  return useCallback(
    (id: string) =>
      void navigate({ to: "/$shortcode", params: { shortcode: id } }),
    [navigate],
  );
}

/** A hierarchy chart in its card, with the exact counts behind a flip. */
function HierarchyCard({
  data,
  entity,
  title,
  meta,
  colors,
  bare,
  children,
}: {
  data: RollupNode;
  entity: HierarchyEntity;
  title: string;
  meta: string;
  colors?: ReadonlyMap<string, string | null>;
  bare?: boolean;
  children: React.ReactNode;
}) {
  const open = useOpenRecord();
  const rows = useMemo(
    () => buildHierarchyRows(data, entity, open, colors),
    [colors, data, entity, open],
  );
  return (
    <ChartCard
      bare={bare}
      title={title}
      meta={meta}
      rows={rows}
      rowsLabel={`${data.name} hierarchy`}
      formatValue={(val) => formatCount(val)}
      total={data.total}
      totalLabel={`Total ${UNIT[entity]}`}
      footer={
        <Disclosure
          summary="Counts and record links"
          className="border-t border-border py-2"
        >
          <ul className="max-h-64 overflow-auto overscroll-contain py-2 text-xs">
            <HierarchyLinks data={data} entity={entity} />
          </ul>
        </Disclosure>
      }
    >
      {children}
    </ChartCard>
  );
}

function TidyTree({ data }: { data: RollupNode }) {
  const entity = "location";
  const tokens = useChartTokens();
  const openNode = useOpenRecord();
  const unit = UNIT[entity];

  const option = useMemo((): EChartsCoreOption => {
    const toTree = (node: RollupNode): EChartTreeNode => ({
      id: node.id,
      label: node.name,
      name: `${node.name} (${formatCount(node.total)})`,
      linked: node.linked,
      own: node.own,
      total: node.total,
      itemStyle: {
        color: node.total ? tokens.resolveColor(NODE_INK) : tokens.background,
        borderColor: tokens.mutedForeground,
        borderWidth: 1.5,
      },
      children: node.children?.map(toTree),
    });

    const base = orchardBaseOption(tokens);
    return {
      ...base,
      tooltip: {
        ...base.tooltip,
        trigger: "item",
        formatter: (params: unknown) => {
          const raw = (
            params as {
              data?: {
                label?: string;
                name?: string;
                own?: number;
                total?: number;
                linked?: boolean;
              };
            }
          )?.data;
          if (!raw?.name) return "";
          const heading = escapeTooltipHtml(raw.label ?? raw.name);
          const total = formatCount(raw.total ?? 0);
          const own = formatCount(raw.own ?? 0);
          const detail =
            raw.own != null && raw.total != null && raw.own !== raw.total
              ? `${total} ${unit} total (${own} direct)`
              : `${total} ${unit}`;
          const hint = raw.linked ? " · Click to open" : "";
          return `<strong>${heading}</strong><br/><span style="font-family:var(--font-mono);font-variant-numeric:tabular-nums;">${escapeTooltipHtml(detail + hint)}</span>`;
        },
      },
      series: [
        {
          type: "tree",
          layout: "orthogonal",
          orient: "LR",
          initialTreeDepth: -1,
          expandAndCollapse: false,
          symbol: "circle",
          symbolSize: 9,
          top: 20,
          bottom: 20,
          left: 24,
          right: 180,
          lineStyle: {
            color: tokens.border,
            width: 1.25,
          },
          label: {
            position: "right",
            verticalAlign: "middle",
            align: "left",
            distance: 8,
            width: 160,
            overflow: "truncate",
            color: tokens.foreground,
            fontFamily: tokens.fontSans,
            fontSize: 12,
          },
          data: [toTree(data)],
        },
      ],
    };
  }, [data, tokens, unit]);

  return (
    <HierarchyCard
      data={data}
      entity={entity}
      title="Tree"
      meta={`Each count includes the ${unit} in every node below it; hollow dots have none. Scroll to explore.`}
    >
      <section
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The scrollable tree canvas has no focusable children and must be reachable by keyboard.
        tabIndex={0}
        aria-label="Location hierarchy tree"
        className="max-h-[600px] overflow-auto overscroll-contain focus-visible:outline-2 focus-visible:outline-ring"
      >
        <div
          style={{
            height: Math.max(360, countNodes(data) * 28),
            minWidth: Math.max(640, treeDepth(data) * 200 + 220),
          }}
        >
          <EChart
            option={option}
            ariaLabel={`${data.name} hierarchy; counts include descendants.`}
            ariaDescription={`Tree of ${formatCount(data.total)} ${unit} across ${formatCount(countNodes(data))} nodes. Counts include descendants; hollow nodes have zero. Click a linked node to open its record, or use the Counts and record links disclosure below for keyboard navigation.`}
            interactive
            onClick={(event) => {
              const raw = event.data as
                | { id?: string; linked?: boolean }
                | undefined;
              if (!raw?.linked || !raw.id) return;
              openNode(raw.id);
            }}
          />
        </div>
      </section>
    </HierarchyCard>
  );
}

/** The compact sunburst in its card. */
function HierarchySunburstCard({
  data,
  entity,
  framed = false,
}: {
  data: RollupNode;
  entity: HierarchyEntity;
  framed?: boolean;
}) {
  const open = useOpenRecord();
  const [focusId, setFocusId] = useState<string>();
  const unit = UNIT[entity];
  const colors = useMemo(() => branchColors(data), [data]);
  return (
    <HierarchyCard
      data={data}
      entity={entity}
      bare={!framed}
      title={framed ? "Sunburst" : `${data.name} breakdown`}
      meta="Pick a branch to zoom in, or an end slice to open it."
      colors={colors}
    >
      <SunburstChart
        root={data}
        focusId={focusId}
        onFocus={setFocusId}
        onOpen={({ id }) => open(id)}
        formatValue={(value) =>
          `${formatCount(value)} ${value === 1 ? SINGULAR[entity] : unit}`
        }
        ownLabel={entity === "location" ? "Held here" : "In this category"}
        compact
      />
    </HierarchyCard>
  );
}

export function HierarchySunburst({ entity }: { entity: HierarchyEntity }) {
  return (
    <HierarchyState entity={entity} height={240}>
      {(data) => <HierarchySunburstCard data={data} entity={entity} />}
    </HierarchyState>
  );
}

/** The location tree beside its sunburst. */
export function LocationHierarchyView() {
  return (
    <Grid cols="pair">
      <HierarchyState entity="location" height={600}>
        {(data) => <TidyTree data={data} />}
      </HierarchyState>
      <HierarchyState entity="location" height={240}>
        {(data) => (
          <HierarchySunburstCard data={data} entity="location" framed />
        )}
      </HierarchyState>
    </Grid>
  );
}
