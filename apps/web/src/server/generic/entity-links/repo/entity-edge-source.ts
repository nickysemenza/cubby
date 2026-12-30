import { entityRefKey } from "@cubby/schemas/entity";
/**
 * The physical entity graph as one read-only edge source (ADR 0006):
 * `(edgeKey, sourceKind, sourceId, targetKind, targetId)` for every declared
 * `ENTITY_EDGES` column whose two ends are both entities.
 *
 * Composed at runtime from the edge registry rather than stored as a view, so
 * it can never drift from the registry and needs no migration. Writes stay on
 * the typed tables; nothing here is mutable. Edge columns on join or child
 * rows name their source through `ENTITY_EDGE_OWNERS`.
 */
import type {
  EntityConnectionGroup,
  EntityConnectionItem,
  EntityConnectionsInput,
  EntityConnectionsOut,
  OrphanEntitiesOut,
} from "@cubby/schemas/entity-connections";
import { entityConnectionsInput } from "@cubby/schemas/entity-connections";
import type { EdgeRole } from "@cubby/schemas/entity-integrity";
import {
  ENTITY_LINK_KINDS,
  entityLinkKinds,
} from "@cubby/schemas/entity-link-catalog";
import {
  generatedEntityListFields,
  type GeneratedRowSet,
} from "@cubby/schemas/entity-list-fields";
import {
  allEntities,
  entityManifest,
  shortcodeEntities,
  type ShortcodeEntity,
} from "@cubby/schemas/entity-manifest";
import {
  ENTITY_LABEL,
  ENTITY_NOT_FOUND_REASON,
  parseEntityRef,
} from "@cubby/schemas/identifiers";
import { ownValue } from "@cubby/schemas/values/record";
import { getColumnTable } from "drizzle-orm";
import { is, type SQL, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { z } from "zod";

import type { Database, DrizzleTransaction } from "~/server/db";
import { ENTITY_EDGE_SEMANTICS } from "~/server/db/entity-edge-semantics";
import type { EntityEdgeOwner } from "~/server/db/entity-edge-types";
import { INCOMING_EDGES } from "~/server/db/entity-incoming-edges";
import { unwrapDb } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { textArrayParam } from "~/server/db/helpers/query";
import {
  describeUnresolvableCode,
  isShortcodeEntity,
  resolveEntityIdentity,
} from "~/server/entity-kernel/repo/entity-identity";
import { ENTITY_LIFECYCLE_REGISTRY } from "~/server/entity-kernel/repo/entity-lifecycle-registry";
import { createAppError } from "~/server/errors/app-error";
import { ENTITY_EDGE_OWNERS } from "~/server/generated/declared-edges.gen";
import {
  type EntityListScaffold,
  repositoryConnectionRows,
} from "~/server/generic/list/repo/list";
import { lookupEntityLabels } from "~/server/generic/shortcode/repo/shortcode-resolver";

type EdgeSource =
  /** The column sits on an entity table: that row is the source. */
  | { kind: "self"; sourceKind: ShortcodeEntity }
  /** The owning entity is named by another column on the same row. */
  | { kind: "owner"; column: string; sourceKind: ShortcodeEntity }
  /** The owner's kind varies per row and is read from `Entity`. */
  | { kind: "identity"; column: string }
  /** The owner is one join away. */
  | {
      kind: "via";
      column: string;
      viaTable: string;
      viaOwner: string;
      viaSoftDeletable: boolean;
      sourceKind: ShortcodeEntity;
    };

export interface EntityEdgeSpec {
  edgeKey: string;
  targetKind: ShortcodeEntity;
  table: string;
  column: string;
  softDeletable: boolean;
  /** `EntityLink` arms read only their own link kind's rows. */
  scope: { column: string; value: string } | null;
  source: EdgeSource;
  label: string;
  role: EdgeRole;
}

const entityByTable = new Map<string, ShortcodeEntity>(
  shortcodeEntities.flatMap((entity) => {
    const table = entityManifest[entity].dbTable;
    return table ? [[table, entity] as const] : [];
  }),
);

/** The entity a registered edge column points at, found by its key. */
const targetOfEdgeKey = (edgeKey: string): ShortcodeEntity => {
  const target = allEntities.find(
    (entity) => edgeKey in INCOMING_EDGES[entity],
  );
  if (!target || !isShortcodeEntity(target))
    throw new Error(`EntityEdge: no entity declares the edge ${edgeKey}.`);
  return target;
};

const tableInfo = (table: PgTable) => {
  const config = getTableConfig(table);
  return {
    name: config.name,
    softDeletable: config.columns.some((column) => column.name === "deletedAt"),
  };
};

const ownerOf = (table: string): EntityEdgeOwner | undefined =>
  ownValue(ENTITY_EDGE_OWNERS, table);

const sourceFor = (
  table: string,
  column: string,
  scope: string | null,
): EdgeSource | null => {
  const self = entityByTable.get(table);
  if (self) return { kind: "self", sourceKind: self };
  const owner = ownerOf(table);
  if (!owner)
    throw new Error(
      `EntityEdge: ${table} carries an ENTITY_EDGES column but has no ENTITY_EDGE_OWNERS entry.`,
    );
  if ("excluded" in owner) return null;
  if ("linkFrom" in owner) {
    if (owner.linkFrom.name === column) return null;
    const kind = entityLinkKinds.find((candidate) => candidate === scope);
    if (!kind)
      throw new Error(`EntityEdge: ${table}.${column} has no link kind scope.`);
    const sourceKind = ENTITY_LINK_KINDS[kind].from;
    if (!isShortcodeEntity(sourceKind))
      throw new Error(
        `EntityEdge: link kind ${kind} starts at ${String(sourceKind)}.`,
      );
    return { kind: "owner", column: owner.linkFrom.name, sourceKind };
  }
  if ("ownerIdentity" in owner) {
    return owner.ownerIdentity.name === column
      ? null
      : { kind: "identity", column: owner.ownerIdentity.name };
  }
  if ("owner" in owner) {
    // The owner column links the row to its own owner; it is not an edge.
    if (owner.owner.name === column) return null;
    return {
      kind: "owner",
      column: owner.owner.name,
      sourceKind: targetOfEdgeKey(`${table}.${owner.owner.name}`),
    };
  }
  const { via } = owner;
  if (!is(getColumnTable(via.owner), PgTable))
    throw new Error(`EntityEdge: ${table}'s owner join is not a table.`);
  const viaInfo = tableInfo(getColumnTable(via.owner));
  return {
    kind: "via",
    column: via.column.name,
    viaTable: viaInfo.name,
    viaOwner: via.owner.name,
    viaSoftDeletable: viaInfo.softDeletable,
    sourceKind: targetOfEdgeKey(`${viaInfo.name}.${via.owner.name}`),
  };
};

/** Every graph-visible edge, derived once from the registries. */
export const ENTITY_EDGE_SPECS: readonly EntityEdgeSpec[] = allEntities.flatMap(
  (target) => {
    if (!isShortcodeEntity(target)) return [];
    const semantics = ENTITY_EDGE_SEMANTICS[target];
    return Object.entries(INCOMING_EDGES[target]).flatMap(([edgeKey, edge]) => {
      const column = edge.column;
      if (!is(getColumnTable(column), PgTable))
        throw new Error(`EntityEdge: ${edgeKey} is not on a table.`);
      const info = tableInfo(getColumnTable(column));
      const scope = edge.scope
        ? { column: edge.scope.column.name, value: edge.scope.value }
        : null;
      const source = sourceFor(info.name, column.name, scope?.value ?? null);
      if (source === null) return [];
      const meaning = Object.entries(semantics).find(
        ([key]) => key === edgeKey,
      )?.[1];
      if (!meaning)
        throw new Error(`EntityEdge: ${edgeKey} has no edge semantics.`);
      return [
        {
          edgeKey,
          targetKind: target,
          table: info.name,
          column: column.name,
          softDeletable: info.softDeletable,
          scope,
          source,
          label: meaning.label,
          role: meaning.role,
        },
      ];
    });
  },
);

const ident = (name: string) => sql.identifier(name);

const sourceIdSql = (spec: EntityEdgeSpec): SQL =>
  spec.source.kind === "self"
    ? sql`s."id"`
    : spec.source.kind === "via"
      ? sql`v.${ident(spec.source.viaOwner)}`
      : sql`s.${ident(spec.source.column)}`;

const sourceKindSql = (spec: EntityEdgeSpec): SQL =>
  spec.source.kind === "identity"
    ? sql`owner_identity."kind"`
    : sql`${spec.source.sourceKind}::text`;

type EdgeFilter =
  | { side: "target"; id: string }
  | { side: "targets"; ids: readonly string[] }
  | { side: "source"; id: string }
  | null;

const edgeBaseConditions = (spec: EntityEdgeSpec, sourceId: SQL): SQL[] => {
  const conditions: SQL[] = [
    sql`s.${ident(spec.column)} IS NOT NULL`,
    sql`${sourceId} IS NOT NULL`,
  ];
  if (spec.softDeletable) conditions.push(sql`${notDeleted("s")}`);
  if (spec.scope)
    conditions.push(sql`s.${ident(spec.scope.column)} = ${spec.scope.value}`);
  return conditions;
};

const viaJoinSql = (spec: EntityEdgeSpec): SQL[] =>
  spec.source.kind === "via"
    ? [
        sql`JOIN ${ident(spec.source.viaTable)} v ON v."id" = s.${ident(spec.source.column)}${
          spec.source.viaSoftDeletable ? sql` AND ${notDeleted("v")}` : sql``
        }`,
      ]
    : [];

/** One `UNION ALL` arm; a filter is pushed into the arm so indexes apply. */
const branchSql = (spec: EntityEdgeSpec, filter: EdgeFilter): SQL => {
  const sourceId = sourceIdSql(spec);
  const conditions = edgeBaseConditions(spec, sourceId);
  if (filter?.side === "target")
    conditions.push(sql`s.${ident(spec.column)} = ${filter.id}::uuid`);
  if (filter?.side === "targets")
    conditions.push(
      sql`s.${ident(spec.column)} = ANY(${uuidArrayParam(filter.ids)})`,
    );
  if (filter?.side === "source")
    conditions.push(sql`${sourceId} = ${filter.id}::uuid`);
  const joins = viaJoinSql(spec);
  if (spec.source.kind === "identity") {
    joins.push(
      sql`JOIN "Entity" owner_identity ON owner_identity."id" = s.${ident(spec.source.column)}`,
    );
  }
  return sql`SELECT ${spec.edgeKey}::text AS "edgeKey",
    ${sourceKindSql(spec)} AS "sourceKind", ${sourceId} AS "sourceId",
    ${spec.targetKind}::text AS "targetKind", s.${ident(spec.column)} AS "targetId"
  FROM ${ident(spec.table)} s ${sql.join(joins, sql` `)}
  WHERE ${sql.join(conditions, sql` AND `)}`;
};

/**
 * Orphan-check target arm: joins `candidate` directly and checks only the
 * opposite (source) endpoint's liveness in `Entity`.
 */
const orphanTargetBranchSql = (spec: EntityEdgeSpec): SQL => {
  const sourceId = sourceIdSql(spec);
  const conditions = [
    ...edgeBaseConditions(spec, sourceId),
    sql`EXISTS (SELECT 1 FROM "Entity" source_entity
      WHERE source_entity."id" = ${sourceId} AND ${notDeleted("source_entity")})`,
  ];
  const joins = [
    ...viaJoinSql(spec),
    sql`JOIN candidate c ON c."id" = s.${ident(spec.column)} AND c."kind" = ${spec.targetKind}::text`,
  ];
  return sql`SELECT s.${ident(spec.column)} AS id
  FROM ${ident(spec.table)} s ${sql.join(joins, sql` `)}
  WHERE ${sql.join(conditions, sql` AND `)}`;
};

/**
 * Orphan-check source arm: joins `candidate` directly (using `c."kind"` to
 * exclude same-kind polymorphic edges without a separate `Entity` join) and
 * checks only the opposite (target) endpoint's liveness in `Entity`.
 */
const orphanSourceBranchSql = (spec: EntityEdgeSpec): SQL => {
  const sourceId = sourceIdSql(spec);
  const conditions = [
    ...edgeBaseConditions(spec, sourceId),
    sql`EXISTS (SELECT 1 FROM "Entity" target_entity
      WHERE target_entity."id" = s.${ident(spec.column)}
        AND target_entity."kind" = ${spec.targetKind}::text
        AND ${notDeleted("target_entity")})`,
  ];
  const candidateKindGuard =
    spec.source.kind === "identity"
      ? sql` AND c."kind" <> ${spec.targetKind}::text`
      : sql``;
  const joins = [
    ...viaJoinSql(spec),
    sql`JOIN candidate c ON c."id" = ${sourceId}${candidateKindGuard}`,
  ];
  return sql`SELECT ${sourceId} AS id
  FROM ${ident(spec.table)} s ${sql.join(joins, sql` `)}
  WHERE ${sql.join(conditions, sql` AND `)}`;
};

/** The arms' raw rows, before either endpoint's identity is checked. */
const edgeArmsSql = (
  specs: readonly EntityEdgeSpec[],
  filter: EdgeFilter = null,
): SQL =>
  sql.join(
    specs.map((spec) => branchSql(spec, filter)),
    sql` UNION ALL `,
  );

/**
 * The live edge source: both endpoints must be live identities. The target's
 * kind must match the arm's, because a polymorphic column such as
 * `Suggestion.recordId` feeds one arm per target kind from the same rows. `specs` and
 * `filter` narrow the arms; with neither, this is the whole graph.
 */
const entityEdgeSourceSql = (
  specs: readonly EntityEdgeSpec[] = ENTITY_EDGE_SPECS,
  filter: EdgeFilter = null,
): SQL => sql`SELECT edge.*, source_entity."shortcode" AS "sourceCode",
    target_entity."shortcode" AS "targetCode"
  FROM (${edgeArmsSql(specs, filter)}) edge
  JOIN "Entity" source_entity ON source_entity."id" = edge."sourceId"
    AND ${notDeleted("source_entity")}
  JOIN "Entity" target_entity ON target_entity."id" = edge."targetId"
    AND target_entity."kind" = edge."targetKind"
    AND ${notDeleted("target_entity")}`;

const edgeRow = z.object({
  edgeKey: z.string(),
  sourceKind: z.string(),
  sourceId: z.string(),
  targetKind: z.string(),
  targetId: z.string(),
  sourceCode: z.string().nullable(),
  targetCode: z.string().nullable(),
});
type EdgeRow = z.infer<typeof edgeRow>;

const edgeKindSchema = z.enum(shortcodeEntities);

const readEdges = async (
  db: Database | DrizzleTransaction,
  specs: readonly EntityEdgeSpec[],
  filter: Extract<EdgeFilter, { id: string }>,
  limit: number,
): Promise<z.infer<typeof countedEdgeRow>[]> => {
  if (specs.length === 0) return [];
  const other = filter.side === "target" ? "source" : "target";
  const result = await unwrapDb(db).execute(
    sql`SELECT * FROM (
      SELECT edges.*, (count(*) OVER edge_group)::integer AS "count",
        row_number() OVER (edge_group ORDER BY ${ident(other + "Code")} NULLS LAST, ${ident(other + "Id")}) AS position
      FROM (${entityEdgeSourceSql(specs, filter)}) edges
      WINDOW edge_group AS (PARTITION BY "edgeKey", ${ident(other + "Kind")})
    ) ranked WHERE position <= ${Math.max(1, limit)} ORDER BY position`,
    "objects",
  );
  return z.array(countedEdgeRow).parse(result);
};

const countedEdgeRow = edgeRow.extend({ count: z.number().int().positive() });

/** Connections opt in independently of the physical graph and lifecycle policy. */
/** Each entity's list scaffold, from the kernel bindings the caller holds. */
export type ScaffoldOf = (
  entity: ShortcodeEntity,
) => EntityListScaffold | undefined;

const readRepositoryConnections = async (
  db: Database | DrizzleTransaction,
  subject: { id: string; kind: ShortcodeEntity },
  limit: number,
  scaffoldOf: ScaffoldOf,
) => {
  const groups = [];
  for (const sourceKind of shortcodeEntities) {
    const rowSets: Readonly<Record<string, GeneratedRowSet>> =
      generatedEntityListFields[sourceKind].rows;
    for (const [key, rowSet] of Object.entries(rowSets)) {
      const { storage } = rowSet;
      if (storage.kind !== "repository") continue;
      for (const column of storage.connections) {
        const targetKind = storage.columns[column];
        if (!targetKind || !isShortcodeEntity(targetKind))
          throw new Error(
            `${sourceKind}.model.rows.${key}.${column}: connections require a shortcode entity reference`,
          );
        const directions = (["incoming", "outgoing"] as const).filter(
          (direction) =>
            direction === "incoming"
              ? targetKind === subject.kind
              : sourceKind === subject.kind,
        );
        if (directions.length === 0) continue;
        const scaffold = scaffoldOf(sourceKind);
        if (!scaffold)
          throw new Error(
            `${sourceKind}.model.rows.${key} declares connections but has no list scaffold`,
          );
        const relation = repositoryConnectionRows(scaffold, key, column);
        const edgeKey = `rows:${sourceKind}.${key}.${column}`;
        for (const direction of directions) {
          const subjectColumn =
            direction === "incoming" ? ident(column) : ident("owner");
          const result = await unwrapDb(db).execute(
            sql`
            WITH pairs AS (
              SELECT DISTINCT row_set."owner" AS "sourceId",
                row_set.${ident(column)} AS "targetId",
                source_entity."shortcode" AS "sourceCode",
                target_entity."shortcode" AS "targetCode"
              FROM (${relation}) row_set
              JOIN "Entity" source_entity ON source_entity."id" = row_set."owner"
                AND source_entity."kind" = ${sourceKind}
                AND ${notDeleted("source_entity")}
                AND source_entity."shortcode" IS NOT NULL
              JOIN "Entity" target_entity ON target_entity."id" = row_set.${ident(column)}
                AND target_entity."kind" = ${targetKind}
                AND ${notDeleted("target_entity")}
                AND target_entity."shortcode" IS NOT NULL
              WHERE row_set.${subjectColumn} = ${subject.id}::uuid
            )
            SELECT ${edgeKey}::text AS "edgeKey", ${sourceKind}::text AS "sourceKind",
              ${targetKind}::text AS "targetKind", pairs.*,
              (count(*) OVER ())::integer AS "count"
            FROM pairs
            ORDER BY "sourceCode", "sourceId", "targetCode", "targetId"
            LIMIT ${Math.max(1, limit)}
          `,
            "objects",
          );
          groups.push({
            direction,
            label: ENTITY_LABEL[sourceKind].toLowerCase(),
            rows: z.array(countedEdgeRow).parse(result),
          });
        }
      }
    }
  }
  return groups;
};

// One column (`EntityAttachment.imageId` aside) can target several kinds, so
// a spec is named by its target kind and edge key together.
const SPECS_BY_TARGET_AND_KEY = new Map(
  ENTITY_EDGE_SPECS.map((spec) => [`${spec.targetKind}:${spec.edgeKey}`, spec]),
);
const specFor = (targetKind: string, edgeKey: string) =>
  SPECS_BY_TARGET_AND_KEY.get(`${targetKind}:${edgeKey}`);

/**
 * The id of the entity that owns edge row `s`, with the join it needs, or null
 * when the edge has no entity owner. The join is a LEFT JOIN so a diagnostic
 * read keeps rows whose owner is gone.
 */
export const edgeOwnerIdSql = (
  targetKind: string,
  edgeKey: string,
): { join: SQL; ownerId: SQL } | null => {
  const spec = specFor(targetKind, edgeKey);
  if (!spec) return null;
  if (spec.source.kind !== "via")
    return { join: sql``, ownerId: sourceIdSql(spec) };
  return {
    join: sql`LEFT JOIN ${ident(spec.source.viaTable)} v ON v."id" = s.${ident(spec.source.column)}`,
    ownerId: sql`v.${ident(spec.source.viaOwner)}`,
  };
};

/** Resolve a read code to a live identity; a merged-away code is not found. */
const liveSubject = async (
  db: Database | DrizzleTransaction,
  code: string,
): Promise<{ id: string; kind: ShortcodeEntity; shortcode: string }> => {
  const identity = await resolveEntityIdentity(db, code);
  if (identity.state === "live") return identity;
  const kind = identity.state === "missing" ? null : identity.kind;
  throw createAppError(
    kind ? ENTITY_NOT_FOUND_REASON[kind] : "CONSTRAINT_VIOLATION",
    (kind && (await describeUnresolvableCode(db, kind, code))) ??
      `No entity has the code ${code}`,
  );
};

/** One-hop physical and opted-in repository connections, grouped by edge. */
export async function getEntityConnections(
  db: Database | DrizzleTransaction,
  rawInput: EntityConnectionsInput,
  scaffoldOf: ScaffoldOf,
): Promise<EntityConnectionsOut> {
  const input = entityConnectionsInput.parse(rawInput);
  const subject = await liveSubject(db, input.id);
  const incomingSpecs = ENTITY_EDGE_SPECS.filter(
    (spec) => spec.targetKind === subject.kind,
  );
  const outgoingSpecs = ENTITY_EDGE_SPECS.filter(
    (spec) =>
      spec.source.kind === "identity" ||
      spec.source.sourceKind === subject.kind,
  );
  const [incoming, outgoing, repositoryConnections] = await Promise.all([
    readEdges(
      db,
      incomingSpecs,
      { side: "target", id: subject.id },
      input.limitPerGroup,
    ),
    readEdges(
      db,
      outgoingSpecs,
      { side: "source", id: subject.id },
      input.limitPerGroup,
    ),
    readRepositoryConnections(db, subject, input.limitPerGroup, scaffoldOf),
  ]);
  const policy =
    input.operation === undefined
      ? undefined
      : ENTITY_LIFECYCLE_REGISTRY.find(
          (entry) =>
            entry.entity === subject.kind &&
            entry.operation === input.operation,
        )?.policy;

  type Draft = Omit<EntityConnectionGroup, "items"> & {
    others: { id: string; kind: ShortcodeEntity; code: string }[];
  };
  const groups = new Map<string, Draft>();
  const add = (
    direction: "incoming" | "outgoing",
    row: EdgeRow,
    spec: Pick<EntityEdgeSpec, "label" | "role">,
    /** Repository rows carry their exact SQL count and have no lifecycle disposition. */
    count: number,
    physical: boolean,
  ) => {
    const otherKind = edgeKindSchema.parse(
      direction === "incoming" ? row.sourceKind : row.targetKind,
    );
    const otherId = direction === "incoming" ? row.sourceId : row.targetId;
    const otherCode =
      direction === "incoming" ? row.sourceCode : row.targetCode;
    const key = `${direction}:${row.edgeKey}:${otherKind}`;
    const group = groups.get(key) ?? {
      direction,
      edgeKey: row.edgeKey,
      label:
        direction === "incoming"
          ? spec.label
          : ENTITY_LABEL[otherKind].toLowerCase(),
      role: spec.role,
      otherKind,
      count: 0,
      disposition:
        physical && direction === "incoming" && policy
          ? (Object.entries(policy).find(
              ([edge]) => edge === row.edgeKey,
            )?.[1] ?? null)
          : null,
      others: [],
    };
    group.count = count;
    if (otherCode && group.others.length < input.limitPerGroup) {
      group.others.push({ id: otherId, kind: otherKind, code: otherCode });
    }
    groups.set(key, group);
  };
  for (const row of incoming) {
    const spec = specFor(row.targetKind, row.edgeKey);
    if (spec) add("incoming", row, spec, row.count, true);
  }
  for (const row of outgoing) {
    const spec = specFor(row.targetKind, row.edgeKey);
    if (spec) add("outgoing", row, spec, row.count, true);
  }
  for (const group of repositoryConnections) {
    for (const row of group.rows)
      add(
        group.direction,
        row,
        { label: group.label, role: "reference" },
        row.count,
        false,
      );
  }

  const drafts = [...groups.values()];
  const labels = await lookupEntityLabels(
    db,
    drafts.flatMap((group) =>
      group.others.map((other) => parseEntityRef(other.kind, other.id)),
    ),
  );
  const toItem = (other: Draft["others"][number]): EntityConnectionItem => ({
    id: other.code,
    kind: other.kind,
    name: labels.get(entityRefKey(other.kind, other.id)) ?? null,
  });
  return {
    id: subject.shortcode,
    kind: subject.kind,
    groups: drafts
      .map(({ others, ...group }) => ({ ...group, items: others.map(toItem) }))
      .sort(
        (a, b) =>
          a.direction.localeCompare(b.direction) ||
          a.label.localeCompare(b.label),
      ),
  };
}

/**
 * Live merge candidates of one kind, in `codes` order, each with its
 * incoming physical connection count (the edges a merge repoints): one
 * identity read and one edge read for the whole selection. A missing or
 * merged-away code is refused as `entity.connections` refuses it.
 */
export async function readMergeCandidates(
  db: Database | DrizzleTransaction,
  kind: ShortcodeEntity,
  codes: readonly string[],
): Promise<
  { id: string; code: string; createdAt: string; connectionCount: number }[]
> {
  const identityResult = await unwrapDb(db).execute(
    sql`
    SELECT e."id", e."shortcode", e."createdAt" FROM "Entity" e
    WHERE e."kind" = ${kind} AND ${notDeleted("e")}
      AND e."shortcode" = ANY(${textArrayParam(codes)})`,
    "objects",
  );
  const identities = z
    .array(
      z.object({
        id: z.string(),
        shortcode: z.string(),
        createdAt: z.coerce.date(),
      }),
    )
    .parse(identityResult);
  const byCode = new Map(
    identities.map((identity) => [identity.shortcode, identity]),
  );
  const ordered = [];
  for (const code of codes) {
    const identity = byCode.get(code);
    if (identity) {
      ordered.push({ ...identity, code });
      continue;
    }
    const subject = await liveSubject(db, code);
    throw createAppError(
      "CONSTRAINT_VIOLATION",
      `${code} is a ${ENTITY_LABEL[subject.kind].toLowerCase()}, not a ${ENTITY_LABEL[kind].toLowerCase()}.`,
    );
  }
  const specs = ENTITY_EDGE_SPECS.filter((spec) => spec.targetKind === kind);
  const countResult =
    specs.length === 0
      ? undefined
      : await unwrapDb(db).execute(
          sql`
          SELECT edge."targetId", count(*)::integer AS "count"
          FROM (${entityEdgeSourceSql(specs, {
            side: "targets",
            ids: identities.map((identity) => identity.id),
          })}) edge
          GROUP BY edge."targetId"`,
          "objects",
        );
  const counts = new Map(
    z
      .array(z.object({ targetId: z.string(), count: z.number().int() }))
      .parse(countResult ?? [])
      .map((row) => [row.targetId, row.count]),
  );
  return ordered.map((identity) => ({
    id: identity.id,
    code: identity.code,
    createdAt: identity.createdAt.toISOString(),
    connectionCount: counts.get(identity.id) ?? 0,
  }));
}

/**
 * Kinds whose live rows are expected to connect to something. Standalone
 * kinds (a Task, a Wish, a Project, a note-like Garden entry) stay out: an
 * unconnected one is normal, not a cleanup candidate.
 */
// Products are excluded: `orphanedProducts` already reports them with a
// one-click delete.
const ORPHAN_CHECK_KINDS = [
  "location",
  "vendor",
  "ingredient",
  "cookbook",
  "plant",
  "image",
] as const satisfies readonly ShortcodeEntity[];

/** Live entities of the checked kinds with no live physical connection. */
export async function findOrphanEntities(
  db: Database | DrizzleTransaction,
  options: { limit: number },
): Promise<OrphanEntitiesOut> {
  const kinds = sql.join(
    ORPHAN_CHECK_KINDS.map((kind) => sql`${kind}`),
    sql`, `,
  );
  // Only an edge touching a checked kind can disqualify an orphan. A
  // polymorphic source can be any kind, so retain those arms as well.
  const checkedKinds: ReadonlySet<ShortcodeEntity> = new Set(
    ORPHAN_CHECK_KINDS,
  );
  // Split target and source checks so each side scans only the specs that can
  // match it, and drop statically same-kind edges (e.g. a location's parent)
  // from the source side up front. Polymorphic `identity` sources stay in and
  // guard `c."kind" <> targetKind` directly.
  const targetSpecs = ENTITY_EDGE_SPECS.filter((spec) =>
    checkedKinds.has(spec.targetKind),
  );
  const sourceSpecs = ENTITY_EDGE_SPECS.filter(
    (spec) =>
      spec.source.kind === "identity" ||
      (checkedKinds.has(spec.source.sourceKind) &&
        spec.source.sourceKind !== spec.targetKind),
  );
  const connectedArms = [
    ...targetSpecs.map(orphanTargetBranchSql),
    ...sourceSpecs.map(orphanSourceBranchSql),
  ];
  const connectedSql =
    connectedArms.length === 0
      ? sql`SELECT NULL::uuid AS id WHERE false`
      : sql.join(connectedArms, sql` UNION `);
  // Push candidate joins and opposite-endpoint liveness checks into each arm
  // and materialize the deduplicated connected IDs once for an anti-join.
  const result = await unwrapDb(db).execute(
    sql`
    WITH candidate AS MATERIALIZED (
      SELECT e."id", e."kind", e."shortcode", e."createdAt"
      FROM "Entity" e
      WHERE e."kind" IN (${kinds}) AND ${notDeleted("e")}
        AND e."shortcode" IS NOT NULL
    ),
    connected AS MATERIALIZED (${connectedSql}),
    orphan AS (
      SELECT c.* FROM candidate c
      WHERE NOT EXISTS (SELECT 1 FROM connected k WHERE k.id = c."id")
    )
    SELECT o.*, count(*) OVER ()::int AS "total"
    FROM orphan o
    ORDER BY o."createdAt" DESC, o."id"
    LIMIT ${options.limit}`,
    "objects",
  );
  const rows = z
    .array(
      z.object({
        id: z.string(),
        kind: edgeKindSchema,
        shortcode: z.string(),
        total: z.number(),
      }),
    )
    .parse(result);
  const labels = await lookupEntityLabels(
    db,
    rows.map((row) => parseEntityRef(row.kind, row.id)),
  );
  return {
    count: rows[0]?.total ?? 0,
    items: rows.map((row) => ({
      id: row.shortcode,
      kind: row.kind,
      name: labels.get(entityRefKey(row.kind, row.id)) ?? null,
    })),
  };
}
