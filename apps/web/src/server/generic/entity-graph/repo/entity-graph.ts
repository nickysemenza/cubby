import {
  connectionCatalog,
  relationshipSources as localSources,
} from "@cubby/schemas/connected-views";
import {
  entityRefKey,
  type Entity,
  type EntityRef,
} from "@cubby/schemas/entity";
import {
  type EntityGraphBranch,
  type EntityGraphEdge,
  type EntityGraphInput,
  type EntityGraphNode,
  type EntityGraphOutput,
} from "@cubby/schemas/entity-graph";
import type { RelationshipProvenance } from "@cubby/schemas/entity-integrity";
import { allEntities, entityManifest } from "@cubby/schemas/entity-manifest";
import { matchesIncludeExclude } from "@cubby/schemas/filter-sentinel-fields";
import { sql, type SQL } from "drizzle-orm";
import { groupBy } from "es-toolkit";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { unwrapDb, withTransaction } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { textArrayParam } from "~/server/db/helpers/query";
import { resolveEntityDisplayImages } from "~/server/entity-kernel/repo/entity-display-image";
import { loadKernelScaffold } from "~/server/entity-kernel/scaffold-loader";
import { isStatementTimeout } from "~/server/errors/db-errors";
import { labelSql } from "~/server/generic/entity-graph/repo/record-label";
import {
  compileTraversal,
  createTraversalScope,
} from "~/server/generic/relatedness/repo/traversal";

const rowSchema = z.object({
  rootEntity: z.string(),
  rootId: z.string(),
  rootShortcode: z.string(),
  rootLabel: z.string(),
  rootMetadata: z.record(z.string(), z.string()),
  relationshipKey: z.string(),
  targetEntity: z.string().nullable(),
  targetId: z.string().nullable(),
  targetShortcode: z.string().nullable(),
  label: z.string().nullable(),
  metadata: z.record(z.string(), z.string()).nullable(),
  sourceKeys: z.array(z.string()).nullable(),
  totalCount: z.coerce.number().int().nonnegative(),
});

const MAX_GRAPH_NODES = 500;
const MAX_GRAPH_EDGES = 1_000;
const GRAPH_QUERY_DEADLINE_MS = 10_000;

class GraphQueryDeadlineError extends Error {}

export function isGraphDeadlineError(error: unknown): boolean {
  return error instanceof GraphQueryDeadlineError || isStatementTimeout(error);
}

/**
 * Run a multi-query entity-graph traversal inside a single transaction whose
 * `statement_timeout` ratchets down to the remaining wall-clock deadline.
 */
export function withGraphDeadlineTransaction<T>(
  db: Database,
  work: (context: {
    tx: DrizzleTransaction;
    beforeQuery: () => Promise<void>;
    remainingMs: () => number;
  }) => Promise<T>,
  deadlineMs = GRAPH_QUERY_DEADLINE_MS,
): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  return withTransaction(db, async (tx) => {
    await tx.execute(
      sql`SELECT set_config('statement_timeout', ${String(deadlineMs)}, true)`,
    );
    let appliedTimeoutMs = deadlineMs;
    const beforeQuery = async () => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new GraphQueryDeadlineError();
      if (appliedTimeoutMs - remaining < 500) return;
      await tx.execute(
        sql`SELECT set_config('statement_timeout', ${String(remaining)}, true)`,
      );
      appliedTimeoutMs = remaining;
    };
    return work({
      tx,
      beforeQuery,
      remainingMs: () => Math.max(0, deadline - Date.now()),
    });
  });
}

/**
 * Clip a graph branch at the first item whose node or incident edge was omitted
 * by node/edge budgets, keeping pagination (`nextOffset`) aligned with the
 * retained prefix.
 */
