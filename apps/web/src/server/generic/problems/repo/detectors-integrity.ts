import {
  cookbookExtractionSchema,
  flattenCookbookRecipes,
} from "@cubby/schemas/cookbook";
import { emailPurchaseLinkState } from "@cubby/schemas/email-fields";
import { entitySchema, entityRefKey, type Entity } from "@cubby/schemas/entity";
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
 * soft-deleted targets anywhere in the schema are `Ingredient.recipeId`
 * tombstones — see below — and every one of those is on the sole edge that is
 * deliberately exempt. A non-empty result from this detector is a real bug,
 * not noise to tune away.
 *
 * **Why `Ingredient.recipeId` is exempt.** It is the one edge marked
 * `allow-target-deleted` in `ENTITY_EDGE_SEMANTICS`: deleting a recipe
 * deliberately preserves the recipe-as-ingredient pointer
 * (`preserve-sub-recipe-pointer` in `DECLARED_EDGE_DELETE_POLICIES.recipe`,
 * `apps/web/src/server/domains/recipe/repo/crud.ts`) so parent recipes that used the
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
import type {
  EdgeRole,
  EdgeSemantics,
  ReferentialLivenessViolation,
} from "@cubby/schemas/entity-integrity";
import {
  ENTITY_LINK_KINDS,
  entityLinkKinds,
  type EntityLinkKind,
} from "@cubby/schemas/entity-link-catalog";
import { allEntities, entityManifest } from "@cubby/schemas/entity-manifest";
import { expenseEconomicRoleSchema } from "@cubby/schemas/expense-fields";
import { expenseLineKindSchema } from "@cubby/schemas/expense-line-kind";
import {
  financialTransactionKind,
  financialTransactionStatus,
} from "@cubby/schemas/financial-transaction";
import type { EntityRef } from "@cubby/schemas/identifiers";
import {
  ENTITY_LABEL,
  parseEntityRef,
  parseShortcodeFor,
} from "@cubby/schemas/identifiers";
import { decisionChannel, decisionKind } from "@cubby/schemas/kernel/stage";
import {
  problemDetectors,
  type ProblemItem,
} from "@cubby/schemas/problems-raw-read";
import { purchaseLifecycleDisposition } from "@cubby/schemas/purchase-fields";
import {
  shipmentEventKind,
  shipmentTimeBasis,
} from "@cubby/schemas/shipment-evidence";
import { shipmentPurpose } from "@cubby/schemas/shipment-fields";
import { shopOrderSource } from "@cubby/schemas/shop-fields";
import { sourceOccurrenceIdentityKind } from "@cubby/schemas/source-occurrence-fields";
import { sourceTransactionRecordDisposition } from "@cubby/schemas/source-transaction-record-fields";
import { getColumnTable } from "drizzle-orm";
import { and, inArray, is, type SQL, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";

import type { Database } from "~/server/db";
import { ENTITY_EDGE_SEMANTICS } from "~/server/db/entity-edge-semantics";
import { INCOMING_EDGES } from "~/server/db/entity-incoming-edges";
import { textArrayParam } from "~/server/db/helpers/array-param";
import { getDb } from "~/server/db/helpers/core";
import { findDirectedDependencyCycles } from "~/server/db/helpers/dependency-graph";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import {
  activeRecordKeySql,
  mergedRecordKeySql,
} from "~/server/db/helpers/record-key";
import { cookbook, entityLink, expense, recipe } from "~/server/db/schema";
import { emailLinkDecisionsForPurchasesSql } from "~/server/domains/email/repo/email-decision-sql";
import { expenseDerivedReadSql } from "~/server/domains/expense/repo/expense-derived-read";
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
        scope: edge.scope
          ? { column: edge.scope.column.name, value: edge.scope.value }
          : null,
      });
    }
  }

  return specs;
}

/**
 * One `SELECT edgeKey, sourceId, targetId ... LIMIT` branch for a
 * violation-detail row.
 *
 * The surrounding parentheses are load-bearing: Postgres parses a bare `LIMIT`
 * on a `UNION ALL` arm as the limit of the whole union, and rejects it outright
 * when more arms follow (`syntax error at or near "UNION"`). Without them this
 * query throws on every call in every environment, regardless of data — which
 * is exactly what it did until the integration test ran it for real.
 */
