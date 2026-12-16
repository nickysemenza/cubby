/* oxlint-disable jsx-a11y/prefer-tag-over-role -- Nivo forwards this role to SVG; grouping keeps nested links and buttons accessible. */
import type { NodeComponentProps } from "@nivo/tree";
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
import { nivoChartTheme, nivoMotion } from "~/lib/nivo-theme";
import { formatCount } from "~/lib/number-format";
import { ChartTooltip } from "~/ui/data-ink/chart-tooltip";
import { ChartSwatch } from "~/ui/data-ink/nivo-chart-card";
import {
  ResponsiveSunburst,
  ResponsiveTree,
} from "~/ui/data-ink/nivo-responsive";
import { Visualization, visualizationState } from "~/ui/data-ink/visualization";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Grid } from "~/ui/surfaces/grid";

export type HierarchyEntity = "location" | "productCategory";

const NEUTRAL_INK = "var(--chart-neutral)";

/** Categorical stops for branches that declare no ink of their own. */
const BRANCH_PALETTE = [
  "var(--chart-1)",
  "var(--chart-2)",
  "var(--chart-3)",
  "var(--chart-4)",
  "var(--chart-5)",
  "var(--chart-6)",
  "var(--chart-7)",
  "var(--chart-8)",
] as const;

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

/** A category's feature ink, or null when it has none and takes its branch hue. */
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

/** Each entity's own query, so a page only fetches the tree it shows. */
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

/**
 * The first level that actually branches: a single household root (or a
 * synthetic "all" root over one top place) would otherwise paint every arc
 * one hue.
 */
function branchingLevel(root: HierarchyNode): HierarchyNode {
  let node = root;
  while (node.children?.length === 1 && node.children[0])
    node = node.children[0];
  return node;
}

/**
 * Gives each top branch its own categorical hue, inherited by its
 * descendants, unless a node declares its own ink. Neighbouring slices never
 * share one monochrome ramp, and the legend names each hue.
 */
function withBranchHues(root: HierarchyNode): {
  data: HierarchyNode;
  branches: HierarchyNode[];
} {
  const level = branchingLevel(root);
  const ranked = [...(level.children ?? [])].sort((a, b) => b.total - a.total);
  const hues = new Map(
    ranked.map((child, index) => [
      child.id,
      BRANCH_PALETTE[index % BRANCH_PALETTE.length],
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

interface HierarchyTreeDatum extends HierarchyNode {
  entity: HierarchyEntity;
  children?: HierarchyTreeDatum[];
}

function TreeNode({ node }: NodeComponentProps<HierarchyTreeDatum>) {
  return (
    <g transform={`translate(${node.x}, ${node.y})`}>
      <circle
        r={4.5}
        fill={node.data.total ? hierarchyColor(node.data) : "var(--background)"}
        stroke="var(--muted-foreground)"
      />
      <foreignObject x={8} y={-12} width={180} height={24}>
        <div className="flex h-6 items-center gap-1.5 truncate bg-background/80 pr-1 text-xs">
          {node.data.linked ? (
            <EntityRefLink
              entity={node.data.entity}
              id={node.data.id}
              name={node.data.name}
              bare
              className="truncate"
            />
          ) : (
            <span>{node.data.name}</span>
          )}
          <span className="text-muted-foreground tabular-nums">
            {node.data.total}
          </span>
        </div>
      </foreignObject>
    </g>
  );
}

function treeData(
  node: HierarchyNode,
  entity: HierarchyEntity,
): HierarchyTreeDatum {
  return {
    ...node,
    entity,
    children: node.children?.map((child) => treeData(child, entity)),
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

function TidyTree({
  data,
  entity,
}: {
  data: HierarchyNode;
  entity: HierarchyEntity;
}) {
  const prepared = useMemo(() => treeData(data, entity), [data, entity]);
  // Nivo defaults to a dendrogram, which aligns leaves instead of preserving parent depth.
  return (
    <div className="max-h-[600px] overflow-auto">
      <div
        style={{
          height: Math.max(360, countNodes(data) * 28),
          minWidth: Math.max(640, treeDepth(data) * 200 + 220),
        }}
      >
        <ResponsiveTree
          data={prepared}
          identity="id"
          mode="tree"
          layout="left-to-right"
          margin={{ top: 24, right: 200, bottom: 24, left: 20 }}
          nodeComponent={TreeNode}
          enableLabel={false}
          linkColor="var(--border)"
          theme={nivoChartTheme}
          {...nivoMotion}
          role="group"
          ariaLabel={`${data.name} hierarchy; counts include descendants. Linked nodes open their records.`}
        />
      </div>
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

function Sunburst({
  data: raw,
  entity,
}: {
  data: HierarchyNode;
  entity: HierarchyEntity;
}) {
  const { data, branches } = useMemo(() => withBranchHues(raw), [raw]);
  const populated = branches.filter((branch) => branch.total > 0);
  return (
    <div className="@container">
      <div className="grid items-center gap-3 py-2 @md:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="h-52 min-w-0 @lg:h-60">
          <ResponsiveSunburst
            data={data}
            id="id"
            value="own"
            colors={(node) => hierarchyColor(node.data)}
            inheritColorFromParent={false}
            borderWidth={1}
            borderColor="var(--background)"
            enableArcLabels={false}
            theme={nivoChartTheme}
            {...nivoMotion}
            tooltip={(node) => (
              <ChartTooltip>
                {node.data.name}: {node.value} {UNIT[entity]}
              </ChartTooltip>
            )}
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
            Each ring shows a deeper level. Expand counts and record links for a
            text alternative.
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
        description={`Rings go one level deeper each, sized by ${unit}.`}
      >
        <HierarchySunburst entity={entity} />
      </Visualization>
    </Grid>
  );
}
