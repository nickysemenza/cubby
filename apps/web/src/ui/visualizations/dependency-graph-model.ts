/**
 * Presentation-only graph operations shared by entity graph viewers.
 * Dependency edges point from the prerequisite to the dependent; relationship
 * edges retain the direction declared by the relationship manifest.
 */
export interface GraphNode {
  id: string;
  name: string;
  /** An entity kind, used for a stable node class and the graph legend. */
  kind?: string;
  /** Human-readable entity label when a kind is not sufficient presentation. */
  kindLabel?: string;
  metadata?: string[];
  parentId?: string | null;
  parentName?: string;
  locations?: string[];
  completed?: boolean;
  overdue?: boolean;
  external?: boolean;
  /** Detail navigation is optional for graph-only records. */
  href?: string;
  imageUrl?: string;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: "hierarchy" | "dependency" | "relationship";
  /** Optional domain vocabulary, for example recipe dependency edges use "uses". */
  label?: string;
  /**
   * Stable identity for parallel edges. Relationship data should use the
   * declared relationship key (or a source-qualified edge id) so distinct
   * manifest relationships between the same records remain visible.
   */
  id?: string;
  relationshipKey?: string;
  key?: string;
  sourceKey?: string;
  provenance?: string[];
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface GraphFilters {
  focus?: string;
  workKind?: "all" | "project" | "task";
  direction: "all" | "upstream" | "downstream";
  hideCompleted: boolean;
  hideUnconnected: boolean;
  reduceEdges: boolean;
  grouped: boolean;
  groupByLocation?: boolean;
  location?: string;
}

export interface PreparedGraph extends GraphData {
  /** Nodes which participate in a dependency cycle, including self-loops. */
  cycleIds: string[];
  hiddenNodeCount: number;
  removedEdgeCount: number;
  /** Stable dependency levels. Nodes in a cycle intentionally share a level. */
  levels: Record<string, number>;
}

const edgeKey = (edge: GraphEdge) =>
  `${edge.kind}\u0000${edge.source}\u0000${edge.target}\u0000${edge.id ?? edge.relationshipKey ?? edge.key ?? edge.label ?? ""}`;

export const graphEdgeIdentity = (edge: GraphEdge) => edge.id ?? edgeKey(edge);

/** Keep exploration local without discarding the caller's accumulated graph. */
export function neighborhoodGraph(
  graph: PreparedGraph,
  root: string,
): PreparedGraph {
  const edges = graph.edges.filter(
    (edge) => edge.source === root || edge.target === root,
  );
  const ids = new Set([
    root,
    ...edges.flatMap((edge) => [edge.source, edge.target]),
  ]);
  const nodes = graph.nodes.filter((node) => ids.has(node.id));
  return {
    ...graph,
    nodes,
    edges,
    hiddenNodeCount: graph.hiddenNodeCount + graph.nodes.length - nodes.length,
  };
}

function graphEdges(data: GraphData, nodeIds: Set<string>): GraphEdge[] {
  const seen = new Set<string>();
  return data.edges.filter((edge) => {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) return false;
    const key = edgeKey(edge);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function dependencyReachable(
  edges: readonly GraphEdge[],
  start: string,
  direction: GraphFilters["direction"],
): Set<string> {
  const included = new Set([start]);
  // "Both directions" is the union of each directed traversal. A single
  // undirected walk would incorrectly zig-zag from an upstream blocker into a
  // different downstream branch.
  if (direction === "all") {
    for (const id of dependencyReachable(edges, start, "upstream"))
      included.add(id);
    for (const id of dependencyReachable(edges, start, "downstream"))
      included.add(id);
    return included;
  }
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.kind !== "dependency") continue;
    const from = direction === "upstream" ? edge.target : edge.source;
    const to = direction === "upstream" ? edge.source : edge.target;
    const values = next.get(from) ?? [];
    values.push(to);
    next.set(from, values);
  }
  const pending = [start];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current == null) continue;
    for (const id of next.get(current) ?? []) {
      if (!included.has(id)) {
        included.add(id);
        pending.push(id);
      }
    }
  }
  return included;
}

