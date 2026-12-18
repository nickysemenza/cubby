import {
  cookbookExtractionSchema,
  flattenCookbookRecipes,
} from "@cubby/schemas/cookbook";
import { emailPurchaseLinkState } from "@cubby/schemas/email-fields";
import { entityRefKey, entitySchema, type Entity } from "@cubby/schemas/entity";
/**
 * Referential-liveness audit: finds every LIVE row whose foreign key points at
 * a SOFT-DELETED target, for every incoming edge whose `liveness` rule in
 * `ENTITY_EDGE_SEMANTICS` is `must-target-live`.
 *
 * The invariant: soft delete (see the root AGENTS.md "Soft Delete" section)
 * hides a row from normal queries but keeps it in the database, so nothing
 * downstream is supposed to notice — except a dangling pointer. A live
 * `PurchaseImage` still naming a soft-deleted `Purchase`, a live `Task` still
 * filed under a soft-deleted `Project`, and so on, are all evidence that some
 * removal path forgot to detach, re-point, or cascade-delete its dependents
 * before the AGENTS.md "Removal-path invariant" or "Incoming-edge invariant"
 * were satisfied. Almost every edge in the system carries this rule; this
 * detector is the audit that catches a new removal path (or an old one,
 * missed) that skips it.
 *
 * **This is a REGRESSION GUARD, not a hypothetical.** Run against production
 * data, it returns zero violations: the only live rows pointing at
 * soft-deleted targets anywhere in the schema are sub-recipe references to a
 * deleted recipe — see below — and every one of those is on an edge that is
 * deliberately exempt. A non-empty result from this detector is a real bug,
 * not noise to tune away.
 *
 * **Why the `subRecipeId` edges are exempt.**
 * `RecipeSectionIngredient.subRecipeId` and
 * `RecipeSectionIngredientOption.subRecipeId` are the edges marked
 * `allow-target-deleted` in `ENTITY_EDGE_SEMANTICS`: deleting a recipe
 * deliberately preserves the lines that use it as a sub-recipe
 * (`preserve-sub-recipe-pointer` in `DECLARED_EDGE_DELETE_POLICIES.recipe`,
 * `apps/web/src/domains/recipe/server/repo/crud.ts`) so parent recipes that used the
 * deleted recipe as a sub-recipe can still resolve the tombstone for
 * staleness detection and cascading recompute, instead of silently losing an
 * ingredient line. Auditing it as a violation would be flagging intended
 * behavior as a bug, so it is skipped entirely rather than reported and
 * explained away.
 *
 * `Location.parentId` is included like every other self-FK. The constraint
 * prevents a missing parent, while this audit catches the separate liveness
 * defect of a live child still pointing at a soft-deleted parent.
 *
 * **Why raw SQL instead of the Drizzle query builder.** Three edges are
 * self-referential (`Location.parentId`, `Project.parentProjectId`,
 * `Task.parentTaskId`) — source and target are the same table, which the
 * builder's `.innerJoin()` can only express with explicit table aliasing that
 * `INCOMING_EDGES`' generic `{ column }` shape doesn't carry. Worse,
 * interpolating a Drizzle column object into a `sql` select field silently
 * drops its table-qualifying prefix (the `drizzle-buildSelection-strips-
 * prefixes` hazard — it has already produced four bugs in this repo,
 * including silent self-joins), which is precisely the failure mode a
 * self-join query is most exposed to. Building one explicit `UNION ALL` of
 * hand-written, alias-qualified SQL fragments — table and column names always
 * routed through `sql.identifier()`, values always bound parameters — sidesteps
 * both problems and keeps every branch visually inspectable.
 */
import {
  type EdgeRole,
  type EdgeSemantics,
  referentialLivenessViolationSchema,
  type ReferentialLivenessViolation,
} from "@cubby/schemas/entity-integrity";
import {
  ENTITY_LINK_KINDS,
  entityLinkKinds,
  type EntityLinkKind,
} from "@cubby/schemas/entity-link-catalog";
import { allEntities, entityManifest } from "@cubby/schemas/entity-manifest";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import {
  expenseLineBasisSchema,
  expenseLineKindSchema,
} from "@cubby/schemas/expense-line-kind";
import { decisionChannel, decisionKind } from "@cubby/schemas/field-provenance";
import {
  ORDER_BANK_MATCH_WINDOW_DAYS,
  financialTransactionKind,
  financialTransactionStatus,
  purchaseSettlementKinds,
} from "@cubby/schemas/financial-transaction";
import type { EntityRef } from "@cubby/schemas/identifiers";
import {
  ENTITY_LABEL,
  parseEntityRef,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { mailEvent } from "@cubby/schemas/mailbox-research";
import {
  problemDetectors,
  type ProblemItem,
} from "@cubby/schemas/problems-raw-read";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import { importExtractionReviewReason } from "@cubby/schemas/purchase-import";
import { NORMALIZED_ORDER_ID_SQL } from "@cubby/schemas/purchase-order-identity";
import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sourceOccurrenceIdentityKind } from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { Column, getColumnTable, getTableName } from "drizzle-orm";
import { and, inArray, is, type SQL, sql } from "drizzle-orm";
import { getTableConfig, IndexedColumn, PgTable } from "drizzle-orm/pg-core";

import { normalizeTitle } from "~/lib/recipe-normalization";
import type { Database } from "~/server/db";
import { ENTITY_EDGE_SEMANTICS } from "~/server/db/entity-edge-semantics";
import { INCOMING_EDGES } from "~/server/db/entity-incoming-edges";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { findDirectedDependencyCycles } from "~/server/db/helpers/dependency-graph";
import { notDeleted } from "~/server/db/helpers/predicates";
import {
  cookbook,
  entityExternalId,
  entityLink,
  recipe,
} from "~/server/db/schema";
import { loadIntegrityProblemHooks } from "~/server/entity-kernel/plugins";
import { edgeOwnerIdSql } from "~/server/generic/entity-links/repo/entity-edge-source";
import { liveLinks } from "~/server/generic/entity-links/repo/entity-links";
import { lookupShortcodes } from "~/server/generic/shortcode/repo/shortcode-resolver";

/** Cap on returned rows per edge — a pathological backlog can't blow up the response. */
const ROW_CAP = 50;

/** Everything one SQL branch needs to check one `must-target-live` edge. */
interface EdgeAuditSpec {
  edgeKey: string;
  targetEntity: Entity;
  role: EdgeRole;
  label: string;
  sourceTableName: string;
  sourceColumnName: string;
  sourceIdColumnName: string;
  targetTableName: string;
  /** Whether the source table itself has a `deletedAt` column to guard on. */
  sourceSoftDeletable: boolean;
  /** Whether a declared index on the source table leads with the edge column. */
  sourceColumnIndexed: boolean;
  /** `EntityLink` edges read only their own link kind's rows. */
  scope: { column: string; value: string } | null;
}

/**
 * Derive one {@link EdgeAuditSpec} per `must-target-live` edge in
 * `INCOMING_EDGES`, skipping `allow-target-deleted` edges.
 *
 * Every derived fact is asserted against an independent source rather than
 * trusted: the source table/column names come from the Drizzle column itself
 * (`column.table` / `column.name`), then checked against the edge's own key
 * string — a mis-derivation (wrong table, wrong column) throws instead of
 * silently querying the wrong data.
 */
function buildEdgeAuditSpecs(): EdgeAuditSpec[] {
  const specs: EdgeAuditSpec[] = [];

  for (const targetEntity of allEntities) {
    const edgeMap = INCOMING_EDGES[targetEntity];
    const semanticsMap = ENTITY_EDGE_SEMANTICS[targetEntity];

    for (const [edgeKey, edge] of Object.entries(edgeMap)) {
      // SAFETY: INCOMING_EDGES and ENTITY_EDGE_SEMANTICS are both real typed
      // projections of the same ENTITY_EDGES source (entity-edges.gen.ts), so
      // their key sets are identical by construction — no runtime parity
      // check needed here, unlike when they were two independently
      // hand-kept maps.
      const semantics = (semanticsMap as Record<string, EdgeSemantics>)[
        edgeKey
      ]!;
      if (semantics.liveness.kind === "allow-target-deleted") continue;

      const column = edge.column;
      if (!is(getColumnTable(column), PgTable)) {
        throw new Error(
          `Edge "${edgeKey}"'s column is not attached to a PgTable — cannot derive its source table.`,
        );
      }
      const sourceTableConfig = getTableConfig(getColumnTable(column));
      const sourceTableName = sourceTableConfig.name;
      const sourceColumnName = column.name;
      const sourceIdColumnName =
        sourceTableConfig.columns.find((candidate) => candidate.primary)
          ?.name ??
        sourceTableConfig.columns.find((candidate) => candidate.name === "id")
          ?.name;
      if (!sourceIdColumnName) {
        throw new Error(
          `Source table "${sourceTableName}" has no primary/id column for liveness diagnostics.`,
        );
      }

      // A scoped (`EntityLink`) edge is keyed by its link kind and end; its
      // column must be that end's column on the link table.
      const linkEnd =
        sourceColumnName === "fromEntityId"
          ? "from"
          : sourceColumnName === "toEntityId"
            ? "to"
            : null;
      const derivedKey =
        edge.scope && sourceTableName === "EntityLink" && linkEnd
          ? `EntityLink[${edge.scope.value}].${linkEnd}`
          : `${sourceTableName}.${sourceColumnName}`;
      if (derivedKey !== edgeKey) {
        throw new Error(
          `INCOMING_EDGES key "${edgeKey}" does not match its column's actual table/column ` +
            `("${derivedKey}") — this edge is mis-keyed and would audit the wrong table.`,
        );
      }

      const targetTableName = entityManifest[targetEntity].dbTable;
      if (!targetTableName) {
        throw new Error(
          `Entity "${targetEntity}" has an incoming edge ("${edgeKey}") but no dbTable in ` +
            "entityManifest — only usda-food has no dbTable, and it declares no edges.",
        );
      }

      const sourceSoftDeletable = sourceTableConfig.columns.some(
        (c) => c.name === "deletedAt",
      );
      const leadsWith = (columns: readonly unknown[]) => {
        const first = columns[0];
        return (
          (is(first, IndexedColumn) || is(first, Column)) &&
          first.name === sourceColumnName
        );
      };
      const sourceColumnIndexed =
        column.primary ||
        column.isUnique ||
        sourceTableConfig.indexes.some((index) =>
          leadsWith(index.config.columns),
        ) ||
        [
          ...sourceTableConfig.uniqueConstraints,
          ...sourceTableConfig.primaryKeys,
        ].some((constraint) => leadsWith(constraint.columns));

      specs.push({
        edgeKey,
        targetEntity,
        role: semantics.role,
        label: semantics.label,
        sourceTableName,
        sourceColumnName,
        sourceIdColumnName,
        targetTableName,
        sourceSoftDeletable,
        sourceColumnIndexed,
        scope: edge.scope
          ? { column: edge.scope.column.name, value: edge.scope.value }
          : null,
      });
    }
  }

  return specs;
}

