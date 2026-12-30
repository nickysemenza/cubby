import { entityRefKey, type EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphBranch,
  EntityGraphEdge,
  EntityGraphExploreInput,
  EntityGraphExploreOutput,
  EntityGraphNode,
  EntityGraphOutput,
  EntityGraphPath,
} from "@cubby/schemas/entity-graph";
import { sql } from "drizzle-orm";
import { chunk } from "es-toolkit";

import type { Database } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { isStatementTimeout } from "~/server/errors/db-errors";

import { readEntityGraph } from "./entity-graph";

export type GraphExploreLimits = {
  maxNodes: number;
  maxEdges: number;
  maxReads: number;
  maxRootsPerRead: number;
  pageSize: number;
  deadlineMs: number;
  maxPathsPerNode: number;
};

const DEFAULT_LIMITS: GraphExploreLimits = {
  maxNodes: 500,
  maxEdges: 1_000,
  maxReads: 32,
  maxRootsPerRead: 25,
  pageSize: 12,
  deadlineMs: 10_000,
  maxPathsPerNode: 3,
};

type GraphExploreReader = (
  roots: readonly EntityRef[],
  pageSize: number,
) => Promise<EntityGraphOutput>;

type GraphExploreCountsReader = (
  roots: readonly EntityRef[],
) => Promise<EntityGraphOutput>;

type Visit = {
  distance: number;
  paths: EntityGraphPath[];
};

const pathRecordKey = (path: EntityGraphPath): string =>
  path.nodeRefs
    .map((ref) => entityRefKey(ref.entityKind, ref.entityId))
    .join(">");

const pathKey = (path: EntityGraphPath): string =>
  `${pathRecordKey(path)}|${path.edgeIds.join(">")}`;

const addPath = (
  visit: Visit,
  path: EntityGraphPath,
  maxPaths: number,
): boolean => {
  // Equal endpoints can have different evidence (an Expense and a Task).
  if (visit.paths.some((candidate) => pathKey(candidate) === pathKey(path)))
    return true;
  visit.paths.push(path);
  visit.paths.sort((left, right) =>
    pathKey(left).localeCompare(pathKey(right)),
  );
  const complete = visit.paths.length <= maxPaths;
  visit.paths.splice(maxPaths);
  return complete;
};

const branchKey = (branch: EntityGraphBranch): string =>
  `${entityRefKey(branch.root.entityKind, branch.root.entityId)}|${branch.relationshipKey}`;

const uniqueBranches = (
  branches: readonly EntityGraphBranch[],
  nodeKeys: ReadonlySet<string>,
  edges: ReadonlyMap<string, EntityGraphEdge>,
  allSeenEdges: ReadonlyMap<string, EntityGraphEdge>,
): EntityGraphBranch[] => [
  ...new Map<string, EntityGraphBranch>(
    branches.map((branch): [string, EntityGraphBranch] => {
      const firstOmitted = branch.items.findIndex((item) => {
        const itemKey = entityRefKey(item.entityKind, item.entityId);
        if (!nodeKeys.has(itemKey)) return true;
        let hasIncidentRetained = false;
        for (const id of branch.edgeIds) {
          const edge = edges.get(id) ?? allSeenEdges.get(id);
          if (
            edge === undefined ||
            ![edge.source, edge.target].some(
              (endpoint) =>
                entityRefKey(endpoint.entityKind, endpoint.entityId) ===
                itemKey,
            )
          ) {
            continue;
          }
          if (!edges.has(id)) return true;
          hasIncidentRetained = true;
        }
        return !hasIncidentRetained;
      });
      const items =
        firstOmitted < 0 ? branch.items : branch.items.slice(0, firstOmitted);
      const itemKeys = new Set(
        items.map((item) => entityRefKey(item.entityKind, item.entityId)),
      );
      return [
        branchKey(branch),
        {
          ...branch,
          items,
          edgeIds: branch.edgeIds.filter((id) => {
            const edge = edges.get(id);
            return (
              edge !== undefined &&
              [edge.source, edge.target].some((endpoint) =>
                itemKeys.has(
                  entityRefKey(endpoint.entityKind, endpoint.entityId),
                ),
              )
            );
          }),
          nextOffset: firstOmitted < 0 ? branch.nextOffset : firstOmitted,
        },
      ];
    }),
  ).values(),
];