export function clipEntityGraphBranch(
  branch: EntityGraphBranch,
  options: {
    nodeKeys: ReadonlySet<string>;
    retainedEdges: ReadonlyMap<string, EntityGraphEdge>;
    allEdges?: ReadonlyMap<string, EntityGraphEdge>;
    requireIncidentEdge?: boolean;
    baseOffset?: number;
  },
): EntityGraphBranch {
  const { nodeKeys, retainedEdges, allEdges, requireIncidentEdge } = options;
  const firstOmitted = branch.items.findIndex((item) => {
    const itemKey = entityRefKey(item.entityKind, item.entityId);
    if (!nodeKeys.has(itemKey)) return true;
    let hasIncidentRetained = false;
    for (const id of branch.edgeIds) {
      const edge = retainedEdges.get(id) ?? allEdges?.get(id);
      if (
        edge === undefined ||
        ![edge.source, edge.target].some(
          (endpoint) =>
            entityRefKey(endpoint.entityKind, endpoint.entityId) === itemKey,
        )
      ) {
        continue;
      }
      if (!retainedEdges.has(id)) return true;
      hasIncidentRetained = true;
    }
    return requireIncidentEdge ? !hasIncidentRetained : false;
  });
  const items =
    firstOmitted < 0 ? branch.items : branch.items.slice(0, firstOmitted);
  const itemKeys = new Set(
    items.map((item) => entityRefKey(item.entityKind, item.entityId)),
  );
  return {
    ...branch,
    items,
    edgeIds: branch.edgeIds.filter((id) => {
      const edge = retainedEdges.get(id);
      return (
        edge !== undefined &&
        [edge.source, edge.target].some((endpoint) =>
          itemKeys.has(entityRefKey(endpoint.entityKind, endpoint.entityId)),
        )
      );
    }),
    nextOffset:
      firstOmitted < 0
        ? branch.nextOffset
        : (options.baseOffset ?? 0) + firstOmitted,
  };
}

type EntityGraphReadOptions = {
  includeImages: boolean;
  beforeQuery?: () => Promise<void>;
  /** Image hydration is optional only when the caller identifies a deadline. */
  isImageHydrationDeadline?: (error: unknown) => boolean;
};

type LocalPath = Extract<RelationshipProvenance, { kind: "local-path" }>;
const pathDescription = (provenance: LocalPath): string[] =>
  provenance.steps.map((step) => `${step.direction}:${step.edge}`);
const pathKey = (path: LocalPath) => pathDescription(path).join("|");
const reversePath = (path: LocalPath): LocalPath => ({
  kind: "local-path",
  steps: [...path.steps].reverse().map((step) => ({
    edge: step.edge,
    direction: step.direction === "incoming" ? "outgoing" : "incoming",
  })),
});

// One declared view of a physical path owns its arrow and label; reverse
// reads reuse that view, while opposite self-links retain ordered endpoints.
// The side holding the foreign key (a path that leaves along an outgoing
// edge) owns it, so declaring the reverse relation on the other entity — a
// detail page's relation section — never flips an existing arrow. Among
// equally-directed declarations the first declared wins.
const canonicalPaths = new Map<
  string,
  {
    reversed: boolean;
    path: LocalPath;
    relationshipKey: string;
    label: string;
    sourceKey: string;
  }
>();
const leavesOutgoing = (path: LocalPath) =>
  path.steps[0]?.direction === "outgoing";
for (const pass of [leavesOutgoing, () => true]) {
  for (const entity of allEntities) {
    for (const relationship of entityManifest[entity].relationships) {
      for (const source of localSources(relationship)) {
        if (source.provenance.kind !== "local-path") continue;
        if (!pass(source.provenance)) continue;
        const descriptor = {
          path: source.provenance,
          relationshipKey: relationship.key,
          label: relationship.label,
          sourceKey: source.key,
        };
        const forward = pathKey(source.provenance);
        const backward = pathKey(reversePath(source.provenance));
        if (!canonicalPaths.has(forward)) {
          canonicalPaths.set(forward, { ...descriptor, reversed: false });
          canonicalPaths.set(backward, { ...descriptor, reversed: true });
        }
      }
    }
  }
}
const canonicalEdge = (
  root: EntityRef,
  target: EntityRef,
  provenance: LocalPath,
): EntityGraphEdge => {
  const descriptor = canonicalPaths.get(pathKey(provenance));
  if (!descriptor) throw new Error("Graph path has no declared relationship");
  const source = descriptor.reversed ? target : root;
  const destination = descriptor.reversed ? root : target;
  return {
    id: `${entityRefKey(source.entityKind, source.entityId)}|${entityRefKey(destination.entityKind, destination.entityId)}|${pathKey(descriptor.path)}`,
    source,
    target: destination,
    relationshipKey: descriptor.relationshipKey,
    label: descriptor.label,
    sourceKey: descriptor.sourceKey,
    provenance: pathDescription(descriptor.path),
  };
};

