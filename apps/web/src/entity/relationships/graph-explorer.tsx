import type { Entity, EntityRef } from "@cubby/schemas/entity";
import type { EntityGraphNode } from "@cubby/schemas/entity-graph";
import { countLabel } from "@cubby/shared/pluralize";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { PathIcon } from "@phosphor-icons/react/dist/csr/Path";
import { SidebarSimpleIcon } from "@phosphor-icons/react/dist/csr/SidebarSimple";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { cn } from "cn";
import {
  type ComponentProps,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  browserEntityDetailLink,
  isBrowserRoutedEntity,
} from "~/entity/entities";
import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { useIsMobile } from "~/lib/hooks/use-mobile";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Button } from "~/ui/primitives/button";
import { ErrorDisplay } from "~/ui/primitives/error-display";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "~/ui/primitives/sheet";
import { Panel } from "~/ui/surfaces/panel";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";

import { graphBranchKey, graphRefKey } from "./entity-graph-state";
import type {
  GraphLensMode,
  GraphNodeViewModel,
} from "./flow/graph-flow-types";
import {
  GraphInspectorDock,
  type GraphInspectorBranchItem,
  type GraphInspectorTab,
} from "./flow/graph-inspector-dock";
import {
  GraphLeftRail,
  type GraphPinnedRootItem,
  type GraphRelationshipTypeStat,
  type GraphViewMode,
} from "./flow/graph-left-rail";
import {
  computeSubgraphRollup,
  matchesGraphSpotlight,
  summarizeSubgraphAnswer,
  type GraphSubgraphAnswer,
} from "./flow/graph-lenses";
import type {
  GraphMapCamera,
  GraphMapCanvas as GraphMapCanvasComponent,
} from "./graph-map-canvas";
import { graphBranchCount, parseGraphRecord } from "./graph-map-state";
import { GraphPathsList } from "./graph-paths-list";
import {
  useGraphExplorer,
  type GraphExplorerOperations,
} from "./use-graph-explorer";

const GraphLoading = () => (
  <output className="flex h-full items-center justify-center text-sm text-muted-foreground">
    Loading graph…
  </output>
);

const RecordProposals = browserOnlyLazy<{ id: string }>(
  import.meta.env.SSR
    ? null
    : () =>
        import("~/entity/suggestions/queue/record-proposals").then(
          (module) => ({ default: module.RecordProposals }),
        ),
);

const GraphMapCanvas = browserOnlyLazy<
  ComponentProps<typeof GraphMapCanvasComponent>
>(
  import.meta.env.SSR
    ? null
    : () =>
        import("./graph-map-canvas").then((module) => ({
          default: module.GraphMapCanvas,
        })),
  GraphLoading,
);