const addBranchCounts = (
  counts: Map<string, number>,
  branches: readonly EntityGraphBranch[],
  allowedRoots?: ReadonlySet<string>,
) => {
  const unique = new Map<string, EntityGraphBranch>(
    branches.map((branch) => [branchKey(branch), branch]),
  );
  for (const branch of unique.values()) {
    const key = entityRefKey(branch.root.entityKind, branch.root.entityId);
    if (allowedRoots && !allowedRoots.has(key)) continue;
    counts.set(key, (counts.get(key) ?? 0) + branch.totalCount);
  }
};

async function enrichConnectionCounts(
  connectionCounts: Map<string, number>,
  unexpandedRoots: readonly EntityRef[],
  readCounts: GraphExploreCountsReader,
  budget: {
    reads: number;
    maxReads: number;
    maxRootsPerRead: number;
    deadline: number;
    now: () => number;
  },
): Promise<void> {
  let reads = budget.reads;
  for (const batch of chunk(unexpandedRoots, budget.maxRootsPerRead)) {
    if (reads >= budget.maxReads || budget.now() >= budget.deadline) break;
    reads += 1;
    try {
      const countGraph = await readCounts(batch);
      const batchKeys = new Set(
        batch.map((item) => entityRefKey(item.entityKind, item.entityId)),
      );
      addBranchCounts(connectionCounts, countGraph.branches, batchKeys);
      if (countGraph.truncated) break;
    } catch {
      // SILENT: connection counts are best-effort enrichment and must not fail exploration.
      break;
    }
  }
}

/**
 * Bounded breadth-first exploration. A branch page is intentionally read once:
 * its next offset is returned for an explicit client expansion instead of
 * letting one broad relationship consume the aggregate budget.
 */
