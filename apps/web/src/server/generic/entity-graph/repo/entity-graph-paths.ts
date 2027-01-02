import { entityRefKey, type EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphPathsInput,
  EntityGraphPathsOutput,
} from "@cubby/schemas/entity-graph";
import { chunk } from "es-toolkit";

import type { Database } from "~/server/db";
import { searchEntityGraphPaths } from "~/server/generic/entity-graph/repo/entity-graph-path-search";

import {
  isGraphDeadlineError,
  readEntityGraph,
  withGraphDeadlineTransaction,
} from "./entity-graph";

const uniqueRefs = (refs: readonly EntityRef[]): EntityRef[] => [
  ...new Map(
    refs.map((ref) => [entityRefKey(ref.entityKind, ref.entityId), ref]),
  ).values(),
];

/** Find and hydrate up to three shortest path candidates through live edges. */
export async function getEntityGraphPaths(
  db: Database,
  input: EntityGraphPathsInput,
): Promise<EntityGraphPathsOutput> {
  try {
    return await withGraphDeadlineTransaction(
      db,
      async ({ tx, beforeQuery, remainingMs }) => {
        const result = await searchEntityGraphPaths(
          input.start,
          input.destination,
          async (roots, offset, limit) => {
            try {
              const graph = await readEntityGraph(
                tx,
                { roots: [...roots], offset, limit },
                { includeImages: false, beforeQuery },
              );
              const nextOffsets = graph.branches.flatMap((branch) =>
                branch.nextOffset === null ? [] : [branch.nextOffset],
              );
              return {
                nodes: graph.nodes,
                edges: graph.edges,
                nextOffset:
                  nextOffsets.length === 0 ? null : Math.max(...nextOffsets),
                budgetExceeded: graph.truncated,
              };
            } catch (error) {
              if (!isGraphDeadlineError(error)) throw error;
              return {
                nodes: [],
                edges: [],
                nextOffset: null,
                budgetExceeded: true,
              };
            }
          },
          { limits: { deadlineMs: remainingMs() } },
        );
        const refs = uniqueRefs(result.paths.flatMap((path) => path.nodeRefs));
        if (refs.length === 0) return { nodes: [], ...result };

        const hydratedPages = [];
        for (const roots of chunk(refs, 25)) {
          hydratedPages.push(
            await readEntityGraph(
              tx,
              { roots, relationshipKeys: [] },
              { includeImages: true, beforeQuery },
            ),
          );
        }
        const hydrated = hydratedPages.flatMap((page) => page.nodes);
        const liveKeys = new Set(
          hydrated.map((node) => entityRefKey(node.entityKind, node.entityId)),
        );
        const paths = result.paths.filter((path) =>
          path.nodeRefs.every((ref) =>
            liveKeys.has(entityRefKey(ref.entityKind, ref.entityId)),
          ),
        );
        const nodeKeys = new Set(
          paths.flatMap((path) =>
            path.nodeRefs.map((ref) =>
              entityRefKey(ref.entityKind, ref.entityId),
            ),
          ),
        );
        const edgeIds = new Set(paths.flatMap((path) => path.edgeIds));
        return {
          nodes: hydrated.filter((node) =>
            nodeKeys.has(entityRefKey(node.entityKind, node.entityId)),
          ),
          edges: result.edges.filter((edge) => edgeIds.has(edge.id)),
          paths,
          completion: result.completion,
          shortestPathCertain: result.shortestPathCertain,
        };
      },
    );
  } catch (error) {
    if (!isGraphDeadlineError(error)) throw error;
    return {
      nodes: [],
      edges: [],
      paths: [],
      completion: "budget-limit",
      shortestPathCertain: false,
    };
  }
}