/**
 * The audit's query shape, shared by the count and detail reads.
 *
 * Each target table's soft-deleted rows are read once, into one materialized
 * CTE that every edge into that table reuses: a target named by many edges
 * (`Run`, `Product`, `LedgerParty`) is scanned once rather than once per edge.
 *
 * Tombstones are rare, so an edge whose column leads a declared index looks
 * its sources up by membership in that deleted set, an index condition that
 * probes only the deleted IDs. A plain join there lets the planner walk the
 * whole index instead (a merge join over every `Email.runId`), because it
 * cannot know deleted targets have few sources. An unindexed column keeps
 * the hash join: membership in a runtime array is a linear scan per row.
 */
const deletedTargetCte = (targetTableName: string) =>
  sql.identifier(`deleted ${targetTableName}`);

function deletedTargetCtes(specs: readonly EdgeAuditSpec[], columns: SQL): SQL {
  const targetTables = [...new Set(specs.map((s) => s.targetTableName))];
  return sql.join(
    targetTables.map(
      (table) => sql`${deletedTargetCte(table)} AS MATERIALIZED (
        SELECT ${columns} FROM ${sql.identifier(table)}
        WHERE "deletedAt" IS NOT NULL
      )`,
    ),
    sql`, `,
  );
}

/** One edge's live sources joined to its target table's tombstones. */
function edgeArm(spec: EdgeAuditSpec, columns: SQL, joins = sql``): SQL {
  const deleted = deletedTargetCte(spec.targetTableName);
  const column = sql`s.${sql.identifier(spec.sourceColumnName)}`;
  return sql`
    SELECT ${columns}
    FROM ${sql.identifier(spec.sourceTableName)} s
    JOIN ${deleted} t ON t.id = ${column}
    ${joins}
    WHERE ${spec.sourceColumnIndexed ? sql`${column} = ANY(ARRAY(SELECT id FROM ${deleted}))` : sql`true`}
    ${spec.sourceSoftDeletable ? sql`AND ${notDeleted("s")}` : sql``}
    ${spec.scope ? sql`AND s.${sql.identifier(spec.scope.column)} = ${spec.scope.value}` : sql``}
  `;
}

/** One violation, narrow enough to rank before any handle is hydrated. */
function detailArm(spec: EdgeAuditSpec, arm: number): SQL {
  const owner = edgeOwnerIdSql(spec.targetEntity, spec.edgeKey);
  const identifier = spec.sourceTableName === getTableName(entityExternalId);
  return edgeArm(
    spec,
    sql`${arm}::int AS arm,
        s.${sql.identifier(spec.sourceIdColumnName)}::text AS "sourceId",
        t.id::text AS "targetId",
        t.shortcode AS "targetHandle",
        ${owner ? sql`(${owner.ownerId})::uuid` : sql`NULL::uuid`} AS "ownerId",
        ${identifier ? sql`s.source` : sql`NULL::text`} AS "identifierSource",
        ${identifier ? sql`s.kind` : sql`NULL::text`} AS "identifierKind",
        ${identifier ? sql`s."externalId"` : sql`NULL::text`} AS "identifierValue"`,
    owner?.join,
  );
}

/**
 * Every edge's violations ranked once: the first {@link ROW_CAP} per edge
 * with that edge's exact total, then the owner handle for only those rows.
 */
function detailQuery(specs: readonly EdgeAuditSpec[]): SQL {
  return sql`
    WITH ${deletedTargetCtes(specs, sql`id, shortcode`)},
    violation AS (
      ${sql.join(
        specs.map((spec, arm) => detailArm(spec, arm)),
        sql` UNION ALL `,
      )}
    ),
    ranked AS (
      SELECT violation.*,
             row_number() OVER (PARTITION BY arm ORDER BY "sourceId", "targetId") AS rank,
             count(*) OVER (PARTITION BY arm)::int AS "count"
      FROM violation
    )
    -- includes-deleted: the owner's handle names the row even when it is deleted.
    SELECT ranked.arm, ranked."sourceId", ranked."targetId", ranked."targetHandle",
           source_entity.shortcode AS "sourceHandle",
           ranked."identifierSource", ranked."identifierKind", ranked."identifierValue",
           ranked."count"
    FROM ranked
    LEFT JOIN "Entity" source_entity ON source_entity.id = ranked."ownerId"
    WHERE ranked.rank <= ${ROW_CAP}
    ORDER BY ranked.arm, ranked.rank
  `;
}

function countQuery(specs: readonly EdgeAuditSpec[]): SQL {
  return sql`
    WITH ${deletedTargetCtes(specs, sql`id`)}
    SELECT count(*)::int AS "count"
    FROM (${sql.join(
      specs.map((spec) => edgeArm(spec, sql`1`)),
      sql` UNION ALL `,
    )}) violation
  `;
}

function describeViolation(
  spec: EdgeAuditSpec,
  shown: number,
  trueCount: number,
): string {
  const base =
    `A live ${spec.sourceTableName} row (${spec.label}) still points at a ` +
    `soft-deleted ${spec.targetEntity} — via ${spec.edgeKey}.`;
  if (trueCount > shown) {
    return `${base} Showing ${shown} of ${trueCount} total violations on this edge (capped at ${ROW_CAP}).`;
  }
  return base;
}

type DetailRow = Record<string, string | number | null> & {
  arm: number;
  sourceId: string;
  targetId: string;
  targetHandle: string;
  sourceHandle: string | null;
  identifierSource: string | null;
  identifierKind: string | null;
  identifierValue: string | null;
  count: number;
};

export const countReferentialLivenessViolations = async (
  db: Database,
): Promise<number> => {
  const result = await getDb(db).execute<{ count: number }>(
    countQuery(buildEdgeAuditSpecs()),
  );
  return Number(result.rows[0]?.count ?? 0);
};

export type ReferentialLivenessRepairPlan = {
  totalViolations: number;
  eligibleTotal: number;
  eligibleBatch: Array<{
    targetEntity: string;
    edgeKey: string;
    targetId: string;
  }>;
};

const REPAIR_BATCH_LIMIT = 500;

/**
 * Queries referential-liveness violations eligible for automated cascade repair,
 * excluding any soft-deleted parent that also carries a live non-repairable
 * (`must-target-live`) violation *before* applying the batch limit.
 */
export const findEligibleReferentialLivenessRepairs = async (
  db: Database,
  isRepairable: (
    targetEntity: string,
    sourceTable: string,
    edgeKey: string,
  ) => boolean,
): Promise<ReferentialLivenessRepairPlan> => {
  const specs = buildEdgeAuditSpecs();
  if (specs.length === 0) {
    return { totalViolations: 0, eligibleTotal: 0, eligibleBatch: [] };
  }
  const repairableSpecs = specs.filter((spec) =>
    isRepairable(spec.targetEntity, spec.sourceTableName, spec.edgeKey),
  );
  const nonRepairableSpecs = specs.filter(
    (spec) =>
      !isRepairable(spec.targetEntity, spec.sourceTableName, spec.edgeKey),
  );

  const totalViolations = await countReferentialLivenessViolations(db);
  if (repairableSpecs.length === 0 || totalViolations === 0) {
    return { totalViolations, eligibleTotal: 0, eligibleBatch: [] };
  }

  const allCtes = deletedTargetCtes(specs, sql`id`);
  const repairableUnion = sql.join(
    repairableSpecs.map((spec) =>
      edgeArm(
        spec,
        sql`${spec.targetEntity}::text AS "targetEntity", ${spec.edgeKey}::text AS "edgeKey", t.id::text AS "targetId"`,
      ),
    ),
    sql` UNION ALL `,
  );
  const blockedCte =
    nonRepairableSpecs.length > 0
      ? sql`
          blocked_targets AS (
            SELECT DISTINCT "targetEntity", "targetId"
            FROM (${sql.join(
              nonRepairableSpecs.map((spec) =>
                edgeArm(
                  spec,
                  sql`${spec.targetEntity}::text AS "targetEntity", t.id::text AS "targetId"`,
                ),
              ),
              sql` UNION ALL `,
            )}) blocked_edges
          ),
        `
      : sql`
          blocked_targets AS (
            SELECT NULL::text AS "targetEntity", NULL::text AS "targetId" WHERE false
          ),
        `;

  const rows = await getDb(db).execute<{
    targetEntity: string;
    edgeKey: string;
    targetId: string;
    eligibleTotal: number;
  }>(
    sql`
      WITH ${allCtes},
      ${blockedCte}
      eligible AS (
        SELECT r."targetEntity", r."edgeKey", r."targetId"
        FROM (${repairableUnion}) r
        WHERE NOT EXISTS (
          SELECT 1 FROM blocked_targets b
          WHERE b."targetEntity" = r."targetEntity"
            AND b."targetId" = r."targetId"
        )
      ),
      counted AS (
        SELECT "targetEntity", "edgeKey", "targetId",
               count(*) OVER ()::int AS "eligibleTotal"
        FROM eligible
        ORDER BY "targetEntity", "targetId", "edgeKey"
        LIMIT ${REPAIR_BATCH_LIMIT}
      )
      SELECT "targetEntity", "edgeKey", "targetId", "eligibleTotal"
      FROM counted
    `,
    "objects",
  );

  const eligibleTotal = Number(rows[0]?.eligibleTotal ?? 0);
  return {
    totalViolations,
    eligibleTotal,
    eligibleBatch: rows.map((row) => ({
      targetEntity: row.targetEntity,
      edgeKey: row.edgeKey,
      targetId: row.targetId,
    })),
  };
};

