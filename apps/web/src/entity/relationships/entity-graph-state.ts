import { entityRefKey, type EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphEdge,
  EntityGraphOutput,
} from "@cubby/schemas/entity-graph";

export const GRAPH_NODE_LIMIT = 500;
export const GRAPH_EDGE_LIMIT = 1_000;
export const GRAPH_BRANCH_PAGE_SIZE = 12;
export const GRAPH_VISIT_LIMIT = 32;
export const graphRefKey = (ref: EntityRef) =>
  entityRefKey(ref.entityKind, ref.entityId);
export const graphBranchKey = (root: EntityRef, relationshipKey: string) =>
  `${graphRefKey(root)}:${relationshipKey}`;

export interface GraphVisitHistory {
  trail: string[];
  cursor: number;
}

/** Browser-like history: repeated visits matter and a new choice drops forward history. */
export function visitGraphRecord(
  history: GraphVisitHistory,
  key: string,
): GraphVisitHistory {
  const trail = [...history.trail.slice(0, history.cursor + 1), key].slice(
    -GRAPH_VISIT_LIMIT,
  );
  return { trail, cursor: trail.length - 1 };
}

/** Merge expansion pages without turning shared records into duplicate nodes. */
export function mergeGraphPages(
  pages: readonly EntityGraphOutput[],
): EntityGraphOutput {
  const nodes = new Map<string, EntityGraphOutput["nodes"][number]>();
  const edges = new Map<string, EntityGraphEdge>();
  const branches = new Map<string, EntityGraphOutput["branches"][number]>();
  let truncated = false;
  for (const page of pages) {
    truncated ||= page.truncated;
    for (const node of page.nodes) {
      const key = graphRefKey(node);
      if (nodes.has(key) || nodes.size < GRAPH_NODE_LIMIT) nodes.set(key, node);
      else truncated = true;
    }
    for (const edge of page.edges) {
      if (edges.has(edge.id) || edges.size < GRAPH_EDGE_LIMIT)
        edges.set(edge.id, edge);
      else truncated = true;
    }
    for (const branch of page.branches) {
      const key = graphBranchKey(branch.root, branch.relationshipKey);
      const previous = branches.get(key);
      const items = new Map(
        [...(previous?.items ?? []), ...branch.items].map((ref) => [
          graphRefKey(ref),
          ref,
        ]),
      );
      branches.set(key, {
        ...branch,
        items: [...items.values()],
        edgeIds: [
          ...new Set([...(previous?.edgeIds ?? []), ...branch.edgeIds]),
        ],
      });
    }
  }
  const retainedEdges = [...edges.values()].filter(
    (edge) =>
      nodes.has(graphRefKey(edge.source)) &&
      nodes.has(graphRefKey(edge.target)),
  );
  const retainedEdgeIds = new Set(retainedEdges.map((edge) => edge.id));
  return {
    nodes: [...nodes.values()],
    edges: retainedEdges,
    branches: [...branches.values()]
      .filter((branch) => nodes.has(graphRefKey(branch.root)))
      .map((branch) => ({
        ...branch,
        items: branch.items.filter((ref) => nodes.has(graphRefKey(ref))),
        edgeIds: branch.edgeIds.filter((id) => retainedEdgeIds.has(id)),
      })),
    truncated,
  };
}
