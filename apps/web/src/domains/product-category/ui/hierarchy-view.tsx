import { useNavigate } from "@tanstack/react-router";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo, useState } from "react";

import {
  CATEGORY_HIERARCHY_ROOT_ID,
  type CategoryHierarchyNode,
} from "~/domains/product-category/ui/category-tree";
import {
  categoryNodeColor,
  useCategoryHierarchy,
} from "~/domains/product-category/ui/use-category-hierarchy";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  type LocationHierarchyNode,
  useLocationHierarchy,
} from "~/entity/hooks/use-location-hierarchy";
import {
  CHART_PALETTE_VARS,
  escapeTooltipHtml,
  orchardBaseOption,
  useChartTokens,
} from "~/lib/chart-theme";
import { formatCount, formatPercent } from "~/lib/number-format";
import {
  ChartCard,
  ChartSwatch,
  type ChartRowsDatum,
} from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { Button } from "~/ui/primitives/button";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Grid } from "~/ui/surfaces/grid";

export type HierarchyEntity = "location" | "productCategory";

const NEUTRAL_INK = "var(--chart-neutral)";

/** One node of any parent-linked entity's rolled-up count tree. */
interface HierarchyNode {
  id: string;
  name: string;
  /** False for a synthetic root that names no real record. */
  linked: boolean;
  /** Items held directly by this node. */
  own: number;
  /** Items held by this node and every descendant. */
  total: number;
  /** Declared ink (a category's feature); depth-ramped when absent. */
  color: string | null;
  children?: HierarchyNode[];
}

function declaredCategoryColor(node: CategoryHierarchyNode): string | null {
  if (node.id === CATEGORY_HIERARCHY_ROOT_ID) return null;
  const color = categoryNodeColor(node);
  return color === NEUTRAL_INK ? null : color;
}

const fromCategory = (node: CategoryHierarchyNode): HierarchyNode => ({
  id: node.id,
  name: node.name,
  linked: node.id !== CATEGORY_HIERARCHY_ROOT_ID,
  own: node.directCount,
  total: node.totalCount,
  color: declaredCategoryColor(node),
  children: node.children?.map(fromCategory),
});

const fromLocation = (node: LocationHierarchyNode): HierarchyNode => ({
  id: node.id,
  name: node.name,
  linked: true,
  own: node.directCount,
  total: node.totalCount,
  color: null,
  children: node.children?.map(fromLocation),
});

const UNIT = { location: "items", productCategory: "products" } as const;

type HierarchyStateProps = {
  entity: HierarchyEntity;
  height: number;
  children: (data: HierarchyNode) => React.ReactNode;
};

function HierarchyState(props: HierarchyStateProps) {
  return props.entity === "location" ? (
    <LocationHierarchyState {...props} />
  ) : (
    <CategoryHierarchyState {...props} />
  );
}

function LocationHierarchyState(props: HierarchyStateProps) {
  const query = useLocationHierarchy({ valuationMode: "itemCount" });
  const data = useMemo(
    () => (query.data ? fromLocation(query.data) : null),
    [query.data],
  );
  return <HierarchyResult {...props} {...query} data={data} />;
}

