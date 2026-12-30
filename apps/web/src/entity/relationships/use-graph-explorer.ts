import type { EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphBranch,
  EntityGraphOutput,
} from "@cubby/schemas/entity-graph";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { entityGraph } from "~/integrations/tanstack-query/generated/domains/entityGraph.gen";
import { useHydratedLoading } from "~/lib/hooks/use-hydrated";

import {
  graphBranchKey,
  graphRefKey,
  GRAPH_NODE_LIMIT,
  GRAPH_EDGE_LIMIT,
  GRAPH_BRANCH_PAGE_SIZE,
  mergeGraphPages,
  visitGraphRecord,
} from "./entity-graph-state";
import {
  graphBranchCount,
  parseGraphRecord,
  projectGraphMap,
} from "./graph-map-state";

export type GraphExplorerOperations = Pick<
  typeof entityGraph,
  "explore" | "graph"
> &
  Partial<Pick<typeof entityGraph, "graphPaths" | "connections">>;

interface ExplorerSession {
  expansionPages?: EntityGraphOutput[];
  counts: Map<string, number>;
  expanded: Set<string>;
  history: { trail: string[]; cursor: number };
  selected: string;
  showSiblings?: boolean;
  extraRoots?: EntityRef[];
}

export function useGraphExplorer(
  root: EntityRef,
  operations: GraphExplorerOperations,
  initialSelected?: string,
  depth: 1 | 2 | 3 | 4 = 1,
) {
  const queryClient = useQueryClient();
  const initial = useQuery(operations.explore.queryOptions({ root, depth }));
  const loading = useHydratedLoading(initial.isPending);
  const rootKey = graphRefKey(root);
  const [restored] = useState(() =>
    queryClient.getQueryData<ExplorerSession>(["graph-workspace", rootKey]),
  );
  const [expansionPages, setExpansionPages] = useState(
    restored?.expansionPages,
  );
  const [counts, setCounts] = useState(
    restored?.counts ?? new Map<string, number>(),
  );
  const [pathPage, setPathPage] = useState<EntityGraphOutput>();
  const pathEdges = useMemo(
    () => new Set(pathPage?.edges.map((edge) => edge.id)),
    [pathPage],
  );
  const [showSiblings, setShowSiblings] = useState(
    restored?.showSiblings ?? false,
  );
  const [extraRoots, setExtraRoots] = useState<EntityRef[]>(
    restored?.extraRoots ?? [],
  );
  const applyPath = setPathPage;
  const [expanded, setExpanded] = useState(
    restored?.expanded ?? new Set<string>(),
  );
  const [history, setHistory] = useState(
    restored?.history ?? { trail: [initialSelected ?? rootKey], cursor: 0 },
  );
  const [selected, setSelected] = useState(
    initialSelected ?? restored?.selected ?? rootKey,
  );
  const [busy, setBusy] = useState(new Set<string>());
  const [errors, setErrors] = useState(new Map<string, unknown>());
  const pending = useRef(new Set<string>());
  const branchIntent = useRef(new Map<string, number>());
  const generation = useRef(0);
  useEffect(() => {
    const snapshot: ExplorerSession = {
      expansionPages,
      counts,
      expanded,
      history,
      selected,
      showSiblings,
      extraRoots,
    };
    queryClient.setQueryData(["graph-workspace", rootKey], snapshot);
  }, [
    queryClient,
    rootKey,
    expansionPages,
    counts,
    expanded,
    history,
    selected,
    showSiblings,
    extraRoots,
  ]);
  const data = useMemo(() => {
    const merged = mergeGraphPages([
      ...(initial.data ? [initial.data] : []),
      ...(expansionPages ?? []),
      ...(pathPage ? [pathPage] : []),
    ]);
    // Retain the newest primary record fields if an expansion or path also
    // returned the record. Merge pages in display order for branch pagination.
    if (!initial.data) return merged;
    const primary = new Map(
      initial.data.nodes.map((node) => [graphRefKey(node), node]),
    );
    return {
      ...merged,
      nodes: merged.nodes.map((node) => primary.get(graphRefKey(node)) ?? node),
    };
  }, [initial.data, expansionPages, pathPage]);
  const map = useMemo(
    () =>
      projectGraphMap(data, root, counts, pathEdges, showSiblings, extraRoots),
    [data, root, counts, pathEdges, showSiblings, extraRoots],
  );
  const atCapacity =
    data.nodes.length >= GRAPH_NODE_LIMIT ||
    data.edges.length >= GRAPH_EDGE_LIMIT;
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  const select = (key: string) => {
    if (!parseGraphRecord(key)) return;
    setSelected(key);
    setHistory((old) =>
      old.trail[old.cursor] === key ? old : visitGraphRecord(old, key),
    );
  };
  const visibleKeys = new Set(map.nodes.map(graphRefKey));
  const visitIndex = (offset: -1 | 1) => {
    for (
      let index = history.cursor + offset;
      index >= 0 && index < history.trail.length;
      index += offset
    ) {
      const key = history.trail[index];
      if (key && visibleKeys.has(key)) return index;
    }
    return undefined;
  };
  const canGoBack = visitIndex(-1) !== undefined;
  const canGoForward = visitIndex(1) !== undefined;
  const back = (offset: -1 | 1) => {
    const cursor = visitIndex(offset);
    if (cursor === undefined) return;
    setHistory({ ...history, cursor });
    setSelected(history.trail[cursor] ?? rootKey);
  };
  const request = async (
    key: string,
    read: () => Promise<EntityGraphOutput>,
  ) => {
    if (pending.current.has(key)) return undefined;
    pending.current.add(key);
    const version = generation.current;
    setBusy((old) => new Set(old).add(key));
    setErrors((old) => {
      const next = new Map(old);
      next.delete(key);
      return next;
    });
    try {
      const result = await read();
      if (version !== generation.current) return undefined;
      setExpansionPages((old) => [...(old ?? []), result]);
      return result;
    } catch (error) {
      if (version === generation.current)
        setErrors((old) => new Map(old).set(key, error));
      return undefined;
    } finally {
      if (version === generation.current) {
        pending.current.delete(key);
        setBusy((old) => {
          const next = new Set(old);
          next.delete(key);
          return next;
        });
      }
    }
  };
  const expand = async (ref: EntityRef) => {
    const version = generation.current;
    const key = graphRefKey(ref);
    if (expanded.has(key) || key === rootKey) {
      const branch = data.branches.find((candidate) => {
        if (graphRefKey(candidate.root) !== key) return false;
        const visible = graphBranchCount(candidate, counts, root, showSiblings);
        return (
          visible < candidate.totalCount &&
          (visible < candidate.items.length ||
            (!atCapacity && candidate.nextOffset !== null))
        );
      });
      if (branch) await more(branch);
      return;
    }
    if (atCapacity) return;
    const page = await request(key, () =>
      queryClient.fetchQuery(
        operations.explore.queryOptions({ root: ref, depth: 1 }),
      ),
    );
    if (page && version === generation.current) {
      setExpanded((old) => new Set(old).add(key));
      setCounts((old) => {
        const next = new Map(old);
        for (const branch of page.branches)
          if (graphRefKey(branch.root) === key)
            next.set(
              graphBranchKey(branch.root, branch.relationshipKey),
              Math.min(branch.items.length, GRAPH_BRANCH_PAGE_SIZE),
            );
        return next;
      });
    }
  };
  const addRoot = async (ref: EntityRef) => {
    const version = generation.current;
    const key = graphRefKey(ref);
    if (
      key === rootKey ||
      extraRoots.some((item) => graphRefKey(item) === key)
    ) {
      select(key);
      return;
    }
    if (atCapacity) return;
    const page = await request(`root:${key}`, () =>
      queryClient.fetchQuery(
        operations.explore.queryOptions({ root: ref, depth: 1 }),
      ),
    );
    if (page && version === generation.current) {
      setExtraRoots((old) =>
        old.some((item) => graphRefKey(item) === key) ? old : [...old, ref],
      );
      setExpanded((old) => new Set(old).add(key));
      setCounts((old) => {
        const next = new Map(old);
        for (const branch of page.branches)
          if (graphRefKey(branch.root) === key && branch.totalCount === 1)
            next.set(graphBranchKey(branch.root, branch.relationshipKey), 1);
        return next;
      });
      select(key);
    }
  };
  const removeRoot = (key: string) => {
    const nextRoots = extraRoots.filter((item) => graphRefKey(item) !== key);
    setExtraRoots(nextRoots);
    const projection = projectGraphMap(
      data,
      root,
      counts,
      pathEdges,
      showSiblings,
      nextRoots,
    );
    if (!projection.nodes.some((node) => graphRefKey(node) === selected))
      select(rootKey);
  };
  const more = async (branch: EntityGraphBranch) => {
    const version = generation.current;
    const key = graphBranchKey(branch.root, branch.relationshipKey);
    const intent = branchIntent.current.get(key);
    const count = graphBranchCount(branch, counts, root, showSiblings);
    const desired = Math.min(branch.totalCount, count + GRAPH_BRANCH_PAGE_SIZE);
    if (branch.items.length >= desired || branch.nextOffset === null) {
      setCounts((old) => new Map(old).set(key, desired));
      return;
    }
    if (atCapacity) return;
    const page = await request(key, () =>
      queryClient.fetchQuery(
        operations.graph.queryOptions({
          roots: [branch.root],
          relationshipKeys: [branch.relationshipKey],
          offset: branch.nextOffset ?? 0,
          limit: GRAPH_BRANCH_PAGE_SIZE,
        }),
      ),
    );
    if (
      page &&
      version === generation.current &&
      intent === branchIntent.current.get(key)
    )
      setCounts((old) => new Map(old).set(key, desired));
  };
  const collapse = (branch: EntityGraphBranch) => {
    const key = graphBranchKey(branch.root, branch.relationshipKey);
    branchIntent.current.set(key, (branchIntent.current.get(key) ?? 0) + 1);
    const next = new Map(counts).set(key, 0);
    const projection = projectGraphMap(
      data,
      root,
      next,
      pathEdges,
      showSiblings,
      extraRoots,
    );
    if (!projection.nodes.some((node) => graphRefKey(node) === selected))
      select(graphRefKey(branch.root));
    setCounts(next);
  };
  const restart = () => {
    setShowSiblings(false);
    setExtraRoots([]);
    generation.current++;
    pending.current.clear();
    branchIntent.current.clear();
    setExpansionPages(undefined);
    setCounts(new Map());
    setPathPage(undefined);
    setExpanded(new Set());
    setHistory({ trail: [rootKey], cursor: 0 });
    setSelected(rootKey);
    setBusy(new Set());
    setErrors(new Map());
  };
  const collapseAll = () => {
    generation.current++;
    pending.current.clear();
    branchIntent.current.clear();
    setBusy(new Set());
    setErrors(new Map());
    setShowSiblings(false);
    setCounts(
      new Map(
        data.branches.map((branch) => [
          graphBranchKey(branch.root, branch.relationshipKey),
          0,
        ]),
      ),
    );
    setPathPage(undefined);
    select(rootKey);
  };
  const toggleSiblings = () => {
    const next = !showSiblings;
    const nextCounts = next
      ? new Map([...counts].filter(([, count]) => count > 0))
      : counts;
    setCounts(nextCounts);
    setShowSiblings(next);
    if (
      !projectGraphMap(
        data,
        root,
        nextCounts,
        pathEdges,
        next,
        extraRoots,
      ).nodes.some((node) => graphRefKey(node) === selected)
    )
      select(rootKey);
  };
  const clearPath = () => {
    setPathPage(undefined);
    if (
      !projectGraphMap(
        data,
        root,
        counts,
        new Set(),
        showSiblings,
        extraRoots,
      ).nodes.some((node) => graphRefKey(node) === selected)
    )
      select(rootKey);
  };
  return {
    clearPath,
    restart,
    applyPath,
    initial,
    loading,
    data,
    map,
    counts,
    selected,
    select,
    history,
    canGoBack,
    canGoForward,
    back,
    expanded,
    extraRoots,
    addRoot,
    removeRoot,
    busy,
    errors,
    atCapacity,
    expand,
    more,
    collapse,
    collapseAll,
    showSiblings,
    toggleSiblings,
  };
}