export const findViolatingTargetIdsForEdges = async (
  db: Database,
  targetEntity: string,
  edgeKeys: readonly string[],
  targetIds: readonly string[],
): Promise<Set<string>> => {
  if (edgeKeys.length === 0 || targetIds.length === 0) return new Set();
  const keySet = new Set(edgeKeys);
  const specs = buildEdgeAuditSpecs().filter(
    (spec) => spec.targetEntity === targetEntity && keySet.has(spec.edgeKey),
  );
  if (specs.length === 0) return new Set();
  const idList = sql.join(
    targetIds.map((id) => sql`${id}::uuid`),
    sql`, `,
  );
  const rows = await getDb(db).execute<{ targetId: string }>(
    sql`
      WITH ${deletedTargetCtes(specs, sql`id`)}
      SELECT DISTINCT violation."targetId"::text AS "targetId"
      FROM (${sql.join(
        specs.map((spec) => edgeArm(spec, sql`t.id AS "targetId"`)),
        sql` UNION ALL `,
      )}) violation
      WHERE violation."targetId" IN (${idList})
    `,
    "objects",
  );
  return new Set(rows.map((row) => row.targetId));
};

/**
 * Every live row whose FK points at a soft-deleted target, across every
 * `must-target-live` incoming edge. See the file-level doc comment for the
 * invariant, why it's a regression guard, and the audit exemption
 * (the two `subRecipeId` edges are skipped entirely).
 *
 * One round trip: each edge's first {@link ROW_CAP} violations, each carrying
 * that edge's exact total. When the total exceeds what was returned, that
 * edge's violations say so in their `description`.
 */
export const findReferentialLivenessViolations = async (
  db: Database,
): Promise<ReferentialLivenessViolation[]> => {
  const specs = buildEdgeAuditSpecs();
  const detailResult = await getDb(db).execute<DetailRow>(
    detailQuery(specs),
    "objects",
  );

  const shownByArm = new Map<number, number>();
  for (const row of detailResult) {
    shownByArm.set(row.arm, (shownByArm.get(row.arm) ?? 0) + 1);
  }

  return detailResult.map((row): ReferentialLivenessViolation => {
    const spec = specs[row.arm];
    if (!spec) {
      throw new Error(
        `Detail row references unknown edge arm ${row.arm} — the detail query and specs have drifted.`,
      );
    }
    const shown = shownByArm.get(row.arm) ?? 0;
    const trueCount = Number(row.count);

    return referentialLivenessViolationSchema.parse({
      edgeKey: spec.edgeKey,
      role: spec.role,
      targetEntity: spec.targetEntity,
      targetId: row.targetId,
      targetHandle: row.targetHandle,
      sourceTable: spec.sourceTableName,
      sourceId: row.sourceId,
      sourceHandle: row.sourceHandle,
      identifier:
        row.identifierSource && row.identifierKind && row.identifierValue
          ? {
              source: row.identifierSource,
              kind: row.identifierKind,
              externalId: row.identifierValue,
            }
          : null,
      description: describeViolation(spec, shown, trueCount),
    });
  });
};

type DependencyCycle = ProblemItem<"dependencyCycles">;

/**
 * Every link kind declared `acyclic`, ordered by kind. The dependencyCycles
 * row contract names the entities a reported cycle may hold; an acyclic kind
 * over any other entity stays unchecked until that contract admits it.
 */
const ACYCLIC_LINK_FAMILIES = [...entityLinkKinds].sort().flatMap((kind) => {
  const declaration = ENTITY_LINK_KINDS[kind];
  if (!declaration.acyclic) return [];
  const entity = problemDetectors.dependencyCycles.item.shape.entity.safeParse(
    declaration.from,
  );
  return entity.success ? [{ kind, entity: entity.data }] : [];
});

async function dependencyCyclePaths(
  db: Database,
  kind: EntityLinkKind,
): Promise<string[][]> {
  const rows = await getDb(db)
    .select({ from: entityLink.fromEntityId, to: entityLink.toEntityId })
    .from(entityLink)
    .where(liveLinks(kind));
  return findDirectedDependencyCycles(
    rows.map((row) => ({ from: String(row.from), to: String(row.to) })),
  );
}

const acyclicFamilyPaths = (db: Database) =>
  Promise.all(
    ACYCLIC_LINK_FAMILIES.map(async ({ kind, entity }) => ({
      entity,
      paths: await dependencyCyclePaths(db, kind),
    })),
  );

/** Out-of-band cycles that bypassed the locked repository replacement path. */
export async function findDependencyCycles(
  db: Database,
): Promise<DependencyCycle[]> {
  const families = await acyclicFamilyPaths(db);
  const refs: EntityRef[] = families.flatMap(({ entity, paths }) =>
    paths.flatMap((path) => path.map((id) => parseEntityRef(entity, id))),
  );
  const shortcodes = await lookupShortcodes(db, refs);

  return families.flatMap(({ entity, paths }) =>
    paths.map((path): DependencyCycle => {
      const publicPath = path.map((id) => {
        const code = shortcodes.get(entityRefKey(entity, id));
        if (!code) {
          throw new Error(
            `${entity} dependency cycle references a row with no shortcode: ${id}`,
          );
        }
        return parseShortcodeFor(entity, code);
      });
      return {
        entity,
        path: publicPath,
        description: `${ENTITY_LABEL[entity]} dependency cycle: ${publicPath.join(" → ")}.`,
      };
    }),
  );
}

export async function countDependencyCycles(db: Database): Promise<number> {
  const families = await acyclicFamilyPaths(db);
  return families.reduce((total, { paths }) => total + paths.length, 0);
}

type DuplicateSettledMoneyRow = {
  kind: "over_allocated_transaction" | "duplicate_provider_booking";
  transactionId: string;
  peerTransactionIds: string[] | null;
  purchaseIds: string[] | null;
  amountMinor: string | number;
  allocatedMinor: string | number;
};

/**
 * Bounded read-only detector for duplicate or over-allocated settled money:
 * (1) live non-void bank transactions whose active allocations exceed their
 *     amount (or contradict sign on non-adjustment transactions), and
 * (2) live open provider occurrences booked onto multiple live transactions.
 */
export async function findDuplicateSettledMoney(
  db: Database,
): Promise<ProblemItem<"duplicateSettledMoney">[]> {
  const kinds = problemDetectors.duplicateSettledMoney.item.shape.kind.enum;
  const result = await getDb(db).execute<DuplicateSettledMoneyRow>(
    sql`(
      SELECT
        ${kinds.over_allocated_transaction}::text AS kind,
        ft.shortcode AS "transactionId",
        ARRAY[]::text[] AS "peerTransactionIds",
        array_agg(DISTINCT p.shortcode ORDER BY p.shortcode) AS "purchaseIds",
        ft."amountMinor"::bigint AS "amountMinor",
        sum(a."amountMinor")::bigint AS "allocatedMinor"
      FROM "FinancialTransaction" ft
      JOIN "FinancialTransactionAllocation" a
        ON a."transactionId" = ft.id AND ${notDeleted("a")}
      JOIN "Purchase" p
        ON p.id = a."purchaseId" AND ${notDeleted("p")}
      WHERE ${notDeleted("ft")}
        AND ft.status <> ${financialTransactionStatus.enum.void}
      GROUP BY ft.id, ft.shortcode, ft."amountMinor", ft.kind
      HAVING abs(sum(a."amountMinor")) > abs(ft."amountMinor")
        OR (
          ft.kind <> ${financialTransactionKind.enum.adjustment}
          AND sum(a."amountMinor") <> 0
          AND sign(sum(a."amountMinor")) <> sign(ft."amountMinor")
        )
      ORDER BY abs(sum(a."amountMinor") - ft."amountMinor") DESC, ft.shortcode
      LIMIT ${ROW_CAP}
    )
    UNION ALL
    (
      WITH provider_bookings AS (
        SELECT
          o.source,
          o."identityScope",
          o."providerIdentity",
          ft.id AS "transactionUuid",
          ft.shortcode AS "transactionShortcode",
          ft."amountMinor"
        FROM "SourceTransactionRecord" o
        JOIN "FinancialTransaction" ft
          ON ft.id = o."acceptedTransactionId"
         AND ${notDeleted("ft")}
         AND ft.status <> ${financialTransactionStatus.enum.void}
        WHERE o.id = o."eventId"
          AND o."retiredAt" IS NULL
          AND o."identityKind" = ${sourceOccurrenceIdentityKind.enum.provider}
          AND o."providerIdentity" IS NOT NULL
          AND o."withdrawnAt" IS NULL
          AND o."supersededByEventId" IS NULL
          AND o.disposition <> ${sourceTransactionRecordDisposition.enum.ignored}
      )
      SELECT
        ${kinds.duplicate_provider_booking}::text AS kind,
        min("transactionShortcode") AS "transactionId",
        array_agg(DISTINCT "transactionShortcode" ORDER BY "transactionShortcode") AS "peerTransactionIds",
        ARRAY[]::text[] AS "purchaseIds",
        max("amountMinor")::bigint AS "amountMinor",
        sum("amountMinor")::bigint AS "allocatedMinor"
      FROM provider_bookings
      GROUP BY source, "identityScope", "providerIdentity"
      HAVING count(DISTINCT "transactionUuid") > 1
      ORDER BY min("transactionShortcode")
      LIMIT ${ROW_CAP}
    )`,
  );

  return result.rows.slice(0, ROW_CAP).map((row) => {
    const transactionId = parseShortcodeFor(
      "financialTransaction",
      row.transactionId,
    );
    const peerTransactionIds = (row.peerTransactionIds ?? []).map((code) =>
      parseShortcodeFor("financialTransaction", code),
    );
    const purchaseIds = (row.purchaseIds ?? []).map((code) =>
      parseShortcodeFor("purchase", code),
    );
    const amountMinor = Number(row.amountMinor);
    const allocatedMinor = Number(row.allocatedMinor);
    const description =
      row.kind === "over_allocated_transaction"
        ? `Transaction ${transactionId} (${amountMinor}¢) has ${allocatedMinor}¢ allocated across ${purchaseIds.join(", ")}.`
        : `Provider transaction identity is booked onto multiple live transactions: ${peerTransactionIds.join(", ")}.`;
    return problemDetectors.duplicateSettledMoney.item.parse({
      kind: row.kind,
      transactionId,
      peerTransactionIds,
      purchaseIds,
      amountMinor,
      allocatedMinor,
      description,
    });
  });
}