export function GraphExplorer({
  root,
  initialSelected,
  initialDestination,
  initialPathStart,
  onRootChange,
  onNavigationChange,
  onList,
  embedded = false,
  fill = false,
  initialDepth = 1,
  operations = entityGraph,
}: {
  root: EntityRef;
  initialSelected?: string;
  initialDestination?: string;
  initialPathStart?: string;
  onRootChange: (root: EntityRef) => void;
  onNavigationChange?: (state: {
    selected: string;
    destination?: string;
    start?: string;
  }) => void;
  onList?: () => void;
  /** Drawn inside a detail page: offers the full graph workspace. */
  embedded?: boolean;
  fill?: boolean;
  initialDepth?: 1 | 2 | 3 | 4;
  operations?: GraphExplorerOperations;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();

  const [depth, setDepth] = useState<1 | 2 | 3 | 4>(initialDepth);
  const model = useGraphExplorer(root, operations, initialSelected, depth);
  const rootKey = graphRefKey(root);

  const [camera] = useState<GraphMapCamera>(
    () =>
      queryClient.getQueryData<GraphMapCamera>(["graph-camera", rootKey]) ?? {
        positions: {},
        viewport: { x: 32, y: 32, zoom: 1 },
      },
  );
  useEffect(
    () => () => {
      queryClient.setQueryData(["graph-camera", rootKey], camera);
    },
    [queryClient, rootKey, camera],
  );

  // Studio UI state.
  const [railOpen, setRailOpen] = useState(!embedded);
  const [showInspector, setShowInspector] = useState(false);
  const [inspectorTab, setInspectorTab] =
    useState<GraphInspectorTab>("overview");
  const [inspectingMobile, setInspectingMobile] = useState(false);
  const [viewMode, setViewMode] = useState<GraphViewMode>("map");
  const [lensMode, setLensMode] = useState<GraphLensMode>("domain");

  // Live canvas spotlight & filters (never hides canvas unless viewMode === "list").
  const [searchQuery, setSearchQuery] = useState("");
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [hiddenEntityKinds, setHiddenEntityKinds] = useState<Set<Entity>>(
    () => new Set(),
  );
  const [hiddenRelationshipTypes, setHiddenRelationshipTypes] = useState<
    Set<string>
  >(() => new Set());
  const [selectedEdgeId, setSelectedEdgeId] = useState<string>();
  const [pathPickStartKey, setPathPickStartKey] = useState<string>();
  const [multiSelectedKeys, setMultiSelectedKeys] = useState<string[]>([]);
  const [nodeViewModels, setNodeViewModels] = useState<GraphNodeViewModel[]>(
    [],
  );
  const [askResult, setAskResult] = useState<GraphSubgraphAnswer | null>(null);
  const [reveal, setReveal] = useState(0);
  const [canvasGeneration, setCanvasGeneration] = useState(0);

  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Press `/` anywhere outside inputs to jump straight into spotlight search.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey)
        return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      setRailOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const pathSearch = useGraphPathSearch(
    root,
    initialSelected,
    initialDestination,
    model,
    operations,
    initialPathStart,
  );
  const { destination, clearPath, path, navigation } = pathSearch;

  const displayed = model.map;

  // Entity type & relationship type stats from the displayed graph (before hiding filters).
  const entityTypes = useMemo(() => {
    const countsByKind = new Map<Entity, number>();
    for (const node of displayed.nodes) {
      countsByKind.set(
        node.entityKind,
        (countsByKind.get(node.entityKind) ?? 0) + 1,
      );
    }
    return [...countsByKind.entries()]
      .map(([entityKind, count]) => ({ entityKind, count }))
      .sort(
        (a, b) => b.count - a.count || a.entityKind.localeCompare(b.entityKind),
      );
  }, [displayed.nodes]);

  const relationshipTypes = useMemo<GraphRelationshipTypeStat[]>(() => {
    const byKey = new Map<string, { label: string; count: number }>();
    for (const edge of displayed.edges) {
      const entry = byKey.get(edge.relationshipKey);
      if (entry) entry.count += 1;
      else byKey.set(edge.relationshipKey, { label: edge.label, count: 1 });
    }
    return [...byKey.entries()]
      .map(([key, { label, count }]) => ({ key, label, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [displayed.edges]);

  // Apply live on-canvas entity & relationship filters (always keep root visible).
  const filteredNodes = useMemo(() => {
    if (hiddenEntityKinds.size === 0) return displayed.nodes;
    return displayed.nodes.filter(
      (node) =>
        graphRefKey(node) === rootKey ||
        !hiddenEntityKinds.has(node.entityKind),
    );
  }, [displayed.nodes, hiddenEntityKinds, rootKey]);

  const filteredNodeKeySet = useMemo(
    () => new Set(filteredNodes.map(graphRefKey)),
    [filteredNodes],
  );

  const filteredEdges = useMemo(
    () =>
      displayed.edges.filter(
        (edge) =>
          !hiddenRelationshipTypes.has(edge.relationshipKey) &&
          filteredNodeKeySet.has(graphRefKey(edge.source)) &&
          filteredNodeKeySet.has(graphRefKey(edge.target)),
      ),
    [displayed.edges, hiddenRelationshipTypes, filteredNodeKeySet],
  );

  // Live spotlight matches from search query (using viewModels when ready, falling back to filteredNodes).
  const viewModelByKey = useMemo(
    () => new Map(nodeViewModels.map((vm) => [vm.key, vm])),
    [nodeViewModels],
  );

  const searchMatches = useMemo(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) return [];
    const matches: EntityGraphNode[] = [];
    for (const node of filteredNodes) {
      const key = graphRefKey(node);
      const vm = viewModelByKey.get(key);
      if (vm) {
        if (matchesGraphSpotlight(vm, trimmed)) matches.push(node);
      } else if (
        `${node.label} ${node.entityId} ${node.entityKind}`
          .toLocaleLowerCase()
          .includes(trimmed.toLocaleLowerCase())
      ) {
        matches.push(node);
      }
    }
    return matches;
  }, [searchQuery, filteredNodes, viewModelByKey]);

  const clampedMatchIndex =
    searchMatches.length > 0 ? activeMatchIndex % searchMatches.length : 0;

  // Combined highlighted nodes & path edges for canvas spotlighting.
  const highlightedEdges = useMemo(
    () => new Set(destination ? (path?.edgeIds ?? []) : []),
    [destination, path],
  );

  const pathEdgeSteps = useMemo(() => {
    const steps = new Map<string, number>();
    if (destination && path) {
      path.edgeIds.forEach((edgeId, idx) => steps.set(edgeId, idx + 1));
    }
    return steps;
  }, [destination, path]);

  const highlightedNodes = useMemo(() => {
    const result = new Set<string>();
    if (searchQuery.trim().length > 0) {
      for (const node of searchMatches) result.add(graphRefKey(node));
    } else if (askResult && askResult.matchingNodeKeys.length > 0) {
      for (const key of askResult.matchingNodeKeys) result.add(key);
    }
    return result;
  }, [searchQuery, searchMatches, askResult]);

  const rollup = useMemo(() => {
    const visibleVms = filteredNodes
      .map((node) => viewModelByKey.get(graphRefKey(node)))
      .filter((vm): vm is GraphNodeViewModel => vm !== undefined);
    return computeSubgraphRollup(visibleVms, filteredEdges);
  }, [filteredNodes, viewModelByKey, filteredEdges]);

  const resolveHref = useCallback(
    (node: EntityGraphNode) =>
      isBrowserRoutedEntity(node.entityKind)
        ? router.buildLocation(
            browserEntityDetailLink(node.entityKind, node.entityId),
          ).href
        : undefined,
    [router],
  );

  const select = useCallback(
    (key: string, center = false) => {
      model.select(key);
      setSelectedEdgeId(undefined);
      setPathPickStartKey(undefined);
      setShowInspector(true);
      setInspectingMobile(true);
      if (center) setReveal((old) => old + 1);
    },
    [model],
  );

  const handleFindPath = useCallback(
    (startKey: string, targetKey: string) => {
      const startRef = parseGraphRecord(startKey);
      const targetRef = parseGraphRecord(targetKey);
      if (!startRef || !targetRef) return;
      pathSearch.setPathStart(startRef);
      pathSearch.setDestination(targetRef);
      pathSearch.setPathIndex(0);
      setPathPickStartKey(undefined);
      setInspectorTab("paths");
      setShowInspector(true);
      setInspectingMobile(true);
    },
    [pathSearch],
  );

  const selectionChange = useRef(onNavigationChange);
  selectionChange.current = onNavigationChange;
  useEffect(() => {
    selectionChange.current?.({
      selected: model.selected,
      ...navigation,
    });
  }, [model.selected, navigation]);

  // Pinned/extra roots list for the left rail pinboard.
  const pinnedRoots = useMemo<GraphPinnedRootItem[]>(() => {
    const rootNode = model.data.nodes.find((n) => graphRefKey(n) === rootKey);
    const items: GraphPinnedRootItem[] = [
      {
        key: rootKey,
        entityKind: root.entityKind,
        entityId: root.entityId,
        label: rootNode?.label ?? root.entityId,
        isPrimary: true,
      },
    ];
    for (const extra of model.extraRoots) {
      const key = graphRefKey(extra);
      const found = model.data.nodes.find((n) => graphRefKey(n) === key);
      items.push({
        key,
        entityKind: extra.entityKind,
        entityId: extra.entityId,
        label: found?.label ?? extra.entityId,
      });
    }
    return items;
  }, [model.data.nodes, model.extraRoots, root, rootKey]);

  const selectedNode = useMemo(
    () => model.data.nodes.find((node) => graphRefKey(node) === model.selected),
    [model.data.nodes, model.selected],
  );

  const selectedEdge = useMemo(
    () => filteredEdges.find((candidate) => candidate.id === selectedEdgeId),
    [filteredEdges, selectedEdgeId],
  );

  const selectedBranches = useMemo<GraphInspectorBranchItem[]>(
    () =>
      model.data.branches
        .filter(
          (branch) =>
            graphRefKey(branch.root) === model.selected &&
            branch.totalCount > 0,
        )
        .map((branch) => {
          const key = graphBranchKey(branch.root, branch.relationshipKey);
          return {
            key,
            branch,
            visibleCount: graphBranchCount(
              branch,
              model.counts,
              root,
              model.showSiblings,
            ),
            isBusy: model.busy.has(key),
            error: model.errors.get(key),
          };
        }),
    [
      model.data.branches,
      model.selected,
      model.counts,
      model.showSiblings,
      model.busy,
      model.errors,
      root,
    ],
  );

  const multiSelectedViewModels = useMemo(
    () =>
      multiSelectedKeys
        .map((key) => viewModelByKey.get(key))
        .filter((vm): vm is GraphNodeViewModel => vm !== undefined),
    [multiSelectedKeys, viewModelByKey],
  );

  const handleStartNewMap = useCallback(
    (node: EntityGraphNode) => {
      clearPath();
      setAskResult(null);
      if (graphRefKey(node) === rootKey) {
        model.restart();
        camera.positions = {};
        camera.viewport = { x: 32, y: 32, zoom: 1 };
        camera.pinned = [];
        setCanvasGeneration((value) => value + 1);
      } else {
        const key = graphRefKey(node);
        queryClient.removeQueries({
          queryKey: ["graph-workspace", key],
          exact: true,
        });
        queryClient.removeQueries({
          queryKey: ["graph-camera", key],
          exact: true,
        });
        onRootChange(node);
      }
    },
    [clearPath, rootKey, model, camera, queryClient, onRootChange],
  );

  const handleAskMap = useCallback(
    (question: string) => {
      const scope =
        multiSelectedViewModels.length > 1
          ? multiSelectedViewModels
          : filteredNodes
              .map((node) => viewModelByKey.get(graphRefKey(node)))
              .filter((vm): vm is GraphNodeViewModel => vm !== undefined);
      const answer = summarizeSubgraphAnswer(question, scope, filteredEdges);
      setAskResult(answer);
      return answer;
    },
    [multiSelectedViewModels, filteredNodes, viewModelByKey, filteredEdges],
  );

  const pathPickStartNode = pathPickStartKey
    ? model.data.nodes.find((n) => graphRefKey(n) === pathPickStartKey)
    : undefined;

  if (model.loading) return <output>Loading relationships…</output>;
  if (model.initial.isError && !model.data.nodes.length)
    return (
      <ErrorDisplay
        error={model.initial.error}
        title="relationships"
        onRetry={() => void model.initial.refetch()}
      />
    );
  if (!model.data.nodes.length)
    return (
      <p role="alert">
        This record is unavailable or has been deleted. Choose another starting
        record.
      </p>
    );

  const inspectorProps = {
    open: showInspector,
    onClose: () => {
      setShowInspector(false);
      setInspectingMobile(false);
    },
    embedded,
    root,
    selected: selectedNode,
    selectedKey: model.selected,
    recordHref: selectedNode ? resolveHref(selectedNode) : undefined,
    nodes: filteredNodes,
    edges: filteredEdges,
    isExpanded:
      model.expanded.has(model.selected) || model.selected === rootKey,
    isBusy: model.busy.has(model.selected),
    isPinned: Boolean(camera.pinned?.includes(model.selected)),
    atCapacity: model.atCapacity,
    nodeError: model.errors.get(model.selected),
    onExpand: (node: EntityGraphNode) => void model.expand(node),
    onStartNewMap: handleStartNewMap,
    onTogglePin: () => {
      // Pinning is primarily controlled from NodeToolbar & drag; reflect toggle via inspector if selected.
      const current = new Set(camera.pinned ?? []);
      if (current.has(model.selected)) current.delete(model.selected);
      else current.add(model.selected);
      camera.pinned = [...current];
    },
    selectedEdge,
    onClearSelectedEdge: () => setSelectedEdgeId(undefined),
    multiSelectedNodes: multiSelectedViewModels,
    onIsolateSelection: () => {
      if (multiSelectedKeys.length > 0) {
        setAskResult({
          headline: `Spotlighted ${countLabel(multiSelectedKeys.length, "selected record")}`,
          bullets: [],
          matchingNodeKeys: multiSelectedKeys,
        });
      }
    },
    onClearSelection: () => {
      setMultiSelectedKeys([]);
      setAskResult(null);
    },
    branches: selectedBranches,
    onMoreBranch: (branch: (typeof selectedBranches)[number]["branch"]) =>
      void model.more(branch),
    onCollapseBranch: (branch: (typeof selectedBranches)[number]["branch"]) =>
      model.collapse(branch),
    operations,
    pathSearch: {
      destination: pathSearch.destination,
      pathIndex: pathSearch.pathIndex,
      isFetching: pathSearch.paths.isFetching,
      isError: pathSearch.paths.isError,
      data: pathSearch.paths.data,
      onSelectDestination: (value: { entity: Entity; id: string }) => {
        pathSearch.setPathStart(parseGraphRecord(model.selected) ?? root);
        pathSearch.setDestination({
          entityKind: value.entity,
          entityId: value.id,
        });
        pathSearch.setPathIndex(0);
      },
      onSelectPathIndex: pathSearch.setPathIndex,
      onRetry: () => void pathSearch.paths.refetch(),
      onClearPath: clearPath,
    },
    onAskMap: handleAskMap,
    askResult,
    onClearAskSpotlight: () => setAskResult(null),
    suggestionsSlot: selectedNode ? (
      <RecordProposals id={selectedNode.entityId} />
    ) : null,
    activeTab: inspectorTab,
    onTabChange: setInspectorTab,
  };

  const frameClass = fill
    ? "min-h-0 flex-1"
    : "h-[max(460px,calc(var(--app-viewport-height,100dvh)-280px))]";

  return (
    <div
      className={cn(
        "relative flex min-w-0 overflow-hidden bg-background",
        !fill && "rounded-xl border border-border",
        frameClass,
      )}
    >
      {/* Collapsible Flowly left rail */}
      {!isMobile && (
        <GraphLeftRail
          open={railOpen}
          onToggleOpen={() => setRailOpen((value) => !value)}
          searchQuery={searchQuery}
          onSearchQueryChange={(value) => {
            setSearchQuery(value);
            setActiveMatchIndex(0);
            if (value.trim().length > 0) setAskResult(null);
          }}
          searchMatchCount={searchMatches.length}
          activeMatchIndex={clampedMatchIndex}
          onPrevMatch={() => {
            if (searchMatches.length === 0) return;
            const nextIndex =
              (clampedMatchIndex - 1 + searchMatches.length) %
              searchMatches.length;
            setActiveMatchIndex(nextIndex);
            const target = searchMatches[nextIndex];
            if (target) select(graphRefKey(target), true);
          }}
          onNextMatch={() => {
            if (searchMatches.length === 0) return;
            const nextIndex = (clampedMatchIndex + 1) % searchMatches.length;
            setActiveMatchIndex(nextIndex);
            const target = searchMatches[nextIndex];
            if (target) select(graphRefKey(target), true);
          }}
          searchInputRef={searchInputRef}
          pinnedRoots={pinnedRoots}
          onAddRoot={(value) =>
            void model.addRoot({ entityKind: value.entity, entityId: value.id })
          }
          onRemoveRoot={(item) => model.removeRoot(item.key)}
          onSelectRoot={(item) => select(item.key, true)}
          depth={depth}
          onDepthChange={(next) => {
            if (next !== depth) {
              model.restart();
              setDepth(next);
            }
          }}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          entityTypes={entityTypes}
          hiddenEntityKinds={hiddenEntityKinds}
          onToggleEntityKind={(entityKind) => {
            setHiddenEntityKinds((old) => {
              const next = new Set(old);
              if (next.has(entityKind)) next.delete(entityKind);
              else next.add(entityKind);
              return next;
            });
          }}
          onIsolateEntityKind={(entityKind) => {
            const others = entityTypes
              .map((item) => item.entityKind)
              .filter((kind) => kind !== entityKind);
            setHiddenEntityKinds(new Set(others));
          }}
          onResetEntityKinds={() => setHiddenEntityKinds(new Set())}
          relationshipTypes={relationshipTypes}
          hiddenRelationshipTypes={hiddenRelationshipTypes}
          onToggleRelationshipType={(relationshipKey) => {
            setHiddenRelationshipTypes((old) => {
              const next = new Set(old);
              if (next.has(relationshipKey)) next.delete(relationshipKey);
              else next.add(relationshipKey);
              return next;
            });
          }}
          onResetRelationshipTypes={() => setHiddenRelationshipTypes(new Set())}
          rollup={rollup}
          loadedNodeCount={model.data.nodes.length}
        />
      )}

      {/* Main full-bleed canvas stage */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Top-left floating compact studio bar */}
        <div className="pointer-events-none absolute top-3 right-3 left-3 z-20 flex flex-wrap items-center justify-between gap-2">
          <div className="pointer-events-auto flex items-center gap-1 rounded-xl bg-card/95 p-1 shadow-sm ring-1 ring-border backdrop-blur-sm">
            <PrevNextButtons
              previous={{
                label: "Previous record",
                disabled: model.history.cursor === 0,
                onClick: () => {
                  model.back(-1);
                  setReveal((old) => old + 1);
                },
              }}
              next={{
                label: "Next record",
                disabled:
                  model.history.cursor >= model.history.trail.length - 1,
                onClick: () => {
                  model.back(1);
                  setReveal((old) => old + 1);
                },
              }}
            />
            {embedded || onList ? (
              <>
                <Link
                  to="/graph"
                  search={{
                    source: root.entityKind,
                    id: root.entityId,
                    selected: model.selected,
                  }}
                  className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-primary hover:bg-muted"
                >
                  <ArrowSquareOutIcon className="size-3.5" aria-hidden />
                  Open studio
                </Link>
                {onList ? (
                  <Button variant="ghost" size="sm" onClick={onList}>
                    Relations list
                  </Button>
                ) : null}
              </>
            ) : null}
          </div>

          {/* Center path-picking banner */}
          {pathPickStartKey && (
            <div className="pointer-events-auto flex items-center gap-2 rounded-xl bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-sm">
              <PathIcon className="size-3.5" aria-hidden />
              <span>
                Click any record to find shortest path from{" "}
                <strong>{pathPickStartNode?.label ?? pathPickStartKey}</strong>
              </span>
              <button
                type="button"
                aria-label="Cancel path selection"
                onClick={() => setPathPickStartKey(undefined)}
                className="rounded p-0.5 hover:bg-primary-foreground/15"
              >
                <XIcon className="size-3.5" aria-hidden />
              </button>
            </div>
          )}

          {/* Top-right inspector toggle & alerts */}
          <div className="pointer-events-auto flex items-center gap-1.5">
            {askResult && askResult.matchingNodeKeys.length > 0 && (
              <div className="flex items-center gap-1.5 rounded-xl bg-card/95 px-2.5 py-1 text-xs shadow-sm ring-1 ring-primary/40 backdrop-blur-sm">
                <span className="max-w-48 truncate font-medium">
                  {askResult.headline}
                </span>
                <button
                  type="button"
                  aria-label="Clear map spotlight"
                  onClick={() => setAskResult(null)}
                  className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <XIcon className="size-3" aria-hidden />
                </button>
              </div>
            )}
            <Button
              variant={showInspector ? "secondary" : "outline"}
              size="sm"
              className="rounded-xl bg-card/95 shadow-sm backdrop-blur-sm"
              aria-pressed={showInspector}
              onClick={() => {
                if (isMobile) setInspectingMobile((value) => !value);
                else setShowInspector((value) => !value);
              }}
            >
              <SidebarSimpleIcon className="size-3.5" aria-hidden />
              {isMobile ? "Inspect" : "Inspector"}
            </Button>
          </div>
        </div>

        {/* Non-blocking error / capacity banners */}
        {(model.errors.size > 0 || model.atCapacity) && (
          <div className="pointer-events-auto absolute top-14 right-3 left-3 z-20 flex flex-col gap-1.5">
            {model.errors.size > 0 ? (
              <ErrorDisplay error={model.errors.values().next().value} />
            ) : null}
            {model.atCapacity ? (
              <output className="rounded-lg border border-border bg-card/95 px-3 py-1.5 text-xs text-muted-foreground shadow-sm backdrop-blur-sm">
                Map capacity reached: 500 records or 1,000 connections. Start a
                new map from a selected record to continue.
              </output>
            ) : null}
          </div>
        )}

        {/* Canvas or Paths List */}
        <div className="relative min-h-0 flex-1">
          <div
            className="h-full"
            style={{
              visibility: viewMode === "list" ? "hidden" : "visible",
            }}
            inert={viewMode === "list"}
          >
            <GraphMapCanvas
              key={canvasGeneration}
              camera={camera}
              root={root}
              nodes={filteredNodes}
              edges={filteredEdges}
              anchors={model.map.anchors}
              branches={model.data.branches}
              counts={model.counts}
              busy={model.busy}
              expanded={model.expanded}
              onExpandNode={(ref) => void model.expand(ref)}
              onReRoot={(ref) => {
                const target = model.data.nodes.find(
                  (node) => graphRefKey(node) === graphRefKey(ref),
                );
                if (target) handleStartNewMap(target);
              }}
              onFindPath={handleFindPath}
              pathStartKey={pathPickStartKey}
              onStartPathFrom={(key) => setPathPickStartKey(key)}
              onSelectionChangeNodes={setMultiSelectedKeys}
              onNodeViewModelsChange={setNodeViewModels}
              showSiblings={model.showSiblings}
              onToggleSiblings={model.toggleSiblings}
              onCollapseAll={() => {
                clearPath();
                model.collapseAll();
              }}
              onMoreBranch={(branch) => void model.more(branch)}
              onToggleBranch={(branch) => {
                if (
                  graphBranchCount(
                    branch,
                    model.counts,
                    root,
                    model.showSiblings,
                  )
                )
                  model.collapse(branch);
                else void model.more(branch);
              }}
              selected={model.selected}
              selectedEdge={selectedEdgeId}
              onSelect={select}
              onSelectEdge={(key) => {
                setSelectedEdgeId(key);
                if (key) {
                  setInspectorTab("overview");
                  setShowInspector(true);
                  setInspectingMobile(true);
                }
              }}
              reveal={reveal}
              highlightedEdges={highlightedEdges}
              highlightedNodes={highlightedNodes}
              pathEdgeSteps={pathEdgeSteps}
              resolveHref={resolveHref}
              fullBleed
              lensMode={lensMode}
              onLensModeChange={setLensMode}
            />
          </div>

          {viewMode === "list" && (
            <Panel
              tone="default"
              flush
              className="absolute inset-0 overflow-auto pt-14"
              aria-label="Map records"
            >
              <GraphPathsList
                root={root}
                nodes={filteredNodes}
                edges={filteredEdges}
                matches={searchQuery.trim() ? searchMatches : filteredNodes}
                onSelect={(key) => {
                  select(key, true);
                  setViewMode("map");
                }}
              />
            </Panel>
          )}
        </div>
      </div>

      {/* Smooth collapsible right inspector dock (desktop) */}
      {!isMobile && <GraphInspectorDock {...inspectorProps} />}

      {/* Mobile bottom sheet inspector */}
      {isMobile && (
        <Sheet open={inspectingMobile} onOpenChange={setInspectingMobile}>
          <SheetContent
            side="bottom"
            className="max-h-[80dvh] overflow-hidden p-0"
          >
            <SheetHeader className="sr-only">
              <SheetTitle>Graph inspector</SheetTitle>
            </SheetHeader>
            <GraphInspectorDock {...inspectorProps} open inSheet />
          </SheetContent>
        </Sheet>
      )}
    </div>
  );
}

function useGraphPathSearch(
  root: EntityRef,
  initialSelected: string | undefined,
  initialDestination: string | undefined,
  model: ReturnType<typeof useGraphExplorer>,
  operations: GraphExplorerOperations = entityGraph,
  initialPathStart?: string,
) {
  const [destination, setDestination] = useState(() =>
    parseGraphRecord(
      initialDestination ??
        (initialSelected !== graphRefKey(root) &&
        !model.map.nodes.some((node) => graphRefKey(node) === initialSelected)
          ? initialSelected
          : undefined),
    ),
  );
  const [pathStart, setPathStart] = useState(
    () => parseGraphRecord(initialPathStart) ?? root,
  );
  const [pathIndex, setPathIndex] = useState(0);
  const paths = useQuery({
    ...(operations.graphPaths ?? entityGraph.graphPaths).queryOptions({
      start: pathStart,
      destination: destination ?? root,
    }),
    enabled: Boolean(destination),
  });
  const path = paths.data?.paths[pathIndex];
  const applyPath = model.applyPath;
  useEffect(() => {
    applyPath(
      destination && paths.data && path
        ? {
            nodes: paths.data.nodes.filter((node) =>
              path.nodeRefs.some(
                (ref) => graphRefKey(ref) === graphRefKey(node),
              ),
            ),
            edges: paths.data.edges.filter((edge) =>
              path.edgeIds.includes(edge.id),
            ),
            branches: [],
            truncated: false,
          }
        : undefined,
    );
  }, [destination, paths.data, path, applyPath]);
  const navigation = useMemo(
    () => ({
      destination: destination ? graphRefKey(destination) : undefined,
      start: destination ? graphRefKey(pathStart) : undefined,
    }),
    [destination, pathStart],
  );
  const clearPath = useCallback(() => {
    model.clearPath();
    setDestination(undefined);
  }, [model]);
  return {
    clearPath,
    navigation,
    destination,
    setDestination,
    pathStart,
    setPathStart,
    pathIndex,
    setPathIndex,
    paths,
    path,
  };
}
