import type { Entity, EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphBranch,
  EntityGraphEdge,
  EntityGraphNode,
  EntityGraphPathsOutput,
} from "@cubby/schemas/entity-graph";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowsOutIcon } from "@phosphor-icons/react/dist/csr/ArrowsOut";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { CompassIcon } from "@phosphor-icons/react/dist/csr/Compass";
import { CurrencyDollarIcon } from "@phosphor-icons/react/dist/csr/CurrencyDollar";
import { FunnelIcon } from "@phosphor-icons/react/dist/csr/Funnel";
import { GitBranchIcon } from "@phosphor-icons/react/dist/csr/GitBranch";
import { PaperPlaneTiltIcon } from "@phosphor-icons/react/dist/csr/PaperPlaneTilt";
import { PathIcon } from "@phosphor-icons/react/dist/csr/Path";
import { PushPinIcon } from "@phosphor-icons/react/dist/csr/PushPin";
import { PushPinSlashIcon } from "@phosphor-icons/react/dist/csr/PushPinSlash";
import { SparkleIcon } from "@phosphor-icons/react/dist/csr/Sparkle";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { Link } from "@tanstack/react-router";
import { cn } from "cn";
import { useMemo, useState } from "react";

import { EntityIdentityMark } from "~/entity/components/entity-identity-mark";
import { EntityPreviewContent } from "~/entity/components/entity-preview-content";
import { EntityRefLink } from "~/entity/components/entity-ref-link";
import {
  entities,
  EntityIcon,
  entityLabel,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { useEntityDisplayImage } from "~/entity/entity-media/entity-display-images";
import { isHoverPreviewEntity } from "~/entity/preview/preview-entities";
import { EntityGraphPicker } from "~/entity/relationships/entity-graph-picker";
import { graphRefKey } from "~/entity/relationships/entity-graph-state";
import { GraphPathExplanation } from "~/entity/relationships/graph-paths-list";
import {
  GraphRecordContent,
  GraphRecordLink,
} from "~/entity/relationships/graph-record-content";
import { PhysicalConnectionsPanel } from "~/entity/relationships/physical-connections";
import type { GraphExplorerOperations } from "~/entity/relationships/use-graph-explorer";
import { formatCount, formatCurrency } from "~/lib/number-format";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import { Input } from "~/ui/primitives/input";
import { Separator } from "~/ui/primitives/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "~/ui/primitives/tabs";
import { LazyTooltip } from "~/ui/primitives/tooltip";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import type { GraphNodeViewModel } from "./graph-flow-types";
import type { GraphSubgraphAnswer } from "./graph-lenses";

export type GraphInspectorTab = "overview" | "connections" | "paths" | "ask";

export interface GraphInspectorBranchItem {
  key: string;
  branch: EntityGraphBranch;
  visibleCount: number;
  isBusy: boolean;
  error?: unknown;
}

interface GraphInspectorPathSearchState {
  destination?: EntityRef;
  pathIndex: number;
  isFetching: boolean;
  isError: boolean;
  data?: EntityGraphPathsOutput;
  onSelectDestination: (value: { entity: Entity; id: string }) => void;
  onSelectPathIndex: (index: number) => void;
  onRetry: () => void;
  onClearPath: () => void;
}

export interface GraphInspectorDockProps {
  open: boolean;
  onClose?: () => void;
  /** True when mounted inside a mobile Sheet wrapper in graph-explorer.tsx. */
  inSheet?: boolean;
  embedded?: boolean;
  root: EntityRef;
  selected?: EntityGraphNode;
  selectedKey: string;
  recordHref?: string;
  nodes: EntityGraphNode[];
  edges: EntityGraphEdge[];
  isExpanded: boolean;
  isBusy: boolean;
  isPinned: boolean;
  atCapacity: boolean;
  nodeError?: unknown;
  onExpand: (node: EntityGraphNode) => void;
  onStartNewMap: (node: EntityGraphNode) => void;
  onTogglePin: (key: string) => void;
  selectedEdge?: EntityGraphEdge;
  onClearSelectedEdge?: () => void;
  multiSelectedNodes?: readonly GraphNodeViewModel[];
  onIsolateSelection?: () => void;
  onClearSelection?: () => void;
  branches: readonly GraphInspectorBranchItem[];
  onMoreBranch: (branch: EntityGraphBranch) => void;
  onCollapseBranch: (branch: EntityGraphBranch) => void;
  operations?: Pick<GraphExplorerOperations, "connections">;
  pathSearch: GraphInspectorPathSearchState;
  onAskMap?: (question: string) => GraphSubgraphAnswer | void;
  askResult?: GraphSubgraphAnswer | null;
  onClearAskSpotlight?: () => void;
  activeTab?: GraphInspectorTab;
  onTabChange?: (tab: GraphInspectorTab) => void;
  className?: string;
}

const INSPECTOR_TABS: readonly GraphInspectorTab[] = [
  "overview",
  "connections",
  "paths",
  "ask",
];

const QUICK_ASK_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  { label: "Total spend", prompt: "Total spend" },
  { label: "Top hubs", prompt: "Top hubs" },
  { label: "Warnings & overdue", prompt: "Warnings & overdue" },
  { label: "Entity breakdown", prompt: "Entity breakdown" },
];

