import { useNavigate } from "@tanstack/react-router";
import type { EChartsCoreOption } from "echarts/core";
import { useMemo } from "react";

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
import { ChartSwatch } from "~/ui/data-ink/chart-card";
import { EChart } from "~/ui/data-ink/echarts";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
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

  return (
    <div>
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
              void navigate({
                to: "/$shortcode",
                params: { shortcode: raw.id },
              });
            }}
          />
        </div>
      </div>
      <Disclosure
        summary="Counts and record links"
        className="border-t border-border py-2"
      >
        <ul className="max-h-64 overflow-auto py-2 text-xs">
          <HierarchyLinks data={data} entity={entity} />
        </ul>
      </Disclosure>
    </div>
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
  name: string;
  value: number;
  itemStyle: { color: string };
  children?: EChartSunburstNode[];
}

function Sunburst({
  data: raw,
  entity,
}: {
  data: HierarchyNode;
  entity: HierarchyEntity;
}) {
  const tokens = useChartTokens();
  const { data, branches } = useMemo(() => withBranchHues(raw), [raw]);
  const populated = branches.filter((branch) => branch.total > 0);

  const option = useMemo((): EChartsCoreOption => {
    const toSunburst = (node: HierarchyNode): EChartSunburstNode | null => {
      if (node.total <= 0) return null;
      const children = (node.children ?? [])
        .map(toSunburst)
        .filter((c): c is EChartSunburstNode => c !== null);
      return {
        name: node.name,
        value: node.total,
        itemStyle: { color: tokens.resolveColor(hierarchyColor(node)) },
        ...(children.length > 0 ? { children } : {}),
      };
    };

    const rings = (data.children ?? [])
      .map(toSunburst)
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
            data.total > 0
              ? ` (${formatPercent(count / data.total, { maximumFractionDigits: 1 })})`
              : "";
          return `${escapeTooltipHtml(item.name)}: <strong style="font-family:var(--font-mono);font-weight:400;font-variant-numeric:tabular-nums;">${escapeTooltipHtml(formatCount(count))}</strong> ${UNIT[entity]}${escapeTooltipHtml(share)}`;
        },
      },
      series: [
        {
          type: "sunburst",
          radius: ["18%", "94%"],
          nodeClick: "rootToNode",
          label: { show: false },
          itemStyle: {
            borderColor: tokens.background,
            borderWidth: 1,
          },
          data: rings,
        },
      ],
    };
  }, [data, entity, tokens]);

  return (
    <div className="@container">
      <div className="grid items-center gap-3 py-2 @md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="h-52 min-w-0 @lg:h-60">
          <EChart
            option={option}
            ariaLabel={`${data.name} sunburst breakdown`}
            ariaDescription={`Sunburst of ${formatCount(data.total)} ${UNIT[entity]}. Inner rings are parents and outer rings are children. Click a slice to zoom in, or use the top-level list and Counts and record links disclosure for a keyboard-accessible breakdown.`}
            interactive
          />
        </div>
        <div className="min-w-0">
          <p className="flex items-baseline gap-1.5 pb-2 text-sm text-muted-foreground">
            <span className="text-xl font-semibold text-foreground-strong tabular-nums">
              {formatCount(data.total)}
            </span>
            {data.total === 1
              ? entity === "location"
                ? "item"
                : "product"
              : UNIT[entity]}
          </p>
          <p className="sr-only">
            Each ring shows a deeper level. Click a ring to zoom in, or expand
            counts and record links for a text alternative.
          </p>
          {populated.length > 0 ? (
            <ul
              data-slot="sunburst-legend"
              aria-label={`${data.name} by top level`}
              className="divide-y divide-hairline-soft border-t border-border text-sm"
            >
              {populated.map((branch) => (
                <li
                  key={branch.id}
                  className="flex min-h-7 min-w-0 items-center gap-2 py-1"
                >
                  <ChartSwatch color={hierarchyColor(branch)} />
                  <span className="min-w-0 flex-1 wrap-anywhere">
                    {branch.name}
                  </span>
                  <span className="text-xs font-medium tabular-nums">
                    {formatCount(branch.total)}
                    {data.total > 0 ? (
                      <span className="ml-1 font-normal text-muted-foreground">
                        (
                        {formatPercent(branch.total / data.total, {
                          maximumFractionDigits: 0,
                        })}
                        )
                      </span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
      <Disclosure
        summary="Counts and record links"
        className="border-t border-border py-2"
      >
        <ul className="max-h-64 overflow-auto py-2 text-xs">
          <HierarchyLinks data={data} entity={entity} />
        </ul>
      </Disclosure>
    </div>
  );
}

export function HierarchyView({ entity }: { entity: HierarchyEntity }) {
  const unit = UNIT[entity];
  return (
    <Grid cols="pair">
      <Visualization
        state={{ status: "ready" }}
        title="Tree"
        description={`Each count includes the ${unit} in every node below it; hollow dots have none. Scroll to explore.`}
      >
        <HierarchyState entity={entity} height={600}>
          {(data) => <TidyTree data={data} entity={entity} />}
        </HierarchyState>
      </Visualization>
      <Visualization
        state={{ status: "ready" }}
        title="Sunburst"
        description={`Inner rings are parents, outer rings are children, sized by ${unit}. Click a slice to drill in.`}
      >
        <HierarchySunburst entity={entity} />
      </Visualization>
    </Grid>
  );
}