// Frontier batching, alternate shortest routes, cycles, and four independent
// completion causes share one state machine so partial output stays honest.
export async function exploreEntityGraph(
  root: EntityRef,
  requestedDepth: 1 | 2 | 3 | 4,
  readFrontier: GraphExploreReader,
  options: {
    limits?: Partial<GraphExploreLimits>;
    now?: () => number;
    readCounts?: GraphExploreCountsReader;
  } = {},
): Promise<EntityGraphExploreOutput> {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const deadline = now() + limits.deadlineMs;
  const rootKey = entityRefKey(root.entityKind, root.entityId);
  const acceptedRefs = new Set([rootKey]);
  const expandedRoots = new Set<string>();
  const nodes = new Map<string, EntityGraphNode>();
  const edges = new Map<string, EntityGraphEdge>();
  const allSeenEdges = new Map<string, EntityGraphEdge>();
  const branches: EntityGraphBranch[] = [];
  const visits = new Map<string, Visit>([
    [rootKey, { distance: 0, paths: [{ nodeRefs: [root], edgeIds: [] }] }],
  ]);
  let frontier = [root];
  let frontierDepth = 0;
  let reachedDepth = 0;
  let reads = 0;
  let budgetReached = false;
  let pathBudgetReached = false;
  let paginationReached = false;

  while (frontier.length > 0 && frontierDepth < requestedDepth) {
    const next = new Map<string, EntityRef>();
    for (const batch of chunk(frontier, limits.maxRootsPerRead)) {
      if (reads >= limits.maxReads || now() >= deadline) {
        budgetReached = true;
        break;
      }
      reads += 1;
      const graph = await readFrontier(batch, limits.pageSize);
      if (graph.truncated) {
        budgetReached = true;
      } else {
        for (const item of batch) {
          expandedRoots.add(entityRefKey(item.entityKind, item.entityId));
        }
      }
      for (const branch of graph.branches) {
        branches.push(branch);
        if (branch.nextOffset !== null) paginationReached = true;
      }
      for (const node of graph.nodes) {
        const key = entityRefKey(node.entityKind, node.entityId);
        if (!acceptedRefs.has(key)) {
          if (acceptedRefs.size >= limits.maxNodes) {
            budgetReached = true;
            continue;
          }
          acceptedRefs.add(key);
        }
        nodes.set(key, node);
      }

      const batchKeys = new Set(
        batch.map((item) => entityRefKey(item.entityKind, item.entityId)),
      );
      for (const edge of [...graph.edges].sort((left, right) =>
        left.id.localeCompare(right.id),
      )) {
        allSeenEdges.set(edge.id, edge);
        const sourceKey = entityRefKey(
          edge.source.entityKind,
          edge.source.entityId,
        );
        const targetKey = entityRefKey(
          edge.target.entityKind,
          edge.target.entityId,
        );
        if (!acceptedRefs.has(sourceKey) || !acceptedRefs.has(targetKey)) {
          budgetReached = true;
          continue;
        }
        if (!edges.has(edge.id) && edges.size >= limits.maxEdges) {
          budgetReached = true;
          continue;
        }
        edges.set(edge.id, edge);
        const orientations: [string, EntityRef][] = [];
        if (batchKeys.has(sourceKey))
          orientations.push([sourceKey, edge.target]);
        if (batchKeys.has(targetKey))
          orientations.push([targetKey, edge.source]);
        for (const [fromKey, neighbor] of orientations) {
          const from = visits.get(fromKey);
          if (!from || from.distance !== frontierDepth) continue;
          const neighborKey = entityRefKey(
            neighbor.entityKind,
            neighbor.entityId,
          );
          const distance = frontierDepth + 1;
          let visit = visits.get(neighborKey);
          if (!visit) {
            visit = { distance, paths: [] };
            visits.set(neighborKey, visit);
            next.set(neighborKey, neighbor);
            reachedDepth = Math.max(reachedDepth, distance);
          }
          if (visit.distance !== distance) continue;
          for (const path of from.paths) {
            if (
              path.nodeRefs.some(
                (ref) =>
                  entityRefKey(ref.entityKind, ref.entityId) === neighborKey,
              )
            ) {
              continue;
            }
            if (
              !addPath(
                visit,
                {
                  nodeRefs: [...path.nodeRefs, neighbor],
                  edgeIds: [...path.edgeIds, edge.id],
                },
                limits.maxPathsPerNode,
              )
            )
              pathBudgetReached = true;
          }
        }
      }
      if (budgetReached) break;
    }
    frontier = [...next.values()].sort((left, right) =>
      entityRefKey(left.entityKind, left.entityId).localeCompare(
        entityRefKey(right.entityKind, right.entityId),
      ),
    );
    frontierDepth += 1;
    if (budgetReached) break;
  }

  const candidateNodeKeys = new Set(nodes.keys());
  const candidateEdges = [...edges.values()].filter(
    (edge) =>
      candidateNodeKeys.has(
        entityRefKey(edge.source.entityKind, edge.source.entityId),
      ) &&
      candidateNodeKeys.has(
        entityRefKey(edge.target.entityKind, edge.target.entityId),
      ),
  );
  const candidateEdgeIds = new Set(candidateEdges.map((edge) => edge.id));
  const paths = [...visits.entries()]
    .filter(([key]) => key !== rootKey && candidateNodeKeys.has(key))
    .flatMap(([, visit]) => visit.paths)
    .filter((path) => path.edgeIds.every((id) => candidateEdgeIds.has(id)))
    .sort(
      (left, right) =>
        left.edgeIds.length - right.edgeIds.length ||
        pathKey(left).localeCompare(pathKey(right)),
    );
  const retainedNodeKeys = new Set(
    paths
      .flatMap((path) => path.nodeRefs)
      .map((ref) => entityRefKey(ref.entityKind, ref.entityId)),
  );
  if (nodes.has(rootKey)) retainedNodeKeys.add(rootKey);
  const retainedEdges = candidateEdges.filter(
    (edge) =>
      retainedNodeKeys.has(
        entityRefKey(edge.source.entityKind, edge.source.entityId),
      ) &&
      retainedNodeKeys.has(
        entityRefKey(edge.target.entityKind, edge.target.entityId),
      ),
  );
  const retainedEdgesById = new Map(
    retainedEdges.map((edge) => [edge.id, edge]),
  );
  const retainedBranches = uniqueBranches(
    branches,
    retainedNodeKeys,
    retainedEdgesById,
    allSeenEdges,
  );
  const connectionCounts = new Map<string, number>();
  addBranchCounts(connectionCounts, retainedBranches, retainedNodeKeys);
  if (options.readCounts) {
    const unexpandedRoots = [...nodes.entries()]
      .filter(
        ([key]) =>
          retainedNodeKeys.has(key) &&
          !expandedRoots.has(key) &&
          !connectionCounts.has(key),
      )
      .map(([, node]): EntityRef => ({
        entityKind: node.entityKind,
        entityId: node.entityId,
      }));
    if (unexpandedRoots.length > 0) {
      await enrichConnectionCounts(
        connectionCounts,
        unexpandedRoots,
        options.readCounts,
        {
          reads,
          maxReads: limits.maxReads,
          maxRootsPerRead: limits.maxRootsPerRead,
          deadline,
          now,
        },
      );
    }
  }
  const status =
    budgetReached || pathBudgetReached
      ? "budget-limit"
      : paginationReached
        ? "pagination-limit"
        : frontier.length > 0 && frontierDepth >= requestedDepth
          ? "depth-limit"
          : "exhausted";

  return {
    nodes: [...nodes.entries()]
      .filter(([key]) => retainedNodeKeys.has(key))
      .map(([key, node]) => {
        const connectionCount = connectionCounts.get(key);
        return connectionCount === undefined
          ? node
          : { ...node, connectionCount };
      }),
    edges: retainedEdges,
    branches: retainedBranches,
    truncated: status !== "exhausted",
    paths,
    completion: { status, requestedDepth, reachedDepth },
  };
}