function detailBranch(spec: EdgeAuditSpec): SQL {
  return sql`(
    SELECT ${spec.edgeKey}::text AS "edgeKey",
           ${spec.targetEntity}::text AS "targetEntity",
           s.${sql.identifier(spec.sourceIdColumnName)}::text AS "sourceId",
           t.id::text AS "targetId"
    FROM ${sql.identifier(spec.sourceTableName)} s
    JOIN ${sql.identifier(spec.targetTableName)} t
      ON t.id = s.${sql.identifier(spec.sourceColumnName)}
    WHERE t."deletedAt" IS NOT NULL
    ${spec.sourceSoftDeletable ? sql`AND ${notDeleted("s")}` : sql``}
    ${scopeFilter(spec)}
    LIMIT ${ROW_CAP}
  )`;
}

function countBranch(spec: EdgeAuditSpec): SQL {
  return sql`
    SELECT ${spec.edgeKey}::text AS "edgeKey",
           ${spec.targetEntity}::text AS "targetEntity",
           count(*)::int AS "count"
    FROM ${sql.identifier(spec.sourceTableName)} s
    JOIN ${sql.identifier(spec.targetTableName)} t
      ON t.id = s.${sql.identifier(spec.sourceColumnName)}
    WHERE t."deletedAt" IS NOT NULL
    ${spec.sourceSoftDeletable ? sql`AND ${notDeleted("s")}` : sql``}
    ${scopeFilter(spec)}
  `;
}