/** Small, universal display facts; relationship-specific views can enrich further. */
const metadataFor = async (entity: Entity, alias: string) => {
  const column = (name: string) =>
    alias
      ? sql`${sql.identifier(alias)}.${sql.identifier(name)}`
      : sql`${sql.identifier(name)}`;
  const metadata = (await loadKernelScaffold(entity))?.graphMetadata?.(column);
  if (!metadata) return sql`'{}'::jsonb`;
  const entries = Object.entries(metadata).flatMap(([key, value]) => [
    sql`${key}::text`,
    value,
  ]);
  return sql`jsonb_strip_nulls(jsonb_build_object(${sql.join(entries, sql`, `)}))`;
};

/**
 * Read a bounded relationship frontier. Every SQL path is compiled from the
 * entity manifest; intermediate join rows therefore never become graph nodes.
 */
// Relationship manifests, pagination, canonical evidence, and response caps
// stay in one batched read so callers cannot assemble subtly different graphs.
export async function readEntityGraph(
  db: Database | DrizzleTransaction,
  input: EntityGraphInput,
  options: EntityGraphReadOptions,
): Promise<EntityGraphOutput> {
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 25;
  const countOnly = limit === 0;
  const nodes = new Map<string, EntityGraphNode>();
  const imageRefs = new Map<string, EntityRef>();
  const edges = new Map<string, EntityGraphEdge>();
  const branches: EntityGraphOutput["branches"] = [];
  const rootsByEntity = groupBy(input.roots, (root) => root.entityKind);
  const activeEntities = allEntities.flatMap((rootEntity) => {
    const requestedRoots = rootsByEntity[rootEntity];
    if (!requestedRoots) return [];
    const rootTable = entityManifest[rootEntity].dbTable;
    if (!rootTable) return [];
    const relationships = connectionCatalog
      .relationships(rootEntity)
      .filter(
        (relationship) =>
          (!input.relationshipKeys ||
            input.relationshipKeys.includes(relationship.key)) &&
          matchesIncludeExclude(
            relationship.target,
            input.entityKinds,
            input.entityKindsExclude,
          ),
      );
    const relationSources = relationships.flatMap((relationship) =>
      relationship.sources.flatMap((source) =>
        source.provenance.kind === "local-path"
          ? [
              {
                relationship,
                source: { ...source, provenance: source.provenance },
              },
            ]
          : [],
      ),
    );
    if (relationSources.length === 0 && countOnly) return [];
    return [
      {
        rootEntity,
        rootTable,
        requestedCodes: requestedRoots.map((root) => root.entityId),
        relationships,
        relationSources,
      },
    ];
  });

  // Compile every requested root entity's SQL branch in parallel and execute
  // them as a single UNION ALL query so multi-kind frontiers and explore
  // connection-count passes pay 1 SQL round trip instead of 1 per entity kind.
  const compiledBranches: Array<{
    plan: (typeof activeEntities)[number];
    query: SQL;
  }> = await Promise.all(
    activeEntities.map(async (plan, entityOrder) => {
      const {
        rootEntity,
        rootTable,
        requestedCodes,
        relationships,
        relationSources,
      } = plan;
      if (relationSources.length === 0) {
        const [rootLabelSql, rootMetadataSql] = await Promise.all([
          labelSql(rootEntity, ""),
          metadataFor(rootEntity, ""),
        ]);
        // Append-only roots have no deletedAt column; liveness belongs to the manifest.
        return {
          plan,
          query: sql`
            SELECT ${entityOrder}::int AS "_entityOrder",
              ${rootEntity}::text AS "rootEntity",
              "id"::text AS "rootId",
              "shortcode" AS "rootShortcode",
              ${rootLabelSql} AS "rootLabel",
              ${rootMetadataSql} AS "rootMetadata",
              ''::text AS "relationshipKey",
              NULL::text AS "targetEntity",
              NULL::text AS "targetId",
              NULL::text AS "targetShortcode",
              NULL::text AS "label",
              NULL::jsonb AS "metadata",
              NULL::text[] AS "sourceKeys",
              0::int AS "totalCount"
            FROM ${sql.raw(`"${rootTable}"`)}
            WHERE "shortcode" = ANY(${textArrayParam(requestedCodes)})
              ${entityManifest[rootEntity].softDelete ? sql`AND ${notDeleted(rootTable)}` : sql``}
          `,
        };
      }

      const scope = createTraversalScope("graph_source");
      const compiled = relationSources.map(({ relationship, source }) => ({
        relationship,
        source,
        traversal: compileTraversal(
          rootEntity,
          source.provenance.steps,
          `graph_${source.key.replaceAll(/[^a-zA-Z0-9]/g, "_")}`,
          { root: "s", leaf: "t", to: relationship.target, scopedRoots: true },
        ),
      }));
      const needsAllRootColumns = compiled.some(
        ({ traversal }) => traversal.rootColumns === "all",
      );
      const rootSelectColumns = needsAllRootColumns
        ? sql`s.*`
        : sql.join(
            [
              ...new Set([
                "id",
                "shortcode",
                ...compiled.flatMap(({ traversal }) =>
                  traversal.rootColumns === "all" ? [] : traversal.rootColumns,
                ),
              ]),
            ].map((col) => sql`s.${sql.identifier(col)}`),
            sql`, `,
          );
      const [rootLabelSql, rootMetadataSql, sourceRows] = await Promise.all([
        countOnly ? Promise.resolve(sql`''`) : labelSql(rootEntity, "s"),
        countOnly
          ? Promise.resolve(sql`'{}'::jsonb`)
          : metadataFor(rootEntity, "s"),
        Promise.all(
          compiled.map(async ({ relationship, source, traversal }) => {
            const [targetLabelSql, targetMetadataSql] = countOnly
              ? [sql`''`, sql`'{}'::jsonb`]
              : await Promise.all([
                  labelSql(relationship.target, "t"),
                  metadataFor(relationship.target, "t"),
                ]);
            return sql`
              SELECT s."shortcode" AS "rootShortcode", ${relationship.key}::text AS "relationshipKey", ${relationship.target}::text AS "targetEntity",
                t."id"::text AS "targetId", t."shortcode" AS "targetShortcode",
                ${targetLabelSql} AS "label",
                ${targetMetadataSql} AS "metadata", ${source.key}::text AS "sourceKey"
              FROM graph_source s
              ${scope.joins(traversal)}
            `;
          }),
        ),
      ]);
      const graphSource = sql`graph_source AS MATERIALIZED (
        SELECT ${rootSelectColumns},
          ${rootLabelSql} AS "_rootLabel",
          ${rootMetadataSql} AS "_rootMetadata"
        FROM ${sql.identifier(rootTable)} s
        WHERE s."shortcode" = ANY(${textArrayParam(requestedCodes)})
          ${entityManifest[rootEntity].softDelete ? sql`AND ${notDeleted("s")}` : sql``}
      )`;
      const relKeys = sql.join(
        relationships.map((relationship) => sql`(${relationship.key}::text)`),
        sql`, `,
      );
      const relatedCtes = sql.join(
        [
          graphSource,
          ...scope.ctes(),
          sql`raw_related AS (${sql.join(sourceRows, sql` UNION ALL `)})`,
          sql`branches AS (
            SELECT s."id"::text AS "rootId", s."shortcode" AS "rootShortcode",
              s."_rootLabel" AS "rootLabel", s."_rootMetadata" AS "rootMetadata",
              rel."relationshipKey"
            FROM graph_source s
            CROSS JOIN (VALUES ${relKeys}) AS rel("relationshipKey")
          )`,
        ],
        sql`, `,
      );
      return {
        plan,
        query: countOnly
          ? sql`
          WITH ${relatedCtes}, totals AS (
            SELECT "rootShortcode", "relationshipKey",
              count(DISTINCT ("targetEntity", "targetId"))::int AS "totalCount"
            FROM raw_related GROUP BY "rootShortcode", "relationshipKey"
          )
          SELECT ${entityOrder}::int AS "_entityOrder",
            ${rootEntity}::text AS "rootEntity",
            branches."rootId", branches."rootShortcode", branches."rootLabel", branches."rootMetadata",
            branches."relationshipKey",
            NULL::text AS "targetEntity", NULL::text AS "targetId", NULL::text AS "targetShortcode",
            NULL::text AS "label", NULL::jsonb AS "metadata", NULL::text[] AS "sourceKeys",
            COALESCE(totals."totalCount", 0)::int AS "totalCount"
          FROM branches LEFT JOIN totals USING ("rootShortcode", "relationshipKey")
        `
          : sql`
          WITH ${relatedCtes}, related AS (
            SELECT "rootShortcode", "relationshipKey", "targetEntity", "targetId", "targetShortcode", "label", "metadata",
              array_agg(DISTINCT "sourceKey") AS "sourceKeys"
            FROM raw_related
            GROUP BY "rootShortcode", "relationshipKey", "targetEntity", "targetId", "targetShortcode", "label", "metadata"
          ), ranked AS (
            SELECT *, count(*) OVER (PARTITION BY "rootShortcode", "relationshipKey")::int AS "totalCount",
              row_number() OVER (PARTITION BY "rootShortcode", "relationshipKey" ORDER BY "label", "targetShortcode")::int AS "rowNumber"
            FROM related
          ), totals AS (
            SELECT "rootShortcode", "relationshipKey", max("totalCount")::int AS "totalCount"
            FROM ranked GROUP BY "rootShortcode", "relationshipKey"
          )
          SELECT ${entityOrder}::int AS "_entityOrder",
            ${rootEntity}::text AS "rootEntity",
            branches."rootId", branches."rootShortcode", branches."rootLabel", branches."rootMetadata",
            branches."relationshipKey", ranked."targetEntity", ranked."targetId", ranked."targetShortcode", ranked."label", ranked."metadata", ranked."sourceKeys",
            COALESCE(totals."totalCount", 0)::int AS "totalCount"
          FROM branches LEFT JOIN totals USING ("rootShortcode", "relationshipKey")
          LEFT JOIN ranked ON ranked."rootShortcode" = branches."rootShortcode" AND ranked."relationshipKey" = branches."relationshipKey"
            AND ranked."rowNumber" > ${offset} AND ranked."rowNumber" <= ${offset + limit}
        `,
      };
    }),
  );

  const allRows =
    compiledBranches.length === 0
      ? []
      : await (async () => {
          await options.beforeQuery?.();
          const combinedSql =
            compiledBranches.length === 1
              ? sql`${compiledBranches[0]!.query}
                  ORDER BY "rootShortcode", "relationshipKey", "label" NULLS LAST, "targetShortcode" NULLS LAST`
              : sql`
                  SELECT * FROM (
                    ${sql.join(
                      compiledBranches.map(({ query }) => sql`(${query})`),
                      sql` UNION ALL `,
                    )}
                  ) graph_union
                  ORDER BY "_entityOrder", "rootShortcode", "relationshipKey", "label" NULLS LAST, "targetShortcode" NULLS LAST
                `;
          return rowSchema
            .array()
            .parse(await unwrapDb(db).execute(combinedSql, "objects"));
        })();

  const rowsByRootEntity = groupBy(allRows, (row) => row.rootEntity);
  for (const { plan } of compiledBranches) {
    const { rootEntity, relationships, relationSources } = plan;
    const rows = rowsByRootEntity[rootEntity] ?? [];
    if (relationSources.length === 0) {
      for (const row of rows) {
        imageRefs.set(entityRefKey(rootEntity, row.rootShortcode), {
          entityKind: rootEntity,
          entityId: row.rootId,
        });
        nodes.set(entityRefKey(rootEntity, row.rootShortcode), {
          entityKind: rootEntity,
          entityId: row.rootShortcode,
          label: row.rootLabel,
          metadata: row.rootMetadata,
        });
      }
      continue;
    }
    const liveRootsMap = new Map<
      string,
      {
        ref: EntityRef;
        dbId: string;
        label: string;
        metadata: Record<string, string>;
      }
    >();
    for (const row of rows) {
      if (liveRootsMap.has(row.rootShortcode)) continue;
      liveRootsMap.set(row.rootShortcode, {
        ref: { entityKind: rootEntity, entityId: row.rootShortcode },
        dbId: row.rootId,
        label: row.rootLabel,
        metadata: row.rootMetadata,
      });
    }
    const liveRoots = [...liveRootsMap.values()];
    for (const root of countOnly ? [] : liveRoots) {
      imageRefs.set(entityRefKey(rootEntity, root.ref.entityId), {
        entityKind: rootEntity,
        entityId: root.dbId,
      });
      nodes.set(entityRefKey(rootEntity, root.ref.entityId), {
        ...root.ref,
        label: root.label,
        metadata: root.metadata,
      });
    }
    if (liveRoots.length === 0) continue;
    const rowsByBranch = groupBy(
      rows,
      (row) => `${row.rootShortcode}:${row.relationshipKey}`,
    );
    for (const relationship of relationships) {
      const localSources = relationSources
        .filter((item) => item.relationship === relationship)
        .map((item) => item.source);
      for (const root of liveRoots) {
        const allBranchRows =
          rowsByBranch[`${root.ref.entityId}:${relationship.key}`] ?? [];
        const branchRows = allBranchRows.filter(
          (
            row,
          ): row is typeof row & {
            targetId: string;
            targetShortcode: string;
            label: string;
            metadata: Record<string, string>;
            sourceKeys: string[];
          } =>
            row.targetId !== null &&
            row.targetShortcode !== null &&
            row.label !== null &&
            row.metadata !== null &&
            row.sourceKeys !== null,
        );
        const totalCount = allBranchRows[0]?.totalCount ?? 0;
        const nextOffset =
          !countOnly && offset + branchRows.length < totalCount
            ? offset + branchRows.length
            : null;
        const branchEdgeIds: string[] = [];
        for (const row of branchRows) {
          const target = {
            entityKind: relationship.target,
            entityId: row.targetShortcode,
          };
          nodes.set(entityRefKey(target.entityKind, target.entityId), {
            ...target,
            label: row.label,
            metadata: row.metadata,
          });
          imageRefs.set(entityRefKey(target.entityKind, target.entityId), {
            entityKind: target.entityKind,
            entityId: row.targetId,
          });
          for (const sourceKey of row.sourceKeys) {
            const source = localSources.find(
              (candidate) => candidate.key === sourceKey,
            );
            if (!source) continue;
            const edge = canonicalEdge(root.ref, target, source.provenance);
            branchEdgeIds.push(edge.id);
            edges.set(edge.id, edge);
          }
        }
        branches.push({
          root: root.ref,
          relationshipKey: relationship.key,
          label: relationship.label,
          target: relationship.target,
          totalCount,
          nextOffset,
          items: branchRows.map((row) => ({
            entityKind: relationship.target,
            entityId: row.targetShortcode,
          })),
          edgeIds: branchEdgeIds,
        });
      }
    }
  }
  const requestedKeys = new Set(
    input.roots.map((root) => entityRefKey(root.entityKind, root.entityId)),
  );
  const outputNodes = [...nodes.values()]
    .sort(
      (left, right) =>
        Number(
          requestedKeys.has(entityRefKey(right.entityKind, right.entityId)),
        ) -
        Number(requestedKeys.has(entityRefKey(left.entityKind, left.entityId))),
    )
    .slice(0, MAX_GRAPH_NODES);
  const nodeKeys = new Set(
    outputNodes.map((node) => entityRefKey(node.entityKind, node.entityId)),
  );
  const outputEdges = [...edges.values()]
    .filter(
      (edge) =>
        nodeKeys.has(
          entityRefKey(edge.source.entityKind, edge.source.entityId),
        ) &&
        nodeKeys.has(
          entityRefKey(edge.target.entityKind, edge.target.entityId),
        ),
    )
    .slice(0, MAX_GRAPH_EDGES);
  const retainedEdgeMap = new Map(outputEdges.map((edge) => [edge.id, edge]));
  const outputBranches = branches.map((branch) =>
    clipEntityGraphBranch(branch, {
      nodeKeys,
      retainedEdges: retainedEdgeMap,
      allEdges: edges,
      baseOffset: offset,
    }),
  );
  let images: Awaited<ReturnType<typeof resolveEntityDisplayImages>> =
    new Map();
  if (options.includeImages && outputNodes.length > 0) {
    try {
      await options.beforeQuery?.();
      images = await resolveEntityDisplayImages(
        db,
        outputNodes.flatMap((node) => {
          const ref = imageRefs.get(
            entityRefKey(node.entityKind, node.entityId),
          );
          return ref ? [ref] : [];
        }),
      );
    } catch (error) {
      if (!options.isImageHydrationDeadline?.(error)) throw error;
    }
  }
  return {
    nodes: outputNodes.map((node) => {
      const ref = imageRefs.get(entityRefKey(node.entityKind, node.entityId));
      const image =
        ref && images.get(entityRefKey(ref.entityKind, ref.entityId));
      return image ? { ...node, image } : node;
    }),
    edges: outputEdges,
    branches: outputBranches,
    truncated:
      outputNodes.length < nodes.size || outputEdges.length < edges.size,
  };
}

export const getEntityGraph = (
  db: Database,
  input: EntityGraphInput,
): Promise<EntityGraphOutput> =>
  readEntityGraph(db, input, { includeImages: true });