type DuplicateIssuerOrderIdRow = {
  vendorId: string;
  vendorName: string;
  normalizedOrderId: string;
  purchaseIds: string[];
  statedTotalsMinor: (string | number | null)[];
};

/**
 * Bounded read-only detector for issuer-scoped order-ID duplicates independent
 * of date and stated total (catches original + zeroed cancellation, revised
 * totals, and undated duplicates while honoring explicit `distinct` decisions).
 */
export async function findDuplicateIssuerOrderIds(
  db: Database,
): Promise<ProblemItem<"duplicateIssuerOrderIds">[]> {
  const result = await getDb(db).execute<DuplicateIssuerOrderIdRow>(sql`
    WITH normalized AS (
      SELECT
        p.id,
        p.shortcode,
        p."vendorId",
        v.shortcode AS "vendorShortcode",
        v.name AS "vendorName",
        p."statedTotalMinor",
        lower(regexp_replace(COALESCE(p."orderId", ''), '[^a-zA-Z0-9]', '', 'g')) AS norm_oid
      FROM "Purchase" p
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      WHERE ${notDeleted("p")}
        AND p."orderId" IS NOT NULL
    ),
    grouped AS (
      SELECT
        "vendorId",
        "vendorShortcode",
        "vendorName",
        norm_oid,
        array_agg(id ORDER BY shortcode) AS purchase_uuids,
        array_agg(shortcode ORDER BY shortcode) AS "purchaseIds",
        array_agg("statedTotalMinor" ORDER BY shortcode) AS "statedTotalsMinor"
      FROM normalized
      WHERE norm_oid <> ''
      GROUP BY "vendorId", "vendorShortcode", "vendorName", norm_oid
      HAVING count(*) > 1
    )
    SELECT
      g."vendorShortcode" AS "vendorId",
      g."vendorName",
      g.norm_oid AS "normalizedOrderId",
      g."purchaseIds",
      g."statedTotalsMinor"
    FROM grouped g
    WHERE NOT (
      cardinality(g.purchase_uuids) = 2
      AND EXISTS (
        SELECT 1 FROM "Decision" d
        WHERE d.channel = ${decisionChannel.enum.identity}
          AND d.kind = ${decisionKind.enum.distinct}
          AND d.subject = 'purchase:' || least(g.purchase_uuids[1]::text, g.purchase_uuids[2]::text)
          AND d.other = 'purchase:' || greatest(g.purchase_uuids[1]::text, g.purchase_uuids[2]::text)
      )
    )
    ORDER BY g."vendorName", g.norm_oid
    LIMIT ${ROW_CAP}
  `);

  return result.rows.map((row) => {
    const vendorId = parseShortcodeFor("vendor", row.vendorId);
    const purchaseIds = row.purchaseIds.map((code) =>
      parseShortcodeFor("purchase", code),
    );
    const statedTotalsMinor = row.statedTotalsMinor.map((val) =>
      val === null ? null : Number(val),
    );
    return problemDetectors.duplicateIssuerOrderIds.item.parse({
      vendorId,
      vendorName: row.vendorName,
      normalizedOrderId: row.normalizedOrderId,
      purchaseIds,
      statedTotalsMinor,
      description: `${row.vendorName} order ${row.normalizedOrderId} appears on ${purchaseIds.length} live Purchases: ${purchaseIds.join(", ")}.`,
    });
  });
}

type UnsettledOrderBankDuplicateRow = {
  vendorId: string;
  vendorName: string;
  orderPurchaseId: string;
  bankPurchaseId: string;
  orderDate: string;
  bankDate: string;
  orderTotalMinor: string | number;
  bankTotalMinor: string | number;
};

/**
 * Finds unsettled, itemized, non-cancelled accepted-order Purchases sitting
 * within `DEFAULT_MATCH_WINDOW_DAYS` of a same-vendor bank-booked lump Purchase
 * at a matching or near-matching total (honoring explicit `distinct` decisions).
 */
export async function findUnsettledOrdersWithBankDuplicates(
  db: Database,
): Promise<ProblemItem<"unsettledOrdersWithBankDuplicates">[]> {
  const settlementKindsSql = sql.raw(
    purchaseSettlementKinds.map((kind) => `'${kind}'`).join(", "),
  );
  const result = await getDb(db).execute<UnsettledOrderBankDuplicateRow>(sql`
    WITH accepted_purchase_ids AS MATERIALIZED (
      SELECT DISTINCT coalesce(owner."mergedIntoId", o."purchaseId") AS purchase_id
      FROM "SourceOrderObservation" o
      LEFT JOIN "Entity" owner ON owner.id = o."purchaseId"
      WHERE o."purchaseId" IS NOT NULL
      UNION
      SELECT DISTINCT coalesce(owner."mergedIntoId", (reimport.value->>'purchaseId')::uuid) AS purchase_id
      FROM "Decision" reimport
      LEFT JOIN "Entity" owner ON owner.id = (reimport.value->>'purchaseId')::uuid
      WHERE reimport.channel = ${decisionChannel.enum.assignment}
        AND reimport.field = 'reimport-purchase'
        AND reimport.kind = ${decisionKind.enum.set}
        AND reimport.value->>'observationId' IS NOT NULL
    ),
    settled_purchase_totals AS MATERIALIZED (
      SELECT
        fta."purchaseId" AS purchase_id,
        bool_or(ft.status <> ${financialTransactionStatus.enum.void}) AS has_non_void,
        coalesce(
          sum(fta."amountMinor") FILTER (WHERE ft.status = ${financialTransactionStatus.enum.posted}),
          0
        )::bigint AS posted_minor
      FROM "FinancialTransactionAllocation" fta
      JOIN "FinancialTransaction" ft
        ON ft.id = fta."transactionId"
       AND ${notDeleted("ft")}
       AND ft.kind IN (${settlementKindsSql})
      WHERE ${notDeleted("fta")}
      GROUP BY fta."purchaseId"
    ),
    unsettled_orders AS (
      SELECT
        p.id,
        p.shortcode,
        p."vendorId",
        v.shortcode AS "vendorShortcode",
        v.name AS "vendorName",
        p.date,
        coalesce(p."purchaserOverrideId", va."ledgerPartyId") AS effective_purchaser_id,
        coalesce(
          p."statedTotalMinor",
          sum(e."costMinor") FILTER (WHERE NOT e.future AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor} AND e."costMinor" IS NOT NULL)
        )::bigint AS total_minor
      FROM "Purchase" p
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      LEFT JOIN accepted_purchase_ids ap ON ap.purchase_id = p.id
      LEFT JOIN settled_purchase_totals spt ON spt.purchase_id = p.id
      JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      WHERE ${notDeleted("p")}
        AND p."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}
        AND p.date IS NOT NULL
        AND (p."orderId" IS NOT NULL OR ap.purchase_id IS NOT NULL)
        AND NOT coalesce(spt.has_non_void, false)
      GROUP BY p.id, p.shortcode, p."vendorId", v.shortcode, v.name, p.date, p."purchaserOverrideId", va."ledgerPartyId", p."statedTotalMinor"
      HAVING bool_or(e."lineBasis" = ${expenseLineBasisSchema.enum.item_line})
    ),
    bank_lumps AS (
      SELECT
        p.id,
        p.shortcode,
        p."vendorId",
        p.date,
        coalesce(p."purchaserOverrideId", va."ledgerPartyId") AS effective_purchaser_id,
        spt.posted_minor AS bank_minor
      FROM "Purchase" p
      JOIN settled_purchase_totals spt ON spt.purchase_id = p.id AND spt.posted_minor > 0
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      LEFT JOIN accepted_purchase_ids ap ON ap.purchase_id = p.id
      JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      WHERE ${notDeleted("p")}
        AND p."lifecycleDisposition" <> ${purchaseLifecycleDisposition.enum.cancelled}
        AND p."orderId" IS NULL
        AND p.date IS NOT NULL
        AND ap.purchase_id IS NULL
      GROUP BY p.id, p.shortcode, p."vendorId", p.date, p."purchaserOverrideId", va."ledgerPartyId", spt.posted_minor
      HAVING count(e.id) = 1
         AND bool_and(e."lineBasis" = ${expenseLineBasisSchema.enum.allocation} AND e."economicRole" = ${expenseEconomicRoleSchema.enum.vendor})
    ),
    ranked_pairs AS (
      SELECT
        u."vendorShortcode" AS "vendorId",
        u."vendorName",
        u.id AS order_uuid,
        b.id AS bank_uuid,
        u.shortcode AS "orderPurchaseId",
        b.shortcode AS "bankPurchaseId",
        u.date::text AS "orderDate",
        b.date::text AS "bankDate",
        u.total_minor AS "orderTotalMinor",
        b.bank_minor AS "bankTotalMinor",
        row_number() OVER (
          PARTITION BY u.id
          ORDER BY abs(u.total_minor - b.bank_minor) ASC, abs(b.date - u.date) ASC, b.shortcode ASC
        ) AS pair_rank
      FROM unsettled_orders u
      JOIN bank_lumps b
        ON b."vendorId" = u."vendorId"
       AND b.id <> u.id
       AND abs(b.date - u.date) <= ${ORDER_BANK_MATCH_WINDOW_DAYS}
       AND (
         u.effective_purchaser_id IS NULL
         OR b.effective_purchaser_id IS NULL
         OR u.effective_purchaser_id = b.effective_purchaser_id
       )
      WHERE u.total_minor > 0
        AND b.bank_minor > 0
        AND abs(u.total_minor - b.bank_minor) <= greatest(200, round(abs(u.total_minor) * 0.15))
        AND NOT EXISTS (
          SELECT 1 FROM "DecisionCurrentState" d
          WHERE d.channel = ${decisionChannel.enum.identity}
            AND d.kind = ${decisionKind.enum.distinct}
            AND d.subject = 'purchase:' || least(u.id::text, b.id::text)
            AND d.other = 'purchase:' || greatest(u.id::text, b.id::text)
        )
    )
    SELECT
      "vendorId",
      "vendorName",
      "orderPurchaseId",
      "bankPurchaseId",
      "orderDate",
      "bankDate",
      "orderTotalMinor",
      "bankTotalMinor"
    FROM ranked_pairs
    WHERE pair_rank = 1
    ORDER BY "orderDate" DESC, "orderPurchaseId"
    LIMIT ${ROW_CAP}
  `);

  return result.rows.map((row) => {
    const vendorId = parseShortcodeFor("vendor", row.vendorId);
    const orderPurchaseId = parseShortcodeFor("purchase", row.orderPurchaseId);
    const bankPurchaseId = parseShortcodeFor("purchase", row.bankPurchaseId);
    const orderTotalMinor = Number(row.orderTotalMinor);
    const bankTotalMinor = Number(row.bankTotalMinor);
    const orderDollars = (orderTotalMinor / 100).toFixed(2);
    const bankDollars = (bankTotalMinor / 100).toFixed(2);
    return problemDetectors.unsettledOrdersWithBankDuplicates.item.parse({
      vendorId,
      vendorName: row.vendorName,
      orderPurchaseId,
      bankPurchaseId,
      orderDate: row.orderDate,
      bankDate: row.bankDate,
      orderTotalMinor,
      bankTotalMinor,
      description: `${row.vendorName} unsettled order ${orderPurchaseId} ($${orderDollars}, ${row.orderDate}) sits beside bank-booked lump ${bankPurchaseId} ($${bankDollars}, ${row.bankDate}). Import the final receipt or reconcile them.`,
    });
  });
}