const DEADLINE_MS = 10_000;
class GraphExploreDeadlineError extends Error {}

/** Explore a live entity neighborhood within one bounded transaction. */
export async function getEntityGraphExplore(
  db: Database,
  input: EntityGraphExploreInput,
): Promise<EntityGraphExploreOutput> {
  const requestedDepth = input.depth ?? 1;
  const deadline = Date.now() + DEADLINE_MS;
  try {
    return await withTransaction(db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('statement_timeout', ${String(DEADLINE_MS)}, true)`,
      );
      let appliedTimeoutMs = DEADLINE_MS;
      const beforeQuery = async () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new GraphExploreDeadlineError();
        if (appliedTimeoutMs - remaining < 500) return;
        await tx.execute(
          sql`SELECT set_config('statement_timeout', ${String(remaining)}, true)`,
        );
        appliedTimeoutMs = remaining;
      };
      return exploreEntityGraph(
        input.root,
        requestedDepth,
        async (roots, pageSize) => {
          try {
            return await readEntityGraph(
              tx,
              { roots: [...roots], offset: 0, limit: pageSize },
              {
                includeImages: true,
                beforeQuery,
                isImageHydrationDeadline: (error) =>
                  error instanceof GraphExploreDeadlineError ||
                  isStatementTimeout(error),
              },
            );
          } catch (error) {
            if (
              !(error instanceof GraphExploreDeadlineError) &&
              !isStatementTimeout(error)
            ) {
              throw error;
            }
            return {
              nodes: [],
              edges: [],
              branches: [],
              truncated: true,
            };
          }
        },
        {
          limits: { deadlineMs: Math.max(0, deadline - Date.now()) },
          readCounts: async (roots) => {
            try {
              return await readEntityGraph(
                tx,
                { roots: [...roots], offset: 0, limit: 0 },
                { includeImages: false, beforeQuery },
              );
            } catch (error) {
              if (
                !(error instanceof GraphExploreDeadlineError) &&
                !isStatementTimeout(error)
              ) {
                throw error;
              }
              return {
                nodes: [],
                edges: [],
                branches: [],
                truncated: true,
              };
            }
          },
        },
      );
    });
  } catch (error) {
    if (
      !(error instanceof GraphExploreDeadlineError) &&
      !isStatementTimeout(error)
    ) {
      throw error;
    }
    return {
      nodes: [],
      edges: [],
      branches: [],
      truncated: true,
      paths: [],
      completion: {
        status: "budget-limit",
        requestedDepth,
        reachedDepth: 0,
      },
    };
  }
}
