import { entityRefKey, type EntityRef } from "@cubby/schemas/entity";
import type {
  EntityGraphPathsInput,
  EntityGraphPathsOutput,
} from "@cubby/schemas/entity-graph";
import { sql } from "drizzle-orm";
import { chunk } from "es-toolkit";

import type { Database } from "~/server/db";
import { withTransaction } from "~/server/db/helpers/core";
import { isStatementTimeout } from "~/server/errors/db-errors";
import { searchEntityGraphPaths } from "~/server/generic/entity-graph/repo/entity-graph-path-search";

import { readEntityGraph } from "./entity-graph";

const uniqueRefs = (refs: readonly EntityRef[]): EntityRef[] => [
  ...new Map(
    refs.map((ref) => [entityRefKey(ref.entityKind, ref.entityId), ref]),
  ).values(),
];

const DEADLINE_MS = 10_000;
class GraphPathDeadlineError extends Error {}

/** Find and hydrate up to three shortest path candidates through live edges. */
export async function getEntityGraphPaths(
  db: Database,
  input: EntityGraphPathsInput,
): Promise<EntityGraphPathsOutput> {
  const deadline = Date.now() + DEADLINE_MS;
  try {
    return await withTransaction(db, async (tx) => {
      await tx.execute(
        sql`SELECT set_config('statement_timeout', ${String(DEADLINE_MS)}, true)`,
      );
      let appliedTimeoutMs = DEADLINE_MS;
      const beforeQuery = async () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new GraphPathDeadlineError();
        if (appliedTimeoutMs - remaining < 500) return;
        await tx.execute(
          sql`SELECT set_config('statement_timeout', ${String(remaining)}, true)`,
        );
        appliedTimeoutMs = remaining;
      };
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
            if (
              !(error instanceof GraphPathDeadlineError) &&
              !isStatementTimeout(error)
            ) {
              throw error;
            }
            return {
              nodes: [],
              edges: [],
              nextOffset: null,
              budgetExceeded: true,
            };
          }
        },
        { limits: { deadlineMs: Math.max(0, deadline - Date.now()) } },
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
    });
  } catch (error) {
    if (
      !(error instanceof GraphPathDeadlineError) &&
      !isStatementTimeout(error)
    ) {
      throw error;
    }
    return {
      nodes: [],
      edges: [],
      paths: [],
      completion: "budget-limit",
      shortestPathCertain: false,
    };
  }
}
