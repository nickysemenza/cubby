import type { Entity, EntityRef } from "@cubby/schemas/entity";
import type { EntityGraphNode } from "@cubby/schemas/entity-graph";
import { countLabel } from "@cubby/schemas/values/pluralize";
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
import { toggleInSet } from "~/lib/toggle-in-set";
import { CloseIcon } from "~/ui/icons/close.gen";
import { ExternalLinkIcon } from "~/ui/icons/external-link.gen";
import { PathIcon } from "~/ui/icons/path.gen";
import { SidebarIcon } from "~/ui/icons/sidebar.gen";
import { browserOnlyLazy } from "~/ui/primitives/browser-only-lazy";
import { Button } from "~/ui/primitives/button";
import { InlineLoadFailure, QueryError } from "~/ui/primitives/error-display";
import { LoadingLine } from "~/ui/primitives/loading-line";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "~/ui/primitives/sheet";
import { Panel } from "~/ui/surfaces/panel";
import { PrevNextButtons } from "~/ui/surfaces/prev-next-buttons";

import { EntityGraphPicker } from "./entity-graph-picker";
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
  countGraphEntityKinds,
  compileGraphSpotlight,
  summarizeSubgraphAnswer,
  type GraphSubgraphAnswer,
} from "./flow/graph-lenses";
import type {
  GraphMapCamera,
  GraphMapControls,
  GraphMapCanvas as GraphMapCanvasComponent,
} from "./graph-map-canvas";
import { graphBranchCount, parseGraphRecord } from "./graph-map-state";
import { GraphPathsList } from "./graph-paths-list";
import {
  useGraphExplorer,
  type GraphExplorerOperations,
} from "./use-graph-explorer";