function InspectorHeaderMark({ node }: { node: EntityGraphNode }) {
  const color = isBrowserRoutedEntity(node.entityKind)
    ? entities[node.entityKind].color
    : undefined;
  const displayImage = useEntityDisplayImage(
    { entityKind: node.entityKind, entityId: node.entityId },
    node.image ?? undefined,
  );
  return (
    <EntityIdentityMark
      entity={node.entityKind}
      id={node.entityId}
      name={node.label}
      displayImage={displayImage}
      pixels={36}
      className="mt-0.5 rounded-lg"
      fallback={
        <div
          className={cn(
            "flex size-9 shrink-0 items-center justify-center rounded-lg ring-1 ring-border/70",
            color?.bg ?? "bg-muted",
          )}
        >
          <EntityIcon entity={node.entityKind} className="size-4" />
        </div>
      }
    />
  );
}

function InspectorHeader({
  selected,
  selectedKey,
  rootKey,
  embedded,
  recordHref,
  onClose,
}: {
  selected?: EntityGraphNode;
  selectedKey: string;
  rootKey: string;
  embedded: boolean;
  recordHref?: string;
  onClose?: () => void;
}) {
  const Title = embedded && selectedKey === rootKey ? "p" : "h2";
  const color =
    selected && isBrowserRoutedEntity(selected.entityKind)
      ? entities[selected.entityKind].color
      : undefined;

  return (
    <header className="flex shrink-0 items-start gap-2.5 border-b border-border px-3 py-3">
      {selected ? (
        <>
          <InspectorHeaderMark node={selected} />
          <div className="min-w-0 flex-1 space-y-1">
            <Title
              className="truncate text-sm font-semibold text-foreground"
              title={selected.label}
            >
              {selected.label}
            </Title>
            <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
              <Badge
                variant="secondary"
                size="sm"
                className={cn(color?.bg, color?.text, "border-transparent")}
              >
                {entityLabel(selected.entityKind)}
              </Badge>
              <span aria-hidden>·</span>
              <EntityRefLink
                entity={selected.entityKind}
                id={selected.entityId}
                name={selected.label}
              />
            </div>
          </div>
        </>
      ) : (
        <div className="min-w-0 flex-1">
          <Title className="text-sm font-semibold text-foreground">
            Inspector
          </Title>
          <p className="text-2xs text-muted-foreground">
            Select a record on the map
          </p>
        </div>
      )}

      <div className="flex shrink-0 items-center gap-0.5">
        {selected && recordHref ? (
          <LazyTooltip content={`Open ${selected.label}`}>
            <Link
              to={recordHref}
              aria-label={`Open ${selected.label}`}
              className="inline-flex size-(--control-height-sm) items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <ArrowSquareOutIcon className="size-3.5" aria-hidden />
            </Link>
          </LazyTooltip>
        ) : null}
        {onClose ? (
          <LazyTooltip content="Close inspector">
            <Button
              variant="ghost"
              size="icon-sm"
              mobileSize="compact"
              aria-label="Close inspector"
              onClick={onClose}
            >
              <XIcon aria-hidden />
            </Button>
          </LazyTooltip>
        ) : null}
      </div>
    </header>
  );
}