function scopeFilter(spec: EdgeAuditSpec): SQL {
  return spec.scope
    ? sql`AND s.${sql.identifier(spec.scope.column)} = ${spec.scope.value}`
    : sql``;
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

type DetailRow = Record<string, string> & {
  edgeKey: string;
  targetEntity: string;
  sourceId: string;
  targetId: string;
};

type CountRow = Record<string, string | number> & {
  edgeKey: string;
  targetEntity: string;
  count: number;
};

export const countReferentialLivenessViolations = async (
  db: Database,
): Promise<number> => {
  const countQuery = sql.join(
    buildEdgeAuditSpecs().map((spec) => countBranch(spec)),
    sql` UNION ALL `,
  );
  const result = await getDb(db).execute<CountRow>(countQuery);
  return result.rows.reduce((total, row) => total + Number(row.count), 0);
};

/**
 * Every live row whose FK points at a soft-deleted target, across all 57
 * `must-target-live` incoming edges. See the file-level doc comment for the
 * invariant, why it's a regression guard, and the two audit exemptions
 * (`Ingredient.recipeId` skipped entirely).
 *
 * Two round trips total, not one per edge: one `UNION ALL` for the (capped)
 * violation rows, one `UNION ALL` for the true per-edge count, run
 * concurrently. When an edge's true count exceeds what was returned, that
 * edge's violations say so in their `description`.
 */
export const findReferentialLivenessViolations = async (
  db: Database,
): Promise<ReferentialLivenessViolation[]> => {
  const specs = buildEdgeAuditSpecs();
  // `EntityAttachment.entityId` is one column audited against every
  // attachable entity, so an edge key alone does not name a spec.
  const specKey = (row: { edgeKey: string; targetEntity: string }) =>
    `${row.targetEntity}:${row.edgeKey}`;
  const specByKey = new Map(specs.map((s) => [specKey(s), s]));

  const dbClient = getDb(db);
  const detailQuery = sql.join(
    specs.map((s) => detailBranch(s)),
    sql` UNION ALL `,
  );
  const countQuery = sql.join(
    specs.map((s) => countBranch(s)),
    sql` UNION ALL `,
  );

  const [detailResult, countResult] = await Promise.all([
    dbClient.execute<DetailRow>(detailQuery, "objects"),
    dbClient.execute<CountRow>(countQuery, "objects"),
  ]);

  const countByKey = new Map(
    countResult.map((r) => [specKey(r), Number(r.count)]),
  );
  const shownByKey = new Map<string, number>();
  for (const row of detailResult) {
    shownByKey.set(specKey(row), (shownByKey.get(specKey(row)) ?? 0) + 1);
  }

  return detailResult.map((row): ReferentialLivenessViolation => {
    const spec = specByKey.get(specKey(row));
    if (!spec) {
      throw new Error(
        `Detail row references unknown edge "${row.edgeKey}" — the detail and spec queries have drifted.`,
      );
    }
    const shown = shownByKey.get(specKey(row)) ?? 0;
    const trueCount = countByKey.get(specKey(row)) ?? shown;

    return {
      edgeKey: spec.edgeKey,
      role: spec.role,
      targetEntity: spec.targetEntity,
      targetId: row.targetId,
      sourceTable: spec.sourceTableName,
      sourceId: row.sourceId,
      description: describeViolation(spec, shown, trueCount),
    };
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
        FROM "SourceOccurrence" o
        LEFT JOIN "RecordKey" rk
          ON rk."scopeKind" = 'bankEvent'
         AND rk."scopeKey" = o.id::text
         AND rk.entity = ${entitySchema.enum.financialTransaction}
         AND ${activeRecordKeySql("rk")}
        JOIN "FinancialTransaction" ft
          ON ft.id = coalesce(o."acceptedTransactionId", rk."entityId")
         AND ${notDeleted("ft")}
         AND ft.status <> ${financialTransactionStatus.enum.void}
        WHERE ${notDeleted("o")}
          AND o."identityKind" = ${sourceOccurrenceIdentityKind.enum.provider}
          AND o."providerIdentity" IS NOT NULL
          AND o."withdrawnAt" IS NULL
          AND o."supersededByOccurrenceId" IS NULL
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

type RecordKeyLivenessRow = {
  kind: "active_key_dead_target" | "retired_key_active_binding";
  scopeKind: string;
  scopeKey: string;
  entity: string;
  naturalKey: string;
  entityId: string;
};

const AUDITED_RECORD_KEY_TARGETS = [
  { entity: "purchase", table: "Purchase" },
  { entity: "expense", table: "Expense" },
  { entity: "financialTransaction", table: "FinancialTransaction" },
  { entity: "vendor", table: "Vendor" },
] as const;

/**
 * Bounded read-only detector for `RecordKey` liveness violations:
 * (1) active keys (`mergedAt IS NULL AND rejectedAt IS NULL`) pointing at a
 *     missing or soft-deleted entity row, and
 * (2) retired bankEvent keys (`mergedAt IS NOT NULL OR rejectedAt IS NOT NULL`)
 *     still left without an active survivor for a live open occurrence.
 */
export async function findRecordKeyLivenessViolations(
  db: Database,
): Promise<ProblemItem<"recordKeyLivenessViolations">[]> {
  const kinds =
    problemDetectors.recordKeyLivenessViolations.item.shape.kind.enum;
  const activeKeyBranches = AUDITED_RECORD_KEY_TARGETS.map(
    ({ entity, table }) => sql`(
      -- includes-deleted: auditing active RecordKeys against soft-deleted or missing targets.
      SELECT
        ${kinds.active_key_dead_target}::text AS kind,
        rk."scopeKind",
        rk."scopeKey",
        rk.entity,
        rk."naturalKey",
        rk."entityId"::text AS "entityId"
      FROM "RecordKey" rk
      LEFT JOIN ${sql.identifier(table)} t ON t.id = rk."entityId"
      WHERE rk.entity = ${entity}
        AND ${activeRecordKeySql("rk")}
        AND (t.id IS NULL OR t."deletedAt" IS NOT NULL)
      ORDER BY rk."createdAt" DESC, rk."scopeKey"
      LIMIT ${ROW_CAP}
    )`,
  );
  const retiredBankBranch = sql`(
    -- includes-deleted: auditing merged bank RecordKeys whose survivor target is missing or deleted.
    SELECT
      ${kinds.retired_key_active_binding}::text AS kind,
      rk."scopeKind",
      rk."scopeKey",
      rk.entity,
      rk."naturalKey",
      rk."entityId"::text AS "entityId"
    FROM "RecordKey" rk
    JOIN "SourceOccurrence" o
      ON o.id::text = rk."scopeKey"
     AND ${notDeleted("o")}
     AND o."withdrawnAt" IS NULL
     AND o."supersededByOccurrenceId" IS NULL
     AND o.disposition <> ${sourceTransactionRecordDisposition.enum.ignored}
     AND o."acceptedTransactionId" IS NULL
    LEFT JOIN "FinancialTransaction" ft ON ft.id = rk."entityId"
    WHERE rk."scopeKind" = 'bankEvent'
      AND rk.entity = ${entitySchema.enum.financialTransaction}
      AND ${mergedRecordKeySql("rk")}
      AND (ft.id IS NULL OR ft."deletedAt" IS NOT NULL)
      AND NOT EXISTS (
        SELECT 1 FROM "RecordKey" active_rk
        WHERE active_rk."scopeKind" = rk."scopeKind"
          AND active_rk."scopeKey" = rk."scopeKey"
          AND active_rk.entity = rk.entity
          AND ${activeRecordKeySql("active_rk")}
      )
    ORDER BY rk."createdAt" DESC, rk."scopeKey"
    LIMIT ${ROW_CAP}
  )`;

  const result = await getDb(db).execute<RecordKeyLivenessRow>(
    sql.join([...activeKeyBranches, retiredBankBranch], sql` UNION ALL `),
  );

  return result.rows.slice(0, ROW_CAP).map((row) =>
    problemDetectors.recordKeyLivenessViolations.item.parse({
      ...row,
      description:
        row.kind === "active_key_dead_target"
          ? `Active ${row.scopeKind} RecordKey (${row.naturalKey}) targets missing or deleted ${row.entity} ${row.entityId}.`
          : `Retired bankEvent RecordKey for live open occurrence ${row.scopeKey} has no active survivor.`,
    }),
  );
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

type BlankLabelExpenseRow = {
  shortcode: string;
  name: string;
  costMinor: string | number | null;
};

type UncategorizedExpenseRow = {
  shortcode: string;
  name: string;
  unknownCategoryCents: string | number;
};

/**
 * Bounded read-only detector for whitespace-only Expense labels and
 * uncategorized actual Expense cents (using canonical category inheritance on
 * a bounded high-value candidate slice).
 */
export async function findExpenseLabelAndCategoryAnomalies(
  db: Database,
): Promise<ProblemItem<"expenseLabelAndCategoryAnomalies">[]> {
  const client = getDb(db);
  const [blankRows, uncategorizedCandidates] = await Promise.all([
    client.execute<BlankLabelExpenseRow>(sql`
      SELECT e.shortcode, e.name, e."costMinor"
      FROM "Expense" e
      WHERE ${notDeleted("e")}
        AND btrim(e.name) = ''
      ORDER BY e."createdAt" DESC, e.shortcode
      LIMIT ${ROW_CAP}
    `),
    client
      .select({ id: expense.id })
      .from(expense)
      .where(
        and(
          notDeleted(expense),
          sql`${expense.future} = false`,
          sql`${expense.cost} IS NOT NULL AND ${expense.cost} <> 0`,
          sql`${expense.lineKind} <> ${expenseLineKindSchema.enum.unclassified}`,
          sql`${expense.spendingCategoryId} IS NULL`,
          sql`NOT EXISTS (
            SELECT 1 FROM "Purchase" p
            WHERE p.id = ${expense.purchaseId}
              AND ${notDeleted("p")}
              AND p."lifecycleDisposition" = ${purchaseLifecycleDisposition.enum.cancelled}
          )`,
        ),
      )
      .orderBy(sql`abs(${expense.cost}) DESC, ${expense.shortcode}`)
      .limit(ROW_CAP * 4),
  ]);

  const items: ProblemItem<"expenseLabelAndCategoryAnomalies">[] =
    blankRows.rows.map((row) => {
      const expenseId = parseShortcodeFor("expense", row.shortcode);
      return problemDetectors.expenseLabelAndCategoryAnomalies.item.parse({
        kind: "blank_label",
        expenseId,
        name: row.name,
        unknownCategoryCents: 0,
        description: `Expense ${expenseId} has a blank or whitespace-only label.`,
      });
    });

  const remaining = ROW_CAP - items.length;
  if (remaining > 0 && uncategorizedCandidates.length > 0) {
    const candidateIds = uncategorizedCandidates.map((row) => row.id);
    const missingCategoryRows = await client.execute<UncategorizedExpenseRow>(
      sql`
        SELECT
          e.shortcode,
          e.name,
          coalesce(sum(c."attributedCents"::bigint) FILTER (WHERE c."spendingCategoryId" IS NULL OR c."categoryIncomplete"), 0)::bigint AS "unknownCategoryCents"
        FROM "Expense" e
        JOIN (${expenseDerivedReadSql("shares", {
          expenseIds: uuidArrayParam(candidateIds),
        })}) c ON c."expenseId" = e.id
        WHERE ${notDeleted("e")}
          AND e.id = ANY(${uuidArrayParam(candidateIds)})
        GROUP BY e.id, e.shortcode, e.name
        HAVING bool_or(c."spendingCategoryId" IS NULL OR c."categoryIncomplete")
          AND coalesce(sum(c."attributedCents"::bigint) FILTER (WHERE c."spendingCategoryId" IS NULL OR c."categoryIncomplete"), 0) <> 0
        ORDER BY abs(coalesce(sum(c."attributedCents"::bigint) FILTER (WHERE c."spendingCategoryId" IS NULL OR c."categoryIncomplete"), 0)) DESC, e.shortcode
        LIMIT ${remaining}
      `,
    );
    for (const row of missingCategoryRows.rows) {
      const expenseId = parseShortcodeFor("expense", row.shortcode);
      const unknownCategoryCents = Number(row.unknownCategoryCents);
      items.push(
        problemDetectors.expenseLabelAndCategoryAnomalies.item.parse({
          kind: "unknown_category_cents",
          expenseId,
          name: row.name,
          unknownCategoryCents,
          description: `Expense ${expenseId} (${row.name}) has ${unknownCategoryCents}¢ without an effective spending category.`,
        }),
      );
    }
  }

  return items;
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
      legacyTitles.add(row.name.trim().toLowerCase());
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
      !legacyTitles.has(entry.name.trim().toLowerCase()),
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
  shipmentCode: string | null;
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
): Promise<ProblemItem<"shipmentFulfillmentAnomalies">[]> {
  const database = getDb(db);
  const event = shipmentEventKind.enum;
  const deliveredMailEvent = "delivered";
  const [deliveredOpen, phantomUntracked, duplicateTracking, unlinkedShop] =
    await Promise.all([
      database.execute<DeliveredEmailOpenShipmentRow>(sql`
        WITH open_shipments AS MATERIALIZED (
          SELECT s.id, s.shortcode, s."purchaseId"
          FROM "Shipment" s
          WHERE ${notDeleted("s")}
            AND s."purchaseId" IS NOT NULL
            AND s.purpose <> ${shipmentPurpose.enum.outgoing}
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
          FROM ${emailLinkDecisionsForPurchasesSql(sql`SELECT DISTINCT "purchaseId" FROM open_shipments`)} d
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
        ORDER BY p.shortcode
        LIMIT ${ROW_CAP}
      `),
      database.execute<PhantomUntrackedShipmentRow>(sql`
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
        ORDER BY p.shortcode
        LIMIT ${ROW_CAP}
      `),
      database.execute<DuplicateTrackingRow>(sql`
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
        ORDER BY "trackingKey"
        LIMIT ${ROW_CAP}
      `),
      database.execute<UnlinkedShopOrderRow>(sql`
        SELECT DISTINCT ON (so.shortcode)
          so.shortcode AS "shopOrderCode",
          p.shortcode AS "purchaseCode",
          s.shortcode AS "shipmentCode"
        FROM "ShopOrder" so
        JOIN "ShipmentSourceCapture" ssc ON ssc."shopOrderId" = so.id
        JOIN "ShipmentObservation" o ON o."sourceCaptureId" = ssc.id AND o."supersededById" IS NULL
        JOIN "Shipment" s ON s.id = o."shipmentId" AND ${notDeleted("s")}
        JOIN "Purchase" p ON p.id = s."purchaseId" AND ${notDeleted("p")}
        WHERE ${notDeleted("so")}
          AND so."linkedPurchaseId" IS NULL
          AND so.source <> ${shopOrderSource.enum.shipment}
        ORDER BY so.shortcode, p.shortcode
        LIMIT ${ROW_CAP}
      `),
    ]);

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
    const shipmentIds = row.shipmentCode
      ? [parseShortcodeFor("shipment", row.shipmentCode)]
      : [];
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
  return findings;
}