function withAncestors(
  ids: ReadonlySet<string>,
  nodeById: Map<string, GraphNode>,
) {
  const result = new Set(ids);
  const pending = Array.from(result);
  while (pending.length > 0) {
    const id = pending.pop();
    if (id == null) continue;
    const parentId = nodeById.get(id)?.parentId;
    if (parentId != null && nodeById.has(parentId) && !result.has(parentId)) {
      result.add(parentId);
      pending.push(parentId);
    }
  }
  return result;
}

/** Tarjan's algorithm, with input order preserved for deterministic layout. */
function stronglyConnectedComponents(
  ids: string[],
  edges: readonly GraphEdge[],
) {
  const outgoing = new Map<string, string[]>();
  for (const id of ids) outgoing.set(id, []);
  for (const edge of edges) {
    if (edge.kind === "dependency")
      outgoing.get(edge.source)?.push(edge.target);
  }
  let index = 0;
  const indexById = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];
  const visit = (id: string) => {
    indexById.set(id, index);
    lowlink.set(id, index);
    index += 1;
    stack.push(id);
    onStack.add(id);
    for (const target of outgoing.get(id) ?? []) {
      if (!indexById.has(target)) {
        visit(target);
        lowlink.set(
          id,
          Math.min(lowlink.get(id) ?? 0, lowlink.get(target) ?? 0),
        );
      } else if (onStack.has(target)) {
        lowlink.set(
          id,
          Math.min(lowlink.get(id) ?? 0, indexById.get(target) ?? 0),
        );
      }
    }
    if (lowlink.get(id) !== indexById.get(id)) return;
    const component: string[] = [];
    let member: string | undefined;
    do {
      member = stack.pop();
      if (member == null) break;
      onStack.delete(member);
      component.push(member);
    } while (member !== id);
    components.push(component.reverse());
  };
  for (const id of ids) if (!indexById.has(id)) visit(id);
  return components;
}

function dependencyAnalysis(nodes: GraphNode[], edges: readonly GraphEdge[]) {
  const components = stronglyConnectedComponents(
    nodes.map((node) => node.id),
    edges,
  );
  const componentById = new Map<string, number>();
  components.forEach((component, index) => {
    component.forEach((id) => componentById.set(id, index));
  });
  const selfLoops = new Set(
    edges
      .filter(
        (edge) => edge.kind === "dependency" && edge.source === edge.target,
      )
      .map((edge) => edge.source),
  );
  const cycleIds = components
    .filter(
      (component) => component.length > 1 || selfLoops.has(component[0] ?? ""),
    )
    .flat();
  const cyclic = new Set(cycleIds);
  const successors = new Map<number, Set<number>>();
  const indegree = new Map<number, number>();
  components.forEach((_, index) => indegree.set(index, 0));
  for (const edge of edges) {
    if (edge.kind !== "dependency") continue;
    const source = componentById.get(edge.source);
    const target = componentById.get(edge.target);
    if (source == null || target == null || source === target) continue;
    const values = successors.get(source) ?? new Set<number>();
    if (!values.has(target)) {
      values.add(target);
      successors.set(source, values);
      indegree.set(target, (indegree.get(target) ?? 0) + 1);
    }
  }
  const queue = components
    .map((_, index) => index)
    .filter((index) => indegree.get(index) === 0);
  const componentLevels = new Map<number, number>(queue.map((id) => [id, 0]));
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor];
    if (current == null) continue;
    const level = componentLevels.get(current) ?? 0;
    for (const target of successors.get(current) ?? []) {
      componentLevels.set(
        target,
        Math.max(componentLevels.get(target) ?? 0, level + 1),
      );
      indegree.set(target, (indegree.get(target) ?? 0) - 1);
      if (indegree.get(target) === 0) queue.push(target);
    }
  }
  const levels: Record<string, number> = {};
  components.forEach((component, index) => {
    for (const id of component) levels[id] = componentLevels.get(index) ?? 0;
  });
  return { cycleIds, cyclic, levels };
}

interface ReducedEdges {
  edges: GraphEdge[];
  removed: number;
}

interface CompletedVisibility {
  ids: Set<string>;
  contextIds: Set<string>;
}