type CancellationConservationRow = {
  kind:
    | "unlinked_cancellation_offset"
    | "cancelled_purchase_nonzero_net"
    | "cancelled_product_nonzero_quantity";
  purchaseId: string;
  productId: string | null;
  expenseIds: string[];
  netCents: string | number;
  netQuantity: string | number;
};

/**
 * Bounded read-only detector for cancellation/refund cent and quantity
 * conservation violations:
 * (1) unlinked negative cancellation offset (`productId IS NULL`) beside a
 *     positive product-linked line on the same Purchase (the `PRD-9B5T` bug),
 * (2) unsettled `lifecycleDisposition = 'cancelled'` Purchase with non-zero
 *     net vendor cents, and
 * (3) `lifecycleDisposition = 'cancelled'` Purchase leaving non-zero net
 *     quantity on a linked Product.
 */
export async function findCancellationConservationViolations(
  db: Database,
): Promise<ProblemItem<"cancellationConservationViolations">[]> {
  const kinds =
    problemDetectors.cancellationConservationViolations.item.shape.kind.enum;
  const vendorRole = expenseEconomicRoleSchema.enum.vendor;
  const cancelledDisposition = purchaseLifecycleDisposition.enum.cancelled;
  const nonProductLineKinds = [
    expenseLineKindSchema.enum.tax,
    expenseLineKindSchema.enum.shipping,
    expenseLineKindSchema.enum.tip,
    expenseLineKindSchema.enum.fee,
  ];
  const result = await getDb(db).execute<CancellationConservationRow>(sql`
    (
      WITH unlinked_offsets AS (
        SELECT
          e."purchaseId",
          array_agg(e.shortcode ORDER BY e.shortcode) AS offset_codes,
          sum(e."costMinor")::bigint AS offset_cents
        FROM "Expense" e
        WHERE ${notDeleted("e")}
          AND e."purchaseId" IS NOT NULL
          AND e."productId" IS NULL
          AND NOT (e."lineKind" = ANY(${textArrayParam(nonProductLineKinds)}))
          AND e."costMinor" IS NOT NULL
          AND e."costMinor" < 0
          AND lower(e.name) LIKE '%cancel%'
        GROUP BY e."purchaseId"
      ),
      product_legs AS (
        SELECT
          e."purchaseId",
          e."productId",
          pr.shortcode AS "productShortcode",
          array_agg(e.shortcode ORDER BY e.shortcode) AS product_expense_codes,
          sum(coalesce(e."costMinor", 0))::bigint AS product_cents,
          sum(coalesce(e."productQuantity", 0))::double precision AS product_qty
        FROM "Expense" e
        JOIN "Product" pr ON pr.id = e."productId" AND ${notDeleted("pr")}
        WHERE ${notDeleted("e")}
          AND e."purchaseId" IS NOT NULL
          AND e."productId" IS NOT NULL
        GROUP BY e."purchaseId", e."productId", pr.shortcode
        HAVING sum(coalesce(e."costMinor", 0)) > 0
      )
      SELECT
        ${kinds.unlinked_cancellation_offset}::text AS kind,
        p.shortcode AS "purchaseId",
        pl."productShortcode" AS "productId",
        pl.product_expense_codes || uo.offset_codes AS "expenseIds",
        pl.product_cents AS "netCents",
        pl.product_qty AS "netQuantity"
      FROM unlinked_offsets uo
      JOIN product_legs pl ON pl."purchaseId" = uo."purchaseId"
      JOIN "Purchase" p ON p.id = uo."purchaseId" AND ${notDeleted("p")}
      ORDER BY abs(pl.product_cents) DESC, p.shortcode
      LIMIT ${ROW_CAP}
    )
    UNION ALL
    (
      SELECT
        ${kinds.cancelled_purchase_nonzero_net}::text AS kind,
        p.shortcode AS "purchaseId",
        NULL::text AS "productId",
        coalesce(array_agg(e.shortcode ORDER BY e.shortcode) FILTER (WHERE e.id IS NOT NULL), ARRAY[]::text[]) AS "expenseIds",
        coalesce(sum(e."costMinor") FILTER (WHERE e."economicRole" = ${vendorRole}), 0)::bigint AS "netCents",
        0::double precision AS "netQuantity"
      FROM "Purchase" p
      LEFT JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      WHERE ${notDeleted("p")}
        AND p."lifecycleDisposition" = ${cancelledDisposition}
        AND NOT EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" a
          WHERE a."purchaseId" = p.id AND ${notDeleted("a")}
        )
      GROUP BY p.id, p.shortcode
      HAVING coalesce(sum(e."costMinor") FILTER (WHERE e."economicRole" = ${vendorRole}), 0) <> 0
      ORDER BY abs(coalesce(sum(e."costMinor") FILTER (WHERE e."economicRole" = ${vendorRole}), 0)) DESC, p.shortcode
      LIMIT ${ROW_CAP}
    )
    UNION ALL
    (
      SELECT
        ${kinds.cancelled_product_nonzero_quantity}::text AS kind,
        p.shortcode AS "purchaseId",
        pr.shortcode AS "productId",
        array_agg(e.shortcode ORDER BY e.shortcode) AS "expenseIds",
        coalesce(sum(e."costMinor"), 0)::bigint AS "netCents",
        coalesce(sum(CASE WHEN e."costMinor" > 0 THEN abs(e."productQuantity") WHEN e."costMinor" < 0 THEN -abs(e."productQuantity") ELSE e."productQuantity" END), 0)::double precision AS "netQuantity"
      FROM "Purchase" p
      JOIN "Expense" e ON e."purchaseId" = p.id AND ${notDeleted("e")}
      JOIN "Product" pr ON pr.id = e."productId" AND ${notDeleted("pr")}
      WHERE ${notDeleted("p")}
        AND p."lifecycleDisposition" = ${cancelledDisposition}
      GROUP BY p.id, p.shortcode, pr.id, pr.shortcode
      HAVING abs(coalesce(sum(CASE WHEN e."costMinor" > 0 THEN abs(e."productQuantity") WHEN e."costMinor" < 0 THEN -abs(e."productQuantity") ELSE e."productQuantity" END), 0)) > 1e-9
      ORDER BY abs(coalesce(sum(CASE WHEN e."costMinor" > 0 THEN abs(e."productQuantity") WHEN e."costMinor" < 0 THEN -abs(e."productQuantity") ELSE e."productQuantity" END), 0)) DESC, p.shortcode
      LIMIT ${ROW_CAP}
    )
  `);

  return result.rows.slice(0, ROW_CAP).map((row) => {
    const purchaseId = parseShortcodeFor("purchase", row.purchaseId);
    const productId = row.productId
      ? parseShortcodeFor("product", row.productId)
      : null;
    const expenseIds = row.expenseIds.map((code) =>
      parseShortcodeFor("expense", code),
    );
    const netCents = Number(row.netCents);
    const netQuantity = Number(row.netQuantity);
    const description =
      row.kind === "unlinked_cancellation_offset"
        ? `Purchase ${purchaseId} has an unlinked negative cancellation offset leaving ${netCents}¢ on ${productId ?? "a product"} (${expenseIds.join(", ")}).`
        : row.kind === "cancelled_purchase_nonzero_net"
          ? `Cancelled Purchase ${purchaseId} has non-zero net vendor spend (${netCents}¢) with no settlement.`
          : `Cancelled Purchase ${purchaseId} leaves non-zero net quantity (${netQuantity}) on ${productId ?? "a product"}.`;
    return problemDetectors.cancellationConservationViolations.item.parse({
      kind: row.kind,
      purchaseId,
      productId,
      expenseIds,
      netCents,
      netQuantity,
      description,
    });
  });
}

type UnappliedOrderCancellationRow = {
  purchaseId: string;
  vendorId: string;
  vendorName: string;
  orderId: string | null;
  statedTotalMinor: string | number | null;
  netVendorCents: string | number;
  evidenceKind: "observation" | "email_link";
  emailId: string | null;
  observationId: string | null;
};

/**
 * Surfaces live active Purchases sitting beside current whole-order cancellation
 * evidence (either a current `sourceEvent = 'cancelled'` SourceOrderObservation
 * or a current linked `event = 'cancelled'` OrderMailEvent) that has not been
 * applied and has not been dismissed or resolved in `DecisionCurrentState`.
 */