function ConnectionEvidenceCard({
  edge,
  nodes,
  onClear,
}: {
  edge: EntityGraphEdge;
  nodes: readonly EntityGraphNode[];
  onClear?: () => void;
}) {
  const sourceNode = nodes.find(
    (node) => graphRefKey(node) === graphRefKey(edge.source),
  );
  const targetNode = nodes.find(
    (node) => graphRefKey(node) === graphRefKey(edge.target),
  );

  return (
    <section
      aria-label="Connection evidence"
      className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
            Connection evidence
          </span>
          <h3 className="truncate text-sm font-medium text-foreground">
            {edge.label}
          </h3>
        </div>
        {onClear ? (
          <Button
            variant="ghost"
            size="icon-xs"
            mobileSize="compact"
            aria-label="Clear selected connection"
            onClick={onClear}
          >
            <XIcon className="size-3" aria-hidden />
          </Button>
        ) : null}
      </div>

      <Row gap="xs" wrap align="center" className="text-xs">
        {sourceNode ? (
          <GraphRecordLink node={sourceNode} />
        ) : (
          <EntityRefLink
            entity={edge.source.entityKind}
            id={edge.source.entityId}
          />
        )}
        <span aria-hidden className="text-muted-foreground">
          →
        </span>
        {targetNode ? (
          <GraphRecordLink node={targetNode} />
        ) : (
          <EntityRefLink
            entity={edge.target.entityKind}
            id={edge.target.entityId}
          />
        )}
      </Row>

      <p className="text-2xs break-words text-muted-foreground">
        Source:{" "}
        <span className="font-mono text-foreground">{edge.sourceKey}</span>
      </p>

      {edge.provenance.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {edge.provenance.map((source) => (
            <Badge
              key={source}
              variant="outline"
              size="sm"
              className="max-w-full truncate"
            >
              {source}
            </Badge>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function MultiSelectionSummaryCard({
  selectedNodes,
  onIsolateSelection,
  onClearSelection,
}: {
  selectedNodes: readonly GraphNodeViewModel[];
  onIsolateSelection?: () => void;
  onClearSelection?: () => void;
}) {
  const summary = useMemo(() => {
    let spendTotal = 0;
    const counts = new Map<Entity, number>();
    for (const node of selectedNodes) {
      if (node.spendAmount !== undefined) spendTotal += node.spendAmount;
      const kind = node.record.entityKind;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    const breakdown = [...counts.entries()]
      .map(([entityKind, count]) => ({ entityKind, count }))
      .sort((a, b) => b.count - a.count);
    return { spendTotal, breakdown };
  }, [selectedNodes]);

  if (selectedNodes.length <= 1) return null;

  return (
    <section
      aria-label="Multi-selection summary"
      className="space-y-2.5 rounded-lg border border-primary/30 bg-primary/5 p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-foreground tabular-nums">
          {countLabel(selectedNodes.length, "record")} selected
        </span>
        {summary.spendTotal > 0 ? (
          <Badge
            variant="secondary"
            size="sm"
            className="gap-1 font-mono tabular-nums"
          >
            <CurrencyDollarIcon className="size-3" aria-hidden />
            <span>{formatCurrency(summary.spendTotal)}</span>
          </Badge>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-1">
        {summary.breakdown.map(({ entityKind, count }) => (
          <Badge key={entityKind} variant="outline" size="sm" className="gap-1">
            <EntityIcon entity={entityKind} className="size-3" />
            <span>{entityLabel(entityKind)}</span>
            <span className="font-mono text-muted-foreground tabular-nums">
              {formatCount(count)}
            </span>
          </Badge>
        ))}
      </div>

      <Row gap="xs" wrap>
        {onIsolateSelection ? (
          <Button
            variant="outline"
            size="xs"
            mobileSize="compact"
            onClick={onIsolateSelection}
          >
            <FunnelIcon className="size-3" aria-hidden />
            <span>Isolate selection</span>
          </Button>
        ) : null}
        {onClearSelection ? (
          <Button
            variant="ghost"
            size="xs"
            mobileSize="compact"
            onClick={onClearSelection}
          >
            Clear selection
          </Button>
        ) : null}
      </Row>
    </section>
  );
}

function OverviewTab({
  root,
  selected,
  selectedKey,
  recordHref,
  nodes,
  edges,
  isExpanded,
  isBusy,
  isPinned,
  atCapacity,
  nodeError,
  onExpand,
  onStartNewMap,
  onTogglePin,
  selectedEdge,
  onClearSelectedEdge,
  multiSelectedNodes,
  onIsolateSelection,
  onClearSelection,
}: {
  root: EntityRef;
  selected?: EntityGraphNode;
  selectedKey: string;
  recordHref?: string;
  nodes: EntityGraphNode[];
  edges: EntityGraphEdge[];
  isExpanded: boolean;
  isBusy: boolean;
  isPinned: boolean;
  atCapacity: boolean;
  nodeError?: unknown;
  onExpand: (node: EntityGraphNode) => void;
  onStartNewMap: (node: EntityGraphNode) => void;
  onTogglePin: (key: string) => void;
  selectedEdge?: EntityGraphEdge;
  onClearSelectedEdge?: () => void;
  multiSelectedNodes?: readonly GraphNodeViewModel[];
  onIsolateSelection?: () => void;
  onClearSelection?: () => void;
}) {
  const isRoot = selectedKey === graphRefKey(root);

  return (
    <Stack gap="md">
      {multiSelectedNodes && multiSelectedNodes.length > 1 ? (
        <MultiSelectionSummaryCard
          selectedNodes={multiSelectedNodes}
          onIsolateSelection={onIsolateSelection}
          onClearSelection={onClearSelection}
        />
      ) : null}

      {selectedEdge ? (
        <ConnectionEvidenceCard
          edge={selectedEdge}
          nodes={nodes}
          onClear={onClearSelectedEdge}
        />
      ) : null}

      {selected ? (
        <>
          {isHoverPreviewEntity(selected.entityKind) ? (
            <EntityPreviewContent
              key={`${selected.entityKind}:${selected.entityId}`}
              entity={selected.entityKind}
              id={selected.entityId}
              density="rich"
              includeRelations={false}
              showOpenAction={false}
              showIdentityHeader={false}
            />
          ) : (
            <GraphRecordContent node={selected} />
          )}

          <Row gap="xs" wrap>
            <Button
              variant="outline"
              size="sm"
              disabled={isBusy || isExpanded || isRoot || atCapacity}
              onClick={() => onExpand(selected)}
            >
              <ArrowsOutIcon className="size-3.5" aria-hidden />
              <span>
                {isBusy ? "Loading connections…" : "Expand connections"}
              </span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onStartNewMap(selected)}
            >
              <CompassIcon className="size-3.5" aria-hidden />
              <span>Start new map here</span>
            </Button>
            <Button
              variant={isPinned ? "secondary" : "ghost"}
              size="sm"
              aria-pressed={isPinned}
              onClick={() => onTogglePin(selectedKey)}
            >
              {isPinned ? (
                <PushPinSlashIcon className="size-3.5" aria-hidden />
              ) : (
                <PushPinIcon className="size-3.5" aria-hidden />
              )}
              <span>{isPinned ? "Unpin" : "Pin"}</span>
            </Button>
          </Row>

          {recordHref ? (
            <div>
              <Link
                to={recordHref}
                className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
              >
                <span>Open record</span>
                <ArrowSquareOutIcon className="size-3" aria-hidden />
              </Link>
            </div>
          ) : null}

          {nodeError !== undefined ? (
            <ErrorDisplay
              error={nodeError}
              title="connections"
              onRetry={() => onExpand(selected)}
            />
          ) : null}

          <GraphPathExplanation
            root={root}
            selected={selectedKey}
            nodes={nodes}
            edges={edges}
          />
        </>
      ) : (
        <Description>Select a record to inspect its connections.</Description>
      )}
    </Stack>
  );
}

function ConnectionsTab({
  selected,
  branches,
  atCapacity,
  onMoreBranch,
  onCollapseBranch,
  operations,
}: {
  selected?: EntityGraphNode;
  branches: readonly GraphInspectorBranchItem[];
  atCapacity: boolean;
  onMoreBranch: (branch: EntityGraphBranch) => void;
  onCollapseBranch: (branch: EntityGraphBranch) => void;
  operations?: Pick<GraphExplorerOperations, "connections">;
}) {
  if (!selected) {
    return (
      <Description>Select a record to inspect its connections.</Description>
    );
  }

  return (
    <Stack gap="md">
      <Stack gap="sm" aria-label="Relationship branches">
        <div className="flex items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <GitBranchIcon
              className="size-3.5 text-muted-foreground"
              aria-hidden
            />
            <span>Relationship branches</span>
          </h3>
          <span className="font-mono text-2xs text-muted-foreground tabular-nums">
            {formatCount(branches.length)}
          </span>
        </div>

        {branches.length > 0 ? (
          branches.map((item) => (
            <Stack
              key={item.key}
              gap="sm"
              className="rounded-lg border border-border bg-muted/20 p-2.5"
            >
              <Row align="center" gap="sm">
                <h4 className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                  {item.branch.label}
                </h4>
                <Badge
                  variant="secondary"
                  size="sm"
                  className="font-mono tabular-nums"
                >
                  {formatCount(item.visibleCount)} of{" "}
                  {formatCount(item.branch.totalCount)}
                </Badge>
              </Row>
              <Row gap="xs" wrap>
                {item.visibleCount < item.branch.totalCount ? (
                  <Button
                    variant="outline"
                    size="xs"
                    mobileSize="compact"
                    disabled={
                      item.isBusy ||
                      (atCapacity &&
                        item.visibleCount >= item.branch.items.length)
                    }
                    onClick={() => onMoreBranch(item.branch)}
                  >
                    {item.isBusy
                      ? "Loading…"
                      : item.visibleCount
                        ? "Show more"
                        : "Expand"}
                  </Button>
                ) : null}
                {item.visibleCount > 0 ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    mobileSize="compact"
                    disabled={item.isBusy}
                    onClick={() => onCollapseBranch(item.branch)}
                  >
                    Collapse
                  </Button>
                ) : null}
              </Row>
              {item.error !== undefined ? (
                <ErrorDisplay
                  error={item.error}
                  title="this branch"
                  onRetry={() => onMoreBranch(item.branch)}
                />
              ) : null}
            </Stack>
          ))
        ) : (
          <Description size="xs">
            No expandable relationship branches on this record.
          </Description>
        )}
      </Stack>

      <Separator />

      <PhysicalConnectionsPanel subject={selected} operations={operations} />
    </Stack>
  );
}

function PathsTab({
  pathSearch,
}: {
  pathSearch: GraphInspectorPathSearchState;
}) {
  const {
    destination,
    pathIndex,
    isFetching,
    isError,
    data,
    onSelectDestination,
    onSelectPathIndex,
    onRetry,
    onClearPath,
  } = pathSearch;

  return (
    <Stack gap="sm" aria-label="Find a path">
      <div className="space-y-1">
        <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
          <PathIcon className="size-3.5 text-muted-foreground" aria-hidden />
          <span>Find a path</span>
        </h3>
        <Description size="xs">
          Trace shortest recorded connections from the selected record to
          another record.
        </Description>
      </div>

      <EntityGraphPicker
        label="Destination"
        placeholder="Find a destination record…"
        onSelect={onSelectDestination}
      />

      {destination ? (
        <Stack
          gap="sm"
          className="rounded-lg border border-border bg-muted/20 p-2.5"
        >
          {isFetching ? (
            <output className="text-xs text-muted-foreground">
              Searching for paths…
            </output>
          ) : null}

          {isError ? (
            <Button variant="outline" size="sm" onClick={onRetry}>
              Retry path search
            </Button>
          ) : null}

          {data?.paths.map((candidate, index) => {
            const routeKey =
              candidate.edgeIds.join(":") ||
              candidate.nodeRefs.map(graphRefKey).join(":");
            return (
              <Button
                key={routeKey}
                variant={index === pathIndex ? "secondary" : "ghost"}
                aria-pressed={index === pathIndex}
                size="sm"
                className="justify-between"
                onClick={() => onSelectPathIndex(index)}
              >
                <span>Path {formatCount(index + 1)}</span>
                <span className="text-2xs text-muted-foreground tabular-nums">
                  {countLabel(candidate.edgeIds.length, "connection")}
                </span>
              </Button>
            );
          })}

          {data && data.paths.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {data.completion === "exhausted"
                ? "No connection found."
                : "No path found within the search limits."}
            </p>
          ) : null}

          {data && !data.shortestPathCertain ? (
            <p className="text-2xs text-muted-foreground">
              Search limits prevent confirming the shortest path.
            </p>
          ) : null}

          <Button variant="ghost" size="sm" onClick={onClearPath}>
            Clear path
          </Button>
        </Stack>
      ) : null}
    </Stack>
  );
}

function AskTab({
  onAskMap,
  controlledResult,
  onClearAskSpotlight,
}: {
  onAskMap?: (question: string) => GraphSubgraphAnswer | void;
  controlledResult?: GraphSubgraphAnswer | null;
  onClearAskSpotlight?: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [localResult, setLocalResult] = useState<GraphSubgraphAnswer | null>(
    null,
  );
  const result =
    controlledResult !== undefined ? controlledResult : localResult;

  const submitQuestion = (question: string) => {
    const trimmed = question.trim();
    if (!trimmed || !onAskMap) return;
    setPrompt(trimmed);
    const next = onAskMap(trimmed);
    if (next) setLocalResult(next);
  };

  return (
    <Stack gap="md">
      <section aria-label="Ask this map" className="space-y-2.5">
        <div className="space-y-1">
          <h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <SparkleIcon className="size-3.5 text-primary" aria-hidden />
            <span>Ask this map</span>
          </h3>
          <Description size="xs">
            Summarize visible records and spotlight matches directly on the
            canvas.
          </Description>
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            submitQuestion(prompt);
          }}
          className="flex items-center gap-1.5"
        >
          <Input
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder="Ask about spend, hubs, or warnings…"
            aria-label="Ask this map"
            className="h-8 flex-1 text-xs"
            disabled={!onAskMap}
          />
          <Button
            type="submit"
            size="icon-sm"
            mobileSize="compact"
            aria-label="Submit map question"
            disabled={!onAskMap || prompt.trim().length === 0}
          >
            <PaperPlaneTiltIcon aria-hidden />
          </Button>
        </form>

        <div className="flex flex-wrap gap-1.5">
          {QUICK_ASK_PROMPTS.map((chip) => (
            <Button
              key={chip.prompt}
              type="button"
              variant="outline"
              size="xs"
              mobileSize="compact"
              disabled={!onAskMap}
              onClick={() => submitQuestion(chip.prompt)}
              className="rounded-full text-2xs"
            >
              {chip.label}
            </Button>
          ))}
        </div>

        {result ? (
          <output
            aria-label="Map intelligence answer"
            className="block space-y-2 rounded-lg border border-primary/25 bg-primary/5 p-3"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="min-w-0 text-xs font-semibold text-foreground">
                {result.headline}
              </p>
              {onClearAskSpotlight || localResult ? (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  mobileSize="compact"
                  aria-label="Clear map answer"
                  onClick={() => {
                    setLocalResult(null);
                    onClearAskSpotlight?.();
                  }}
                >
                  <XIcon className="size-3" aria-hidden />
                </Button>
              ) : null}
            </div>

            {result.bullets.length > 0 ? (
              <ul className="space-y-1 text-xs leading-snug text-muted-foreground">
                {result.bullets.map((bullet) => (
                  <li key={bullet} className="flex items-start gap-1.5">
                    <span
                      aria-hidden
                      className="mt-1.5 size-1 shrink-0 rounded-full bg-primary/60"
                    />
                    <span className="min-w-0 break-words">{bullet}</span>
                  </li>
                ))}
              </ul>
            ) : null}

            {result.matchingNodeKeys.length > 0 ? (
              <p className="text-2xs text-primary tabular-nums">
                Spotlighting{" "}
                {countLabel(result.matchingNodeKeys.length, "record")} on canvas
              </p>
            ) : null}
          </output>
        ) : null}
      </section>
    </Stack>
  );
}

/** Flowly-inspired animated right inspector dock with 4-tab segmented bar. */
export function GraphInspectorDock({
  open,
  onClose,
  inSheet = false,
  embedded = false,
  root,
  selected,
  selectedKey,
  recordHref,
  nodes,
  edges,
  isExpanded,
  isBusy,
  isPinned,
  atCapacity,
  nodeError,
  onExpand,
  onStartNewMap,
  onTogglePin,
  selectedEdge,
  onClearSelectedEdge,
  multiSelectedNodes,
  onIsolateSelection,
  onClearSelection,
  branches,
  onMoreBranch,
  onCollapseBranch,
  operations,
  pathSearch,
  onAskMap,
  askResult,
  onClearAskSpotlight,
  activeTab,
  onTabChange,
  className,
}: GraphInspectorDockProps) {
  const [internalTab, setInternalTab] = useState<GraphInspectorTab>("overview");
  const currentTab = activeTab ?? internalTab;
  const rootKey = graphRefKey(root);

  const handleTabChange = (next: unknown) => {
    const matched = INSPECTOR_TABS.find((tab) => tab === next);
    if (!matched) return;
    if (activeTab === undefined) setInternalTab(matched);
    onTabChange?.(matched);
  };

  const innerContent = (
    <div className={cn("flex h-full flex-col", inSheet ? "w-full" : "w-80")}>
      <InspectorHeader
        selected={selected}
        selectedKey={selectedKey}
        rootKey={rootKey}
        embedded={embedded}
        recordHref={recordHref}
        onClose={onClose}
      />

      <Tabs
        value={currentTab}
        onValueChange={handleTabChange}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <div className="shrink-0 border-b border-border px-3 py-2">
          <TabsList className="w-full">
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="connections">Links</TabsTrigger>
            <TabsTrigger value="paths">Paths</TabsTrigger>
            <TabsTrigger value="ask">Ask</TabsTrigger>
          </TabsList>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
          <TabsContent value="overview">
            <OverviewTab
              root={root}
              selected={selected}
              selectedKey={selectedKey}
              recordHref={recordHref}
              nodes={nodes}
              edges={edges}
              isExpanded={isExpanded}
              isBusy={isBusy}
              isPinned={isPinned}
              atCapacity={atCapacity}
              nodeError={nodeError}
              onExpand={onExpand}
              onStartNewMap={onStartNewMap}
              onTogglePin={onTogglePin}
              selectedEdge={selectedEdge}
              onClearSelectedEdge={onClearSelectedEdge}
              multiSelectedNodes={multiSelectedNodes}
              onIsolateSelection={onIsolateSelection}
              onClearSelection={onClearSelection}
            />
          </TabsContent>

          <TabsContent value="connections">
            <ConnectionsTab
              selected={selected}
              branches={branches}
              atCapacity={atCapacity}
              onMoreBranch={onMoreBranch}
              onCollapseBranch={onCollapseBranch}
              operations={operations}
            />
          </TabsContent>

          <TabsContent value="paths">
            <PathsTab pathSearch={pathSearch} />
          </TabsContent>

          <TabsContent value="ask">
            <AskTab
              onAskMap={onAskMap}
              controlledResult={askResult}
              onClearAskSpotlight={onClearAskSpotlight}
            />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );

  if (inSheet) {
    return (
      <div
        aria-label="Graph inspector"
        className={cn("flex w-full flex-col", className)}
      >
        {innerContent}
      </div>
    );
  }

  return (
    <aside
      aria-label="Graph inspector"
      aria-hidden={!open}
      inert={!open ? true : undefined}
      className={cn(
        "flex h-full shrink-0 flex-col overflow-hidden bg-card/95 backdrop-blur-sm transition-[width] duration-200 ease-linear",
        open ? "w-80 border-l border-border" : "w-0",
        className,
      )}
    >
      {innerContent}
    </aside>
  );
}