function removeRedundantDependencies(
  edges: GraphEdge[],
  cyclic: Set<string>,
): ReducedEdges {
  const dependencies = edges.filter((edge) => edge.kind === "dependency");
  const removable = new Set<string>();
  for (const candidate of dependencies) {
    if (cyclic.has(candidate.source) || cyclic.has(candidate.target)) continue;
    const pending = [candidate.source];
    const visited = new Set([candidate.source]);
    let found = false;
    while (pending.length > 0 && !found) {
      const current = pending.pop();
      if (current == null) continue;
      for (const edge of dependencies) {
        if (
          edge === candidate ||
          edge.source !== current ||
          cyclic.has(edge.target)
        )
          continue;
        if (edge.target === candidate.target) {
          found = true;
          break;
        }
        if (!visited.has(edge.target)) {
          visited.add(edge.target);
          pending.push(edge.target);
        }
      }
    }
    if (found) removable.add(edgeKey(candidate));
  }
  return {
    edges: edges.filter((edge) => !removable.has(edgeKey(edge))),
    removed: removable.size,
  };
}

function selectedNodeIds(
  allIds: Set<string>,
  edges: GraphEdge[],
  filters: GraphFilters,
  nodeById: Map<string, GraphNode>,
): Set<string> {
  if (filters.focus == null || !nodeById.has(filters.focus)) return allIds;
  return withAncestors(
    dependencyReachable(edges, filters.focus, filters.direction),
    nodeById,
  );
}

function completedVisibility(
  ids: Set<string>,
  nodeById: Map<string, GraphNode>,
  filters: GraphFilters,
): CompletedVisibility {
  if (!filters.hideCompleted) return { ids, contextIds: new Set() };
  const roots = new Set(
    [...ids].filter(
      (id) => !nodeById.get(id)?.completed || id === filters.focus,
    ),
  );
  const visible = withAncestors(roots, nodeById);
  return {
    ids: visible,
    contextIds: new Set(
      [...visible].filter((id) => nodeById.get(id)?.completed),
    ),
  };
}

function withoutUnconnected(
  ids: Set<string>,
  edges: GraphEdge[],
  filters: GraphFilters,
  contextIds: Set<string>,
): Set<string> {
  if (!filters.hideUnconnected) return ids;
  const connected = new Set(contextIds);
  for (const edge of edges) {
    connected.add(edge.source);
    connected.add(edge.target);
  }
  if (filters.focus != null && ids.has(filters.focus))
    connected.add(filters.focus);
  return connected;
}

export function prepareGraph(
  data: GraphData,
  filters: GraphFilters,
): PreparedGraph {
  const nodeById = new Map<string, GraphNode>();
  for (const node of data.nodes)
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  const allNodes = [...nodeById.values()];
  const allIds = new Set(nodeById.keys());
  const allEdges = graphEdges(data, allIds);
  const selected = selectedNodeIds(allIds, allEdges, filters, nodeById);
  const visible = completedVisibility(selected, nodeById, filters);
  if (filters.workKind && filters.workKind !== "all") {
    for (const id of visible.ids) {
      if (nodeById.get(id)?.kind !== filters.workKind) visible.ids.delete(id);
    }
  }
  if (filters.location !== undefined) {
    for (const id of visible.ids) {
      const locations = nodeById.get(id)?.locations ?? [];
      if (
        filters.location === ""
          ? locations.length > 0
          : !locations.includes(filters.location)
      )
        visible.ids.delete(id);
    }
  }
  const initialEdges = graphEdges(
    { nodes: allNodes, edges: allEdges },
    visible.ids,
  );
  const included = withoutUnconnected(
    visible.ids,
    initialEdges,
    filters,
    visible.contextIds,
  );
  const edges = graphEdges({ nodes: allNodes, edges: initialEdges }, included);
  const nodes = allNodes
    .filter((node) => included.has(node.id))
    .map((node) => ({
      ...node,
      parentName: node.parentId ? nodeById.get(node.parentId)?.name : undefined,
    }));
  const analysis = dependencyAnalysis(nodes, edges);
  const reduced = filters.reduceEdges
    ? removeRedundantDependencies(edges, analysis.cyclic)
    : { edges, removed: 0 };
  return {
    nodes,
    edges: reduced.edges,
    cycleIds: analysis.cycleIds,
    hiddenNodeCount: allNodes.length - nodes.length,
    removedEdgeCount: reduced.removed,
    levels: analysis.levels,
  };
}