export async function findUnappliedOrderCancellations(
  db: Database,
): Promise<ProblemItem<"unappliedOrderCancellation">[]> {
  const { emailLinkDecisionsForPurchasesSql } =
    await loadIntegrityProblemHooks();
  const vendorRole = expenseEconomicRoleSchema.enum.vendor;
  const cancelledDisposition = purchaseLifecycleDisposition.enum.cancelled;
  const cancelledMailEvent = mailEvent.enum.cancelled;
  const emailSubjectType = entitySchema.enum.email;
  const evidenceKinds =
    problemDetectors.unappliedOrderCancellation.item.shape.evidenceKind.enum;
  const partialCancellationScope = "partial";
  const browserHoldReason =
    importExtractionReviewReason.enum.browser_review_hold;
  const normalizedOrderIdExpr = (expr: SQL) =>
    sql`${sql.raw(NORMALIZED_ORDER_ID_SQL[0])}${expr}${sql.raw(NORMALIZED_ORDER_ID_SQL[1])}`;

  const result = await getDb(db).execute<UnappliedOrderCancellationRow>(sql`
    WITH raw_obs_candidates AS (
      SELECT
        p.id AS "purchaseUuid",
        p.shortcode AS "purchaseShortcode",
        v.shortcode AS "vendorShortcode",
        v.name AS "vendorName",
        p."orderId",
        p."statedTotalMinor",
        ${evidenceKinds.observation}::text AS "evidenceKind",
        obs."emailId" AS "emailUuid",
        em.shortcode AS "emailShortcode",
        obs.id::text AS "observationId",
        obs."createdAt" AS "evidenceAt",
        obs.extraction AS "obsExtraction"
      FROM "SourceOrderObservation" obs
      JOIN "Purchase" p
        ON ${notDeleted("p")}
        AND p."lifecycleDisposition" <> ${cancelledDisposition}
        AND (
          obs."purchaseId" = p.id
          OR (
            obs."purchaseId" IS NULL
            AND obs."vendorId" = p."vendorId"
            AND p."orderId" IS NOT NULL
            AND ${normalizedOrderIdExpr(sql`obs.extraction->'candidate'->>'orderId'`)} <> ''
            AND ${normalizedOrderIdExpr(sql`p."orderId"`)} = ${normalizedOrderIdExpr(sql`obs.extraction->'candidate'->>'orderId'`)}
          )
        )
      LEFT JOIN "VendorAccount" va ON va.id = p."vendorAccountId" AND ${notDeleted("va")}
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      LEFT JOIN "Email" em ON em.id = obs."emailId" AND ${notDeleted("em")}
      WHERE obs.extraction->'candidate'->>'sourceEvent' = ${cancelledMailEvent}
        AND NOT (obs.extraction ? 'browserReviewHold')
        AND coalesce(obs.extraction->>'reason', '') <> ${browserHoldReason}
        AND (
          obs."purchaseId" IS NOT NULL
          OR obs."ledgerPartyId" IS NULL
          OR coalesce(
            p."purchaserOverrideId",
            va."ledgerPartyId",
            (
              SELECT o2."ledgerPartyId"
              FROM "SourceOrderObservation" o2
              WHERE o2."purchaseId" = p.id
                AND o2."ledgerPartyId" IS NOT NULL
              ORDER BY o2."createdAt" DESC, o2.id DESC
              LIMIT 1
            )
          ) IS NULL
          OR coalesce(
            p."purchaserOverrideId",
            va."ledgerPartyId",
            (
              SELECT o2."ledgerPartyId"
              FROM "SourceOrderObservation" o2
              WHERE o2."purchaseId" = p.id
                AND o2."ledgerPartyId" IS NOT NULL
              ORDER BY o2."createdAt" DESC, o2.id DESC
              LIMIT 1
            )
          ) = obs."ledgerPartyId"
        )
        AND NOT EXISTS (
          SELECT 1 FROM "SourceOrderObservation" newer
          WHERE newer."sourceKind" = obs."sourceKind"
            AND newer."sourceExternalKey" = obs."sourceExternalKey"
            AND obs."sourceExternalKey" <> ''
            AND coalesce(newer.extraction->'candidate'->>'sourceEvent', '') <> ${cancelledMailEvent}
            AND (newer."createdAt", newer.id) > (obs."createdAt", obs.id)
        )
        AND NOT EXISTS (
          SELECT 1 FROM "DecisionCurrentState" d
          WHERE (
            d.channel = ${decisionChannel.enum.assignment}
            AND d.field LIKE 'source-head:%'
            AND d.kind = ${decisionKind.enum.set}
            AND jsonb_exists(d.value->'supersedes', obs.id::text)
          ) OR (
            d.subject = 'sourceOrderObservation:' || obs.id::text
            AND d.channel = ${decisionChannel.enum.rejection}
            AND d.kind = ${decisionKind.enum.reject}
          )
        )
        AND (
          em."orderMailId" IS NULL
          OR NOT EXISTS (
            SELECT 1 FROM "OrderMailEvent" ome
            WHERE ome."orderMailId" = em."orderMailId"
              AND ome.event = ${cancelledMailEvent}
              AND (
                ome."supersededAt" IS NOT NULL
                OR coalesce(ome.payload->>'cancellationScope', '') = ${partialCancellationScope}
              )
          )
        )
    ),
    obs_email_purchase_ids AS MATERIALIZED (
      SELECT DISTINCT "purchaseUuid" AS id
      FROM raw_obs_candidates
      WHERE "emailUuid" IS NOT NULL
    ),
    obs_candidates AS (
      SELECT roc.*
      FROM raw_obs_candidates roc
      WHERE roc."emailUuid" IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT id FROM obs_email_purchase_ids`)} d
          WHERE d."purchaseId" = roc."purchaseUuid"
            AND d."emailId" = roc."emailUuid"
            AND (d.active = false OR d.decision <> ${emailPurchaseLinkState.enum.linked})
        )
    ),
    mail_purchase_ids AS MATERIALIZED (
      SELECT DISTINCT p.id
      FROM "OrderMailEvent" ome
      JOIN "DecisionCurrentState" d
        ON d.channel = ${decisionChannel.enum.assignment}
        AND d."subjectType" = ${emailSubjectType}
        AND d.field LIKE 'link:%'
        AND d.value->>'eventId' = ome.id::text
        AND d.kind = ${decisionKind.enum.set}
      LEFT JOIN "Entity" target ON target.id = split_part(d.field, ':', 2)::uuid
      JOIN "Purchase" p
        ON p.id = coalesce(target."mergedIntoId", target.id, split_part(d.field, ':', 2)::uuid)
        AND ${notDeleted("p")}
        AND p."lifecycleDisposition" <> ${cancelledDisposition}
      WHERE ome.event = ${cancelledMailEvent}
        AND ome."supersededAt" IS NULL
        AND coalesce(ome.payload->>'cancellationScope', '') <> ${partialCancellationScope}
    ),
    mail_candidates AS (
      SELECT
        p.id AS "purchaseUuid",
        p.shortcode AS "purchaseShortcode",
        v.shortcode AS "vendorShortcode",
        v.name AS "vendorName",
        p."orderId",
        p."statedTotalMinor",
        ${evidenceKinds.email_link}::text AS "evidenceKind",
        em.id AS "emailUuid",
        em.shortcode AS "emailShortcode",
        NULL::text AS "observationId",
        coalesce(d."updatedAt", ome."createdAt") AS "evidenceAt",
        NULL::jsonb AS "obsExtraction"
      FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT id FROM mail_purchase_ids`)} d
      JOIN "Purchase" p
        ON p.id = d."purchaseId"
        AND ${notDeleted("p")}
        AND p."lifecycleDisposition" <> ${cancelledDisposition}
      JOIN "Vendor" v ON v.id = p."vendorId" AND ${notDeleted("v")}
      JOIN "OrderMailEvent" ome ON ome.id = d."eventId"
      JOIN "Email" em ON em.id = d."emailId" AND ${notDeleted("em")}
      WHERE d.active = true
        AND d.decision = ${emailPurchaseLinkState.enum.linked}
        AND ome.event = ${cancelledMailEvent}
        AND ome."supersededAt" IS NULL
        AND coalesce(ome.payload->>'cancellationScope', '') <> ${partialCancellationScope}
        AND NOT EXISTS (
          SELECT 1
          FROM "SourceOrderObservation" obs
          WHERE obs."emailId" = em.id
            AND obs.extraction->'candidate'->>'sourceEvent' = ${cancelledMailEvent}
            AND (
              obs."purchaseId" = p.id
              OR (
                obs."purchaseId" IS NULL
                AND obs."vendorId" = p."vendorId"
                AND p."orderId" IS NOT NULL
                AND ${normalizedOrderIdExpr(sql`obs.extraction->'candidate'->>'orderId'`)} = ${normalizedOrderIdExpr(sql`p."orderId"`)}
              )
            )
            AND (
              EXISTS (
                SELECT 1 FROM "SourceOrderObservation" newer
                WHERE newer."sourceKind" = obs."sourceKind"
                  AND newer."sourceExternalKey" = obs."sourceExternalKey"
                  AND obs."sourceExternalKey" <> ''
                  AND coalesce(newer.extraction->'candidate'->>'sourceEvent', '') <> ${cancelledMailEvent}
                  AND (newer."createdAt", newer.id) > (obs."createdAt", obs.id)
              )
              OR EXISTS (
                SELECT 1 FROM "DecisionCurrentState" sd
                WHERE (
                  sd.channel = ${decisionChannel.enum.assignment}
                  AND sd.field LIKE 'source-head:%'
                  AND sd.kind = ${decisionKind.enum.set}
                  AND jsonb_exists(sd.value->'supersedes', obs.id::text)
                ) OR (
                  sd.subject = 'sourceOrderObservation:' || obs.id::text
                  AND sd.channel = ${decisionChannel.enum.rejection}
                  AND sd.kind = ${decisionKind.enum.reject}
                )
              )
            )
        )
    ),
    combined AS (
      SELECT * FROM obs_candidates
      UNION ALL
      SELECT * FROM mail_candidates
    ),
    with_spend AS (
      SELECT
        c.*,
        coalesce(sp."netVendorCents", 0)::bigint AS "netVendorCents",
        coalesce(sp."origVendorCents", 0)::bigint AS "origVendorCents"
      FROM combined c
      LEFT JOIN LATERAL (
        SELECT
          sum(e."costMinor") FILTER (WHERE e."economicRole" = ${vendorRole} AND NOT e.future) AS "netVendorCents",
          sum(e."costMinor") FILTER (WHERE e."economicRole" = ${vendorRole} AND NOT e.future AND e."offsetsExpenseId" IS NULL) AS "origVendorCents"
        FROM "Expense" e
        WHERE e."purchaseId" = c."purchaseUuid"
          AND ${notDeleted("e")}
      ) sp ON true
      WHERE c."evidenceKind" <> ${evidenceKinds.observation}
        OR NOT (
          jsonb_typeof(c."obsExtraction"->'candidate'->'lines') = 'array'
          AND jsonb_array_length(c."obsExtraction"->'candidate'->'lines') > 0
          AND c."obsExtraction"->'candidate'->>'printedGrandTotal' ~ '^-?[0-9]+(\.[0-9]+)?$'
          AND round((c."obsExtraction"->'candidate'->>'printedGrandTotal')::numeric * 100)::bigint <> coalesce(sp."origVendorCents", 0)::bigint
        )
    ),
    undismissed AS (
      SELECT ws.*
      FROM with_spend ws
      WHERE NOT EXISTS (
        SELECT 1 FROM "DecisionCurrentState" d
        WHERE d.subject = 'purchase:' || ws."purchaseUuid"::text
          AND (
            (
              d.channel = ${decisionChannel.enum.assignment}
              AND d.slot = 'lifecycleDisposition'
              AND d.kind = ${decisionKind.enum.set}
              AND d.value = '"active"'::jsonb
            )
            OR (
              d.channel = ${decisionChannel.enum.assignment}
              AND d.slot = 'unappliedOrderCancellation'
              AND d.kind IN (${decisionKind.enum.set}, ${decisionKind.enum.none})
              AND (
                coalesce(d.value->>'resolution', '') <> 'restored_by_posted_charge'
                OR (
                  ws."observationId" IS NOT NULL
                  AND jsonb_exists(
                    coalesce(d.value->'resolvedObservationIds', '[]'::jsonb),
                    ws."observationId"
                  )
                )
                OR (
                  ws."emailUuid" IS NOT NULL
                  AND jsonb_exists(
                    coalesce(d.value->'resolvedEmailIds', '[]'::jsonb),
                    ws."emailUuid"::text
                  )
                )
              )
            )
            OR (
              d.channel = ${decisionChannel.enum.veto}
              AND d.field = 'lifecycleDisposition'
              AND d.kind = ${decisionKind.enum.veto}
            )
            OR (
              d.channel = ${decisionChannel.enum.rejection}
              AND d.kind = ${decisionKind.enum.reject}
            )
          )
      )
    )
    SELECT DISTINCT ON ("purchaseUuid")
      "purchaseShortcode" AS "purchaseId",
      "vendorShortcode" AS "vendorId",
      "vendorName",
      "orderId",
      "statedTotalMinor",
      "netVendorCents",
      "evidenceKind",
      "emailShortcode" AS "emailId",
      "observationId"
    FROM undismissed
    ORDER BY
      "purchaseUuid",
      (CASE WHEN "evidenceKind" = ${evidenceKinds.observation} THEN 0 ELSE 1 END),
      "evidenceAt" DESC
    LIMIT ${ROW_CAP}
  `);

  return result.rows.map((row) => {
    const purchaseId = parseShortcodeFor("purchase", row.purchaseId);
    const vendorId = parseShortcodeFor("vendor", row.vendorId);
    const emailId = row.emailId
      ? parseShortcodeFor("email", row.emailId)
      : null;
    const statedTotalMinor =
      row.statedTotalMinor === null ? null : Number(row.statedTotalMinor);
    const netVendorCents = Number(row.netVendorCents);
    const orderLabel = row.orderId ? ` (order ${row.orderId})` : "";
    const sourceLabel = emailId
      ? `cancellation email ${emailId}`
      : "a whole-order cancellation observation";
    const description = `Active ${row.vendorName} Purchase ${purchaseId}${orderLabel} sits next to unapplied ${sourceLabel} (${netVendorCents}¢ net vendor spend).`;
    return problemDetectors.unappliedOrderCancellation.item.parse({
      purchaseId,
      vendorId,
      vendorName: row.vendorName,
      orderId: row.orderId,
      statedTotalMinor,
      netVendorCents,
      evidenceKind: row.evidenceKind,
      emailId,
      observationId: row.observationId,
      description,
    });
  });
}