function CategoryHierarchyState(props: HierarchyStateProps) {
  const query = useCategoryHierarchy();
  const data = useMemo(
    () => (query.data ? fromCategory(query.data) : null),
    [query.data],
  );
  return <HierarchyResult {...props} {...query} data={data} />;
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
  data: HierarchyNode | null;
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

const hierarchyColor = (node: HierarchyNode) => node.color ?? NEUTRAL_INK;

function branchingLevel(root: HierarchyNode): HierarchyNode {
  let node = root;
  while (node.children?.length === 1 && node.children[0])
    node = node.children[0];
  return node;
}

function withBranchHues(root: HierarchyNode): {
  data: HierarchyNode;
  branches: HierarchyNode[];
} {
  const level = branchingLevel(root);
  const ranked = [...(level.children ?? [])].sort((a, b) => b.total - a.total);
  const hues = new Map(
    ranked.map((child, index) => [
      child.id,
      CHART_PALETTE_VARS[index % CHART_PALETTE_VARS.length],
    ]),
  );
  const paint = (
    node: HierarchyNode,
    inherited: string | null,
  ): HierarchyNode => {
    const color = node.color ?? hues.get(node.id) ?? inherited;
    return {
      ...node,
      color,
      children: node.children?.map((child) => paint(child, color)),
    };
  };
  const data = paint(root, null);
  const painted = new Map<string, HierarchyNode>();
  const collect = (node: HierarchyNode) => {
    if (hues.has(node.id)) painted.set(node.id, node);
    node.children?.forEach(collect);
  };
  collect(data);
  return {
    data,
    branches: ranked.flatMap((child) => painted.get(child.id) ?? []),
  };
}

function countNodes(node: HierarchyNode): number {
  return (
    1 + (node.children?.reduce((sum, child) => sum + countNodes(child), 0) ?? 0)
  );
}

function treeDepth(node: HierarchyNode): number {
  return 1 + Math.max(0, ...(node.children?.map(treeDepth) ?? []));
}

function HierarchyLinks({
  data,
  entity,
}: {
  data: HierarchyNode;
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
      {data.total} {UNIT[entity]}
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

const MAX_SUNBURST_RINGS = 2;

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

function findNodeWithPath(
  root: HierarchyNode,
  path: readonly string[],
): HierarchyNode[] {
  const trail: HierarchyNode[] = [root];
  let current = root;
  for (const id of path) {
    const next = current.children?.find((child) => child.id === id);
    if (!next) break;
    trail.push(next);
    current = next;
  }
  return trail;
}

function buildHierarchyRows(
  root: HierarchyNode,
  entity: HierarchyEntity,
  onSelect: (id: string) => void,
): ChartRowsDatum[] {
  const unit = UNIT[entity];
  const rows: ChartRowsDatum[] = [];
  const walk = (node: HierarchyNode, depth: number) => {
    const label =
      depth > 0
        ? `${"\u2003".repeat(Math.min(depth - 1, 4))}${node.name}`
        : node.name;
    rows.push({
      key: node.id,
      label,
      value: node.total,
      color: hierarchyColor(node),
      detail:
        node.own !== node.total
          ? `${formatCount(node.own)} direct · ${formatShare(node.total, root.total, 1)}`
          : formatShare(node.total, root.total, 1),
      onSelect: node.linked ? () => onSelect(node.id) : undefined,
    });
    const sorted = [...(node.children ?? [])].sort((a, b) => b.total - a.total);
    for (const child of sorted) {
      if (child.total > 0 || depth === 0) walk(child, depth + 1);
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
      color: hierarchyColor(root),
      detail: `100% of ${unit}`,
      onSelect: root.linked ? () => onSelect(root.id) : undefined,
    });
  }
  return rows;
}

function TidyTree({
  data,
  entity,
}: {
  data: HierarchyNode;
  entity: HierarchyEntity;
}) {
  const tokens = useChartTokens();
  const navigate = useNavigate();
  const unit = UNIT[entity];
  const openNode = (id: string) =>
    void navigate({ to: "/$shortcode", params: { shortcode: id } });

  const option = useMemo((): EChartsCoreOption => {
    const toTree = (node: HierarchyNode): EChartTreeNode => ({
      id: node.id,
      label: node.name,
      name: `${node.name} (${formatCount(node.total)})`,
      linked: node.linked,
      own: node.own,
      total: node.total,
      itemStyle: {
        color: node.total
          ? tokens.resolveColor(hierarchyColor(node))
          : tokens.background,
        borderColor: tokens.mutedForeground,
        borderWidth: 1.5,
      },
      children: node.children?.map(toTree),
    });

    return {
      ...orchardBaseOption(tokens),
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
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
            color: tokens.foreground,
            fontFamily: tokens.fontSans,
            fontSize: 12,
          },
          data: [toTree(data)],
        },
      ],
    };
  }, [data, tokens, unit]);

  const rows = useMemo(
    () => buildHierarchyRows(data, entity, openNode),
    // oxlint-disable-next-line react/exhaustive-deps -- navigate is stable
    [data, entity],
  );

  return (
    <ChartCard
      title="Tree"
      meta={`Each count includes the ${unit} in every node below it; hollow dots have none. Scroll to explore.`}
      rows={rows}
      rowsLabel={`${data.name} hierarchy`}
      formatValue={(val) => formatCount(val)}
      total={data.total}
      totalLabel={`Total ${unit}`}
      footer={
        <Disclosure
          summary="Counts and record links"
          className="border-t border-border py-2"
        >
          <ul className="max-h-64 overflow-auto py-2 text-xs">
            <HierarchyLinks data={data} entity={entity} />
          </ul>
        </Disclosure>
      }
    >
      <div className="max-h-[600px] overflow-auto">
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
      </div>
    </ChartCard>
  );
}