const GraphLoading = () => (
  <LoadingLine align="center" label="Loading graph…" className="h-full" />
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
  embedded = false,
  fill = false,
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
  /** Drawn inside a detail page: offers the full graph workspace. */
  embedded?: boolean;
  fill?: boolean;
  operations?: GraphExplorerOperations;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();

  const [depth, setDepth] = useState<1 | 2 | 3 | 4>(1);
  const model = useGraphExplorer(root, operations, initialSelected, depth);
  const rootKey = graphRefKey(root);

  const [camera, setCamera] = useState<GraphMapCamera>(
    () =>
      queryClient.getQueryData<GraphMapCamera>(["graph-camera", rootKey]) ?? {
        positions: {},
        viewport: { x: 32, y: 32, zoom: 1 },
      },
  );
  const latestCamera = useRef(camera);
  const updateCamera = useCallback((change: Partial<GraphMapCamera>) => {
    latestCamera.current = { ...latestCamera.current, ...change };
  }, []);
  useEffect(
    () => () => {
      queryClient.setQueryData(["graph-camera", rootKey], latestCamera.current);
    },
    [queryClient, rootKey],
  );

  // Studio UI state.
  const [railOpen, setRailOpen] = useState(!embedded);
  const [showInspector, setShowInspector] = useState(false);
  const [inspectorTab, setInspectorTab] =
    useState<GraphInspectorTab>("overview");
  const [inspectingMobile, setInspectingMobile] = useState(false);
  const inspectorOpen = isMobile ? inspectingMobile : showInspector;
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

  const canvasControls = useRef<GraphMapControls>(null);
  const selectionKeys = useMemo(
    () => new Set(multiSelectedKeys),
    [multiSelectedKeys],
  );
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

  const entityTypes = useMemo(
    () => countGraphEntityKinds(displayed.nodes.map((node) => node.entityKind)),
    [displayed.nodes],
  );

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
    const matchesSpotlight = compileGraphSpotlight(trimmed);
    const matches: EntityGraphNode[] = [];
    for (const node of filteredNodes) {
      const key = graphRefKey(node);
      const vm = viewModelByKey.get(key);
      if (vm) {
        if (matchesSpotlight(vm)) matches.push(node);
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

  const visibleViewModels = useMemo(
    () =>
      filteredNodes
        .map((node) => viewModelByKey.get(graphRefKey(node)))
        .filter((vm): vm is GraphNodeViewModel => vm !== undefined),
    [filteredNodes, viewModelByKey],
  );
  const rollup = useMemo(
    () => computeSubgraphRollup(visibleViewModels, filteredEdges),
    [visibleViewModels, filteredEdges],
  );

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
        const resetCamera = {
          ...latestCamera.current,
          positions: {},
          viewport: { x: 32, y: 32, zoom: 1 },
          pinned: [],
        };
        latestCamera.current = resetCamera;
        setCamera(resetCamera);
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
    [clearPath, rootKey, model, queryClient, onRootChange],
  );

  const handleAskMap = useCallback(
    (question: string) => {
      const scope =
        multiSelectedViewModels.length > 1
          ? multiSelectedViewModels
          : visibleViewModels;
      const keys = new Set(scope.map((node) => node.key));
      const edges = filteredEdges.filter(
        (edge) =>
          keys.has(graphRefKey(edge.source)) &&
          keys.has(graphRefKey(edge.target)),
      );
      const answer = summarizeSubgraphAnswer(question, scope, edges);
      setAskResult(answer);
      return answer;
    },
    [multiSelectedViewModels, visibleViewModels, filteredEdges],
  );

  const pathPickStartNode = pathPickStartKey
    ? model.data.nodes.find((n) => graphRefKey(n) === pathPickStartKey)
    : undefined;

  if (model.loading) return <LoadingLine label="Loading relationships…" />;
  if (model.initial.isError && !model.data.nodes.length)
    return <QueryError query={model.initial} title="relationships" />;
  if (!model.data.nodes.length)
    return (
      <div role="alert" className="space-y-3 p-4">
        <p className="text-sm text-foreground">
          This record is unavailable or has been deleted. Choose another
          starting record.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <div className="w-64 max-w-full">
            <EntityGraphPicker
              label="Starting record"
              placeholder="Choose another record…"
              onSelect={(value) =>
                onRootChange({ entityKind: value.entity, entityId: value.id })
              }
            />
          </div>
          <Link to="/graph" className="text-sm text-link hover:underline">
            Open graph explorer
          </Link>
        </div>
      </div>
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
    isPinned: viewModelByKey.get(model.selected)?.isPinned ?? false,
    atCapacity: model.atCapacity,
    nodeError: model.errors.get(model.selected),
    onExpand: (node: EntityGraphNode) => void model.expand(node),
    onStartNewMap: handleStartNewMap,
    onTogglePin: () => canvasControls.current?.togglePin(model.selected),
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
      error: pathSearch.paths.error,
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
        !fill && "rounded-sheet border border-border",
        frameClass,
      )}
    >
      {!isMobile && (
        <GraphLeftRail
          open={railOpen}
          onToggleOpen={() =>
            setRailOpen((value) => {
              const next = !value;
              if (next && isNarrowGraphDesktop()) setShowInspector(false);
              return next;
            })
          }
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
              clearPath();
              setPathPickStartKey(undefined);
              model.restart();
              setDepth(next);
            }
          }}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          entityTypes={entityTypes}
          hiddenEntityKinds={hiddenEntityKinds}
          onToggleEntityKind={(entityKind) => {
            setHiddenEntityKinds((old) => toggleInSet(old, entityKind));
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
            setHiddenRelationshipTypes((old) =>
              toggleInSet(old, relationshipKey),
            );
          }}
          onResetRelationshipTypes={() => setHiddenRelationshipTypes(new Set())}
          rollup={rollup}
          loadedNodeCount={model.data.nodes.length}
        />
      )}

      {/* Main full-bleed canvas stage */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <GraphExplorerTopBar
          canGoBack={model.canGoBack}
          canGoForward={model.canGoForward}
          onBack={(delta) => {
            model.back(delta);
            setReveal((old) => old + 1);
          }}
          embedded={embedded}
          root={root}
          selected={model.selected}
          pathPickStartKey={pathPickStartKey}
          pathPickStartLabel={pathPickStartNode?.label}
          onCancelPathPick={() => setPathPickStartKey(undefined)}
          askHeadline={
            askResult && askResult.matchingNodeKeys.length > 0
              ? askResult.headline
              : undefined
          }
          onClearAsk={() => setAskResult(null)}
          inspectorOpen={inspectorOpen}
          isMobile={isMobile}
          onToggleInspector={() => {
            if (isMobile) setInspectingMobile((value) => !value);
            else
              setShowInspector((value) => {
                const next = !value;
                if (next && isNarrowGraphDesktop()) setRailOpen(false);
                return next;
              });
          }}
        />

        <GraphExplorerStatusBanners
          error={model.errors.values().next().value}
          atCapacity={model.atCapacity}
        />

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
              onCameraChange={updateCamera}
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
              selectionKeys={selectionKeys}
              onSelectionChangeNodes={setMultiSelectedKeys}
              controlsRef={canvasControls}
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

function isNarrowGraphDesktop() {
  return (
    typeof window !== "undefined" &&
    !window.matchMedia("(min-width: 64rem)").matches
  );
}

function GraphExplorerTopBar({
  canGoBack,
  canGoForward,
  onBack,
  embedded,
  root,
  selected,
  pathPickStartKey,
  pathPickStartLabel,
  onCancelPathPick,
  askHeadline,
  onClearAsk,
  inspectorOpen,
  isMobile,
  onToggleInspector,
}: {
  canGoBack: boolean;
  canGoForward: boolean;
  onBack: (delta: -1 | 1) => void;
  embedded?: boolean;
  root: EntityRef;
  selected: string | undefined;
  pathPickStartKey: string | undefined;
  pathPickStartLabel: string | undefined;
  onCancelPathPick: () => void;
  askHeadline: string | undefined;
  onClearAsk: () => void;
  inspectorOpen: boolean;
  isMobile: boolean;
  onToggleInspector: () => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Graph navigation"
      className="pointer-events-none absolute top-3 right-3 left-3 z-20 flex flex-wrap items-center justify-between gap-2"
    >
      <div className="pointer-events-auto flex items-center gap-1 rounded-sheet bg-sheet p-1 shadow-overlay ring-1 ring-border">
        <PrevNextButtons
          previous={{
            label: "Previous record",
            disabled: !canGoBack,
            onClick: () => onBack(-1),
          }}
          next={{
            label: "Next record",
            disabled: !canGoForward,
            onClick: () => onBack(1),
          }}
        />
        {embedded ? (
          <Link
            to="/graph"
            search={{
              source: root.entityKind,
              id: root.entityId,
              selected,
            }}
            className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-link hover:bg-muted"
          >
            <ExternalLinkIcon className="size-3.5" aria-hidden />
            Open studio
          </Link>
        ) : null}
      </div>

      {pathPickStartKey && (
        <div className="pointer-events-auto flex items-center gap-2 rounded-sheet bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-overlay">
          <PathIcon className="size-3.5" aria-hidden />
          <span>
            Click any record to find shortest path from{" "}
            <strong>{pathPickStartLabel ?? pathPickStartKey}</strong>
          </span>
          <button
            type="button"
            aria-label="Cancel path selection"
            onClick={onCancelPathPick}
            className="rounded p-0.5 hover:bg-primary-foreground/15"
          >
            <CloseIcon className="size-3.5" aria-hidden />
          </button>
        </div>
      )}

      <div className="pointer-events-auto flex items-center gap-1.5">
        {askHeadline ? (
          <div className="flex items-center gap-1.5 rounded-sheet bg-sheet px-2.5 py-1 text-xs shadow-overlay ring-1 ring-border">
            <span className="max-w-48 truncate font-medium" title={askHeadline}>
              {askHeadline}
            </span>
            <button
              type="button"
              aria-label="Clear map spotlight"
              onClick={onClearAsk}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <CloseIcon className="size-3" aria-hidden />
            </button>
          </div>
        ) : null}
        <Button
          variant={inspectorOpen ? "secondary" : "outline"}
          size="sm"
          className="rounded-sheet bg-sheet shadow-overlay"
          aria-pressed={inspectorOpen}
          onClick={onToggleInspector}
        >
          <SidebarIcon className="size-3.5" aria-hidden />
          {isMobile ? "Inspect" : "Inspector"}
        </Button>
      </div>
    </div>
  );
}

function GraphExplorerStatusBanners({
  error,
  atCapacity,
}: {
  error: unknown;
  atCapacity: boolean;
}) {
  if (!error && !atCapacity) return null;
  return (
    <div className="pointer-events-auto absolute top-14 right-3 left-3 z-20 flex flex-col gap-1.5">
      {error ? <InlineLoadFailure error={error} /> : null}
      {atCapacity ? (
        <output className="rounded-sheet border border-border bg-sheet px-3 py-1.5 text-xs text-muted-foreground shadow-overlay">
          Map capacity reached: 500 records or 1,000 connections. Start a new
          map from a selected record to continue.
        </output>
      ) : null}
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
    parseGraphRecord(initialDestination),
  );
  const checkedInitialSelection = useRef(Boolean(initialDestination));
  useEffect(() => {
    if (checkedInitialSelection.current || !model.initial.isSuccess) return;
    checkedInitialSelection.current = true;
    if (
      destination ||
      !initialSelected ||
      initialSelected === graphRefKey(root)
    )
      return;
    if (
      !model.map.nodes.some((node) => graphRefKey(node) === initialSelected)
    ) {
      setDestination(parseGraphRecord(initialSelected));
    }
  }, [
    destination,
    initialSelected,
    model.initial.isSuccess,
    model.map.nodes,
    root,
  ]);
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
    checkedInitialSelection.current = true;
    model.clearPath();
    setDestination(undefined);
    setPathIndex(0);
  }, [model]);
  return {
    clearPath,
    navigation,
    destination,
    setDestination,
    setPathStart,
    pathIndex,
    setPathIndex,
    paths,
    path,
  };
}