export type CookbookSourceCoverageSummary = {
  totalSourceRecipes: number;
  missingSourceIdCount: number;
  duplicateSourceIds: string[];
  orphanedSourceIds: string[];
  uncoveredSourceCount: number;
};

/**
 * Pure cookbook source-recipe ID coverage evaluator shared by the integrity
 * detector and unit tests. Distinguishes persisted source IDs (rename-safe)
 * from legacy null-ID rows (matched by normalized title).
 */
export function evaluateCookbookSourceCoverage(
  sourceEntries: readonly { id: string; name: string }[],
  liveRecipes: readonly {
    name: string;
    cookbookSourceRecipeId: string | null;
  }[],
): CookbookSourceCoverageSummary {
  const sourceIds = new Set(sourceEntries.map((entry) => entry.id));
  const countsBySourceId = new Map<string, number>();
  const legacyTitles = new Set<string>();
  let missingSourceIdCount = 0;

  for (const row of liveRecipes) {
    if (row.cookbookSourceRecipeId === null) {
      missingSourceIdCount += 1;
      legacyTitles.add(normalizeTitle(row.name));
    } else {
      countsBySourceId.set(
        row.cookbookSourceRecipeId,
        (countsBySourceId.get(row.cookbookSourceRecipeId) ?? 0) + 1,
      );
    }
  }

  const duplicateSourceIds = [...countsBySourceId.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort();
  const orphanedSourceIds = [...countsBySourceId.keys()]
    .filter((id) => !sourceIds.has(id))
    .sort();
  const uncoveredSourceCount = sourceEntries.filter(
    (entry) =>
      !countsBySourceId.has(entry.id) &&
      !legacyTitles.has(normalizeTitle(entry.name)),
  ).length;

  return {
    totalSourceRecipes: sourceEntries.length,
    missingSourceIdCount,
    duplicateSourceIds,
    orphanedSourceIds,
    uncoveredSourceCount,
  };
}

/**
 * Bounded read-only detector for cookbook source-recipe ID coverage gaps
 * (missing persisted source IDs, duplicate source IDs, orphaned source IDs,
 * or uncovered extraction entries masked by duplicates).
 */
export async function findCookbookSourceCoverageGaps(
  db: Database,
): Promise<ProblemItem<"cookbookSourceCoverageGaps">[]> {
  const client = getDb(db);
  const cookbooks = await client
    .select({
      id: cookbook.id,
      shortcode: cookbook.shortcode,
      name: cookbook.name,
      rawJson: cookbook.rawJson,
    })
    .from(cookbook)
    .where(
      and(
        notDeleted(cookbook),
        sql`jsonb_typeof(${cookbook.rawJson}) = 'object'`,
      ),
    )
    .orderBy(cookbook.name)
    .limit(ROW_CAP);

  if (cookbooks.length === 0) return [];

  const liveRecipes = await client
    .select({
      cookbookId: recipe.cookbookId,
      name: recipe.name,
      cookbookSourceRecipeId: recipe.cookbookSourceRecipeId,
    })
    .from(recipe)
    .where(
      and(
        notDeleted(recipe),
        inArray(
          recipe.cookbookId,
          cookbooks.map((cb) => cb.id),
        ),
      ),
    );

  const recipesByCookbook = new Map<
    string,
    { name: string; cookbookSourceRecipeId: string | null }[]
  >();
  for (const row of liveRecipes) {
    if (!row.cookbookId) continue;
    const list = recipesByCookbook.get(row.cookbookId) ?? [];
    list.push({
      name: row.name,
      cookbookSourceRecipeId: row.cookbookSourceRecipeId,
    });
    recipesByCookbook.set(row.cookbookId, list);
  }

  const findings: ProblemItem<"cookbookSourceCoverageGaps">[] = [];
  for (const cb of cookbooks) {
    const parsed = cookbookExtractionSchema.safeParse(cb.rawJson);
    if (!parsed.success) continue;
    const sourceEntries = flattenCookbookRecipes(parsed.data).map((entry) => ({
      id: entry.recipe.id,
      name: entry.recipe.name,
    }));
    const summary = evaluateCookbookSourceCoverage(
      sourceEntries,
      recipesByCookbook.get(cb.id) ?? [],
    );
    if (
      summary.missingSourceIdCount === 0 &&
      summary.duplicateSourceIds.length === 0 &&
      summary.orphanedSourceIds.length === 0 &&
      summary.uncoveredSourceCount === 0
    )
      continue;

    const parts: string[] = [];
    if (summary.missingSourceIdCount > 0)
      parts.push(`${summary.missingSourceIdCount} without persisted source ID`);
    if (summary.duplicateSourceIds.length > 0)
      parts.push(`${summary.duplicateSourceIds.length} duplicate source ID(s)`);
    if (summary.orphanedSourceIds.length > 0)
      parts.push(`${summary.orphanedSourceIds.length} orphaned source ID(s)`);
    if (summary.uncoveredSourceCount > 0)
      parts.push(`${summary.uncoveredSourceCount} uncovered source recipe(s)`);

    const cookbookId = parseShortcodeFor("cookbook", cb.shortcode);
    findings.push(
      problemDetectors.cookbookSourceCoverageGaps.item.parse({
        cookbookId,
        cookbookName: cb.name,
        ...summary,
        description: `Cookbook ${cookbookId} (${cb.name}): ${parts.join(", ")}.`,
      }),
    );
  }
  return findings;
}

type DeliveredEmailOpenShipmentRow = {
  purchaseCode: string;
  emailCode: string;
  shipmentCodes: string[];
};

type PhantomUntrackedShipmentRow = {
  purchaseCode: string;
  untrackedCodes: string[];
  trackedCodes: string[];
};

type DuplicateTrackingRow = {
  trackingKey: string;
  trackingNumber: string;
  shipmentCodes: string[];
};

type UnlinkedShopOrderRow = {
  shopOrderCode: string;
  purchaseCode: string;
  shipmentCodes: string[];
};

/**
 * Cross-checks Shipments, ShopOrders, Purchases, and delivery Emails for:
 * 1. Open non-terminal Shipments on Purchases with a linked delivery Email.
 * 2. Phantom untracked Shipments on Purchases that already hold tracked Shipments.
 * 3. Duplicate normalized tracking numbers across live Shipments.
 * 4. Unlinked ShopOrders that share a Shipment with a linked live Purchase.
 */
export async function findShipmentFulfillmentAnomalies(
  db: Database,
  limit: number,
) {
  const { emailLinkDecisionsForPurchasesSql } =
    await loadIntegrityProblemHooks();
  const database = getDb(db);
  const event = shipmentEventKind.enum;
  const deliveredMailEvent = "delivered";
  // Count the full relation before limiting the page prefix. Counts
  // need neither the row payload nor an arbitrary diagnostic sample cap.
  const page = (query: SQL, order: SQL) =>
    limit === 0
      ? sql`SELECT count(*)::int AS total FROM (${query}) findings`
      : sql`SELECT findings.*, (count(*) OVER ())::int AS total
        FROM (${query}) findings ORDER BY ${order} LIMIT ${limit}`;
  const [deliveredOpen, phantomUntracked, duplicateTracking, unlinkedShop] =
    await Promise.all([
      database.execute<DeliveredEmailOpenShipmentRow & { total: number }>(
        page(
          sql`
        WITH open_shipments AS MATERIALIZED (
          SELECT s.id, s.shortcode, s."purchaseId"
          FROM "Shipment" s
          WHERE ${notDeleted("s")}
            AND s."purchaseId" IS NOT NULL
            AND s.purpose NOT IN (${shipmentPurpose.enum.outgoing}, ${shipmentPurpose.enum.return})
            AND NOT EXISTS (
              SELECT 1 FROM "ShipmentObservation" o
              WHERE o."shipmentId" = s.id
                AND o."supersededById" IS NULL
                AND coalesce(o.event->>'timeBasis', '') <> ${shipmentTimeBasis.enum.estimate}
                AND o.event->>'kind' IN (${event.delivered}, ${event.cancelled}, ${event.returned})
            )
        ),
        delivered_mail AS (
          SELECT DISTINCT ON (d."purchaseId")
            d."purchaseId",
            e.shortcode AS "emailCode"
          FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT DISTINCT "purchaseId" AS id FROM open_shipments`)} d
          JOIN "OrderMailEvent" ome ON ome.id = d."eventId"
          JOIN "Email" e ON e."orderMailId" = ome."orderMailId" AND ${notDeleted("e")}
          WHERE d.active = true
            AND d.decision = ${emailPurchaseLinkState.enum.linked}
            AND ome."supersededAt" IS NULL
            AND ome.event = ${deliveredMailEvent}
          ORDER BY d."purchaseId", e."receivedAt" DESC NULLS LAST, e.shortcode
        )
        SELECT
          p.shortcode AS "purchaseCode",
          dm."emailCode",
          array_agg(os.shortcode ORDER BY os.shortcode) AS "shipmentCodes"
        FROM open_shipments os
        JOIN "Purchase" p ON p.id = os."purchaseId" AND ${notDeleted("p")}
        JOIN delivered_mail dm ON dm."purchaseId" = p.id
        GROUP BY p.shortcode, dm."emailCode"
      `,
          sql`"purchaseCode"`,
        ),
      ),
      database.execute<PhantomUntrackedShipmentRow & { total: number }>(
        page(
          sql`
        SELECT
          p.shortcode AS "purchaseCode",
          array_agg(s.shortcode ORDER BY s.shortcode) FILTER (WHERE s."trackingNumber" IS NULL) AS "untrackedCodes",
          array_agg(s.shortcode ORDER BY s.shortcode) FILTER (WHERE s."trackingNumber" IS NOT NULL) AS "trackedCodes"
        FROM "Shipment" s
        JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
        WHERE ${notDeleted("s")}
        GROUP BY p.shortcode
        HAVING count(*) FILTER (WHERE s."trackingNumber" IS NULL) > 0
          AND count(*) FILTER (WHERE s."trackingNumber" IS NOT NULL) > 0
      `,
          sql`"purchaseCode"`,
        ),
      ),
      database.execute<DuplicateTrackingRow & { total: number }>(
        page(
          sql`
        SELECT
          shipment_tracking_key(s."trackingNumber") AS "trackingKey",
          min(s."trackingNumber") AS "trackingNumber",
          array_agg(s.shortcode ORDER BY s.shortcode) AS "shipmentCodes"
        FROM "Shipment" s
        WHERE ${notDeleted("s")}
          AND s."trackingNumber" IS NOT NULL
          AND btrim(s."trackingNumber") <> ''
        GROUP BY shipment_tracking_key(s."trackingNumber"), coalesce(s."carrierId"::text, '')
        HAVING count(*) > 1
      `,
          sql`"trackingKey", "shipmentCodes"`,
        ),
      ),
      database.execute<UnlinkedShopOrderRow & { total: number }>(
        page(
          sql`
        WITH capture_observations AS (
          SELECT ssc."shopOrderId", o."shipmentId"
          FROM "ShipmentSourceCapture" ssc
          JOIN "ShipmentObservationCapture" soc ON soc."captureId" = ssc.id
          JOIN "ShipmentObservation" o ON o.id = soc."observationId" AND o."supersededById" IS NULL
          WHERE ssc."shopOrderId" IS NOT NULL
          UNION
          SELECT ssc."shopOrderId", o."shipmentId"
          FROM "ShipmentSourceCapture" ssc
          JOIN "ShipmentObservation" o ON o."sourceCaptureId" = ssc.id AND o."supersededById" IS NULL
          WHERE ssc."shopOrderId" IS NOT NULL
        )
        SELECT
          so.shortcode AS "shopOrderCode",
          p.shortcode AS "purchaseCode",
          array_agg(DISTINCT s.shortcode ORDER BY s.shortcode) AS "shipmentCodes"
        FROM "ShopOrder" so
        JOIN capture_observations co ON co."shopOrderId" = so.id
        JOIN "Shipment" s ON s.id = co."shipmentId" AND ${notDeleted("s")}
        JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
        WHERE ${notDeleted("so")}
          AND so."linkedPurchaseId" IS NULL
          AND so.source <> ${shopOrderSource.enum.shipment}
        GROUP BY so.shortcode, p.shortcode
      `,
          sql`"shopOrderCode", "purchaseCode"`,
        ),
      ),
    ]);

  const count = [
    deliveredOpen,
    phantomUntracked,
    duplicateTracking,
    unlinkedShop,
  ].reduce((n, r) => n + (r.rows[0]?.total ?? 0), 0);
  if (limit === 0) return { items: [], count };
  const findings: ProblemItem<"shipmentFulfillmentAnomalies">[] = [];
  for (const row of deliveredOpen.rows) {
    const purchaseId = parseShortcodeFor("purchase", row.purchaseCode);
    const emailId = parseShortcodeFor("email", row.emailCode);
    const shipmentIds = row.shipmentCodes.map((code) =>
      parseShortcodeFor("shipment", code),
    );
    findings.push(
      problemDetectors.shipmentFulfillmentAnomalies.item.parse({
        kind: "delivered_email_open_shipment",
        shipmentIds,
        purchaseId,
        shopOrderId: null,
        emailId,
        trackingNumber: null,
        description: `${purchaseId} has delivery email ${emailId}, but ${shipmentIds.join(", ")} is still open.`,
      }),
    );
  }
  for (const row of phantomUntracked.rows) {
    const purchaseId = parseShortcodeFor("purchase", row.purchaseCode);
    const shipmentIds = row.untrackedCodes.map((code) =>
      parseShortcodeFor("shipment", code),
    );
    findings.push(
      problemDetectors.shipmentFulfillmentAnomalies.item.parse({
        kind: "phantom_untracked_shipment",
        shipmentIds,
        purchaseId,
        shopOrderId: null,
        emailId: null,
        trackingNumber: null,
        description: `${purchaseId} has untracked shipment ${shipmentIds.join(", ")} beside tracked ${row.trackedCodes.join(", ")}.`,
      }),
    );
  }
  for (const row of duplicateTracking.rows) {
    const shipmentIds = row.shipmentCodes.map((code) =>
      parseShortcodeFor("shipment", code),
    );
    findings.push(
      problemDetectors.shipmentFulfillmentAnomalies.item.parse({
        kind: "duplicate_tracking_number",
        shipmentIds,
        purchaseId: null,
        shopOrderId: null,
        emailId: null,
        trackingNumber: row.trackingNumber,
        description: `Tracking number ${row.trackingNumber} appears on ${shipmentIds.length} live Shipments: ${shipmentIds.join(", ")}.`,
      }),
    );
  }
  for (const row of unlinkedShop.rows) {
    const shopOrderId = parseShortcodeFor("shopOrder", row.shopOrderCode);
    const purchaseId = parseShortcodeFor("purchase", row.purchaseCode);
    const shipmentIds = row.shipmentCodes.map((code) =>
      parseShortcodeFor("shipment", code),
    );
    findings.push(
      problemDetectors.shipmentFulfillmentAnomalies.item.parse({
        kind: "unlinked_shop_order_match",
        shipmentIds,
        purchaseId,
        shopOrderId,
        emailId: null,
        trackingNumber: null,
        description: `Unlinked Shop order ${shopOrderId} shares shipment ${shipmentIds.join(", ")} with ${purchaseId}.`,
      }),
    );
  }
  return {
    items: findings.slice(0, limit),
    count,
  };
}