export function HierarchySunburst({ entity }: { entity: HierarchyEntity }) {
  return (
    <HierarchyState entity={entity} height={240}>
      {(data) => <Sunburst data={data} entity={entity} />}
    </HierarchyState>
  );
}

interface EChartSunburstNode {
  id: string;
  name: string;
  value: number;
  hasChildren: boolean;
  itemStyle: { color: string };
  children?: EChartSunburstNode[];
}

function Sunburst({
  data: raw,
  entity,
  wrapped = false,
}: {
  data: HierarchyNode;
  entity: HierarchyEntity;
  wrapped?: boolean;
}) {
  const tokens = useChartTokens();
  const navigate = useNavigate();
  const [drillPath, setDrillPath] = useState<string[]>([]);
  const { data, branches } = useMemo(() => withBranchHues(raw), [raw]);
  const trail = useMemo(
    () => findNodeWithPath(data, drillPath),
    [data, drillPath],
  );
  const focus = trail.at(-1) ?? data;
  const parent = trail.length > 1 ? trail.at(-2) : null;
  const activeBranches =
    focus.id === data.id
      ? branches
      : [...(focus.children ?? [])].sort((a, b) => b.total - a.total);
  const populated = activeBranches.filter((branch) => branch.total > 0);
  const unit = UNIT[entity];

  const option = useMemo((): EChartsCoreOption => {
    // Cap rendered depth at 2 rings; deeper descendants roll into level-2 totals.
    const toSunburst = (
      node: HierarchyNode,
      depth: number,
    ): EChartSunburstNode | null => {
      if (node.total <= 0) return null;
      const children =
        depth < MAX_SUNBURST_RINGS
          ? (node.children ?? [])
              .map((child) => toSunburst(child, depth + 1))
              .filter((c): c is EChartSunburstNode => c !== null)
          : [];
      return {
        id: node.id,
        name: node.name,
        value: node.total,
        hasChildren: Boolean(node.children?.some((c) => c.total > 0)),
        itemStyle: { color: tokens.resolveColor(hierarchyColor(node)) },
        ...(children.length > 0 ? { children } : {}),
      };
    };

    const rings = (focus.children ?? [])
      .map((child) => toSunburst(child, 1))
      .filter((c): c is EChartSunburstNode => c !== null);

    return {
      ...orchardBaseOption(tokens),
      tooltip: {
        ...orchardBaseOption(tokens).tooltip,
        trigger: "item",
        formatter: (params: unknown) => {
          const item = params as { name?: string; value?: number };
          if (!item.name) return "";
          const count = Number(item.value ?? 0);
          const share =
            focus.total > 0 ? ` (${formatShare(count, focus.total, 1)})` : "";
          return `${escapeTooltipHtml(item.name)}: <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCount(count))}</strong> ${unit}${escapeTooltipHtml(share)}`;
        },
      },
      series: [
        {
          type: "sunburst",
          radius: ["18%", "94%"],
          nodeClick: false,
          label: { show: false },
          itemStyle: {
            borderColor: tokens.background,
            borderWidth: 1,
          },
          data: rings,
        },
      ],
    };
  }, [focus, tokens, unit]);

  const rows = useMemo(
    () =>
      buildHierarchyRows(data, entity, (id) => {
        void navigate({ to: "/$shortcode", params: { shortcode: id } });
      }),
    // oxlint-disable-next-line react/exhaustive-deps -- navigate is stable
    [data, entity],
  );

  const chartBody = (
    <div className="@container">
      <div className="grid items-center gap-3 py-2 @md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="h-52 min-w-0 @lg:h-60">
          <EChart
            option={option}
            ariaLabel={`${focus.name} sunburst breakdown`}
            ariaDescription={`Sunburst of ${formatCount(focus.total)} ${unit}, showing up to 2 rings at a time. Click a slice with children to drill in, or use the Counts and record links disclosure for the full hierarchy.`}
            interactive
            onClick={(event) => {
              const rawItem = event.data as
                | { id?: string; hasChildren?: boolean }
                | undefined;
              if (!rawItem?.id || !rawItem.hasChildren) return;
              if (rawItem.id === focus.id) return;
              const isDirectChild = focus.children?.some(
                (child) => child.id === rawItem.id,
              );
              if (isDirectChild) {
                setDrillPath([...trail.slice(1).map((n) => n.id), rawItem.id]);
                return;
              }
              const findPath = (
                node: HierarchyNode,
                targetId: string,
                acc: string[],
              ): string[] | null => {
                for (const child of node.children ?? []) {
                  if (child.id === targetId) return [...acc, child.id];
                  const nested = findPath(child, targetId, [...acc, child.id]);
                  if (nested) return nested;
                }
                return null;
              };
              const next = findPath(
                focus,
                rawItem.id,
                trail.slice(1).map((n) => n.id),
              );
              if (next) setDrillPath(next);
            }}
          />
        </div>
        <div className="min-w-0">
          {parent ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="mb-1.5 -ml-2 px-2 text-xs text-muted-foreground hover:text-foreground-strong"
              onClick={() => setDrillPath(drillPath.slice(0, -1))}
            >
              ← Back to {parent.name}
            </Button>
          ) : null}
          <p className="flex items-baseline gap-1.5 pb-2 text-sm text-muted-foreground">
            <span className="font-mono text-xl font-normal text-foreground-strong tabular-nums">
              {formatCount(focus.total)}
            </span>
            {focus.total === 1
              ? entity === "location"
                ? "item"
                : "product"
              : unit}
            {parent ? (
              <span className="text-xs text-muted-foreground">
                in {focus.name}
              </span>
            ) : null}
          </p>
          <p className="sr-only">
            Up to two rings render at once; deeper descendants roll into the
            outer ring. Click a slice to drill in, or expand counts and record
            links for the full hierarchy.
          </p>
          {populated.length > 0 ? (
            <ul
              data-slot="sunburst-legend"
              aria-label={`${focus.name} by level`}
              className="divide-y divide-hairline-soft border-t border-border text-sm"
            >
              {populated.map((branch) => {
                const canDrill = Boolean(
                  branch.children?.some((child) => child.total > 0),
                );
                const content = (
                  <>
                    <ChartSwatch color={hierarchyColor(branch)} />
                    <span className="min-w-0 flex-1 text-left wrap-anywhere">
                      {branch.name}
                    </span>
                    <span className="font-mono text-xs font-normal tabular-nums">
                      {formatCount(branch.total)}
                      {focus.total > 0 ? (
                        <span className="ml-1 font-sans font-normal text-muted-foreground">
                          ({formatShare(branch.total, focus.total)})
                        </span>
                      ) : null}
                    </span>
                  </>
                );
                return (
                  <li key={branch.id} className="min-h-7 min-w-0">
                    {canDrill ? (
                      <button
                        type="button"
                        onClick={() =>
                          setDrillPath([
                            ...trail.slice(1).map((n) => n.id),
                            branch.id,
                          ])
                        }
                        className="flex min-h-7 w-full min-w-0 items-center gap-2 rounded-xs py-1 transition-colors hover:bg-fill-2 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      >
                        {content}
                      </button>
                    ) : (
                      <div className="flex min-h-7 min-w-0 items-center gap-2 py-1">
                        {content}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </div>
    </div>
  );

  const footer = (
    <Disclosure
      summary="Counts and record links"
      className="border-t border-border py-2"
    >
      <ul className="max-h-64 overflow-auto py-2 text-xs">
        <HierarchyLinks data={data} entity={entity} />
      </ul>
    </Disclosure>
  );

  if (!wrapped) {
    return (
      <ChartCard
        bare
        title={`${data.name} breakdown`}
        meta="Up to 2 rings shown; click a slice to drill in."
        rows={rows}
        rowsLabel={`${data.name} breakdown`}
        formatValue={(val) => formatCount(val)}
        total={data.total}
        totalLabel={`Total ${unit}`}
        footer={footer}
      >
        {chartBody}
      </ChartCard>
    );
  }

  return (
    <ChartCard
      title="Sunburst"
      meta={`Up to 2 rings shown; deeper levels roll into outer totals. Click a slice to drill in.`}
      rows={rows}
      rowsLabel={`${data.name} breakdown`}
      formatValue={(val) => formatCount(val)}
      total={data.total}
      totalLabel={`Total ${unit}`}
      footer={footer}
    >
      {chartBody}
    </ChartCard>
  );
}

export function HierarchyView({ entity }: { entity: HierarchyEntity }) {
  return (
    <Grid cols="pair">
      <HierarchyState entity={entity} height={600}>
        {(data) => <TidyTree data={data} entity={entity} />}
      </HierarchyState>
      <HierarchyState entity={entity} height={240}>
        {(data) => <Sunburst data={data} entity={entity} wrapped />}
      </HierarchyState>
    </Grid>
  );
}
