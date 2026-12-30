import type { OperationDisposition } from "@cubby/schemas/entity-integrity";
import {
  ENTITY_LINK_KINDS,
  entityLinkKinds,
} from "@cubby/schemas/entity-link-catalog";
/**
 * Every declared delete disposition, checked at the database boundary.
 *
 * Each kernel entity's `lifecycle.delete` policy names what a delete does to
 * every incoming edge (`INCOMING_EDGES`). This matrix seeds a reference
 * universe, then for every (entity, edge) pair that has a live referencing
 * row, deletes one referenced target through the real kernel inside a
 * savepoint and asserts the edge's rows ended up exactly as the disposition
 * says:
 *
 * - `block` — the delete is refused and the target stays live;
 * - `soft-delete` — each referencing row is tombstoned (or gone, on a table
 *   with no `deletedAt`);
 * - `hard-delete` — each referencing row is gone;
 * - `detach` — each referencing row survives, live, with the FK cleared;
 * - `preserve` — each referencing row is untouched.
 *
 * Inside the savepoint, the target's rows on every other block edge are
 * tombstoned first, so each case measures its own edge rather than an
 * unrelated guard.
 * An edge the universe does not populate is reported as uncovered, and the
 * uncovered set is pinned: coverage can only grow by a test change.
 */
import {
  entityManifest,
  type ShortcodeEntity,
  shortcodeEntities,
} from "@cubby/schemas/entity-manifest";
import {
  EXTERNAL_ID_KINDS,
  entityExternalIdKind,
} from "@cubby/schemas/external-id";
import { parseEntityId, parseShortcodeFor } from "@cubby/schemas/identifiers";
import type {
  DeviceId,
  DeviceInstallId,
  ExpenseId,
  FinancialAccountId,
  FinancialTransactionId,
  ImageId,
  IngredientId,
  LedgerPartyId,
  LedgerTransferId,
  LocationId,
  MealId,
  ProductCategoryId,
  ProductId,
  PurchaseId,
  RecipeId,
  RunId,
} from "@cubby/schemas/identifiers";
import { attachableImageEntityId } from "@cubby/schemas/image";
import { coordinatorModelFor } from "@cubby/schemas/import-run-agent";
import { recordSourceTransactionRecordsInput } from "@cubby/schemas/source-transaction-record";
import { getColumnTable } from "drizzle-orm";
import { eq, getTableColumns, inArray, type SQL, sql } from "drizzle-orm";
import {
  getTableConfig,
  type PgColumn,
  type PgTable,
} from "drizzle-orm/pg-core";
import { withTestDb } from "tooling/test/test-setup";
import {
  seedEntity,
  TEST_HOME_SHORTCODE,
  TEST_ACTOR,
} from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { publishEmailLinkDecision } from "~/domains/email/server/repo/email-link-write";
import { createPurchaseEventRecord } from "~/domains/financial-transaction/server/repo/purchase-event-mutations";
import { attachExistingImageToEntity } from "~/domains/image/server/repo/image";
import {
  retainedMailFixture,
  sourceOrderObservationFixture,
} from "~/domains/purchase-import/server/operations/order-import.fixtures";
import { writeOutcomeReceipts } from "~/domains/purchase-import/server/service/run-outcome.fixtures";
import { recordShipmentEvidence } from "~/domains/shipment/server/repo/evidence";
import { recordSourceTransactionRecords } from "~/domains/transaction-import/server/repo/source-transaction-record";
import {
  buildCheckInProposal,
  DEFAULT_SOURCE_PRECEDENCE,
  type CoachingProgramConfig,
} from "~/lib/coaching-algorithm";
import { mock } from "~/lib/test/mock-schema";
import { setFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { insertFieldsFixture as insertWithShortcode } from "~/server/ai/fields/fields.fixtures";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
  browserMediaReservation,
  browserOrderLocator,
  browserProductEvidence,
  browserRepairProposal,
} from "~/server/db/browser-companion-schema";
import {
  INCOMING_EDGES,
  type IncomingEdge,
} from "~/server/db/entity-incoming-edges";
import {
  databaseForTransaction,
  getDb,
  withTransaction,
} from "~/server/db/helpers/core";
import { insertAndReturn } from "~/server/db/helpers/crud";
import { acquireMoneyLock } from "~/server/db/money-lock";
import {
  catalogTable,
  deliveryLiveActivityRegistration,
  financialTransaction,
  purchase,
  ledgerTransfer,
  entityExternalId,
  entityHiddenImage,
  entityImagePreference,
  entityLink,
  imageSubject,
  run as runTable,
  importPreparedOrder,
  importSourceClaim,
  importSourceOrder,
  importSourceProduct,
  imageDerivative,
  runPushRegistration,
  deviceAlertDelivery,
  deviceMachineKey,
  ledgerSourceClaim,
  mealFoodEntry,
  mealRecipe,
  mealRecipePortion,
  orderMailAttachment,
  orderMailEvent,
  photoGroupProposal,
  photoRunImage,
  projectReportDraft,
  recipeSection,
  recipeSectionIngredient,
  recipeSectionIngredientOption,
  utilityBill,
  sourceTransactionRecord,
  healthConnection,
  coachingProgram,
  coachingCheckIn,
  coachingDayReview,
  coachingDailyState,
  coachingHistoryRecord,
  outingSet,
  outingSetArtist,
  outingSetAttendance,
  productCategory,
  productExperience,
  productExperienceParticipant,
  productFit,
  productUse,
  rankingComparison,
} from "~/server/db/schema";
import { color } from "~/server/db/tables/color";
import {
  ENTITY_KERNEL_ENTITIES,
  type EntityKernelEntity,
} from "~/server/entity-kernel/contracts";
import { executeEntity } from "~/server/entity-kernel/execute";
import { loadEntityBinding } from "~/server/entity-kernel/plugins";
import {
  buildKernelContext,
  collectShortcodePaths,
  describeError,
  type JsonPath,
  prefixOf,
  seedReferenceUniverse,
  setAtPath,
} from "~/server/entity-kernel/reference-universe.fixtures";
import { AppError } from "~/server/errors/app-error";
import { ENTITY_SCHEMA_BINDINGS } from "~/server/generated/entity-bindings.gen";
import { generatedEntityKernelContractCases } from "~/server/generated/entity-kernel-entities.gen";
import { vendorAccount } from "~/server/generated/entity-table-definitions.gen";
import { ensureExternalSources } from "~/server/generic/entity-links/repo/entity-external-ids";
import { linkValues } from "~/server/generic/entity-links/repo/entity-links";
import { resolveOrThrow } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { SHORTCODE_TABLE } from "~/server/generic/shortcode/repo/shortcode-utils";
import { createImageFixture } from "~/server/testing/repo.fixtures";

/**
 * Edges the seeded universe leaves without a live referencing row. Each is a
 * disposition this matrix cannot see; shrinking the list is the goal.
 *
 * Empty: every declared incoming edge now has a live source row somewhere in
 * the universe (the base reference universe, `enrichUniverse`'s second pass,
 * or this file's direct staging-table seeds for the tables no kernel create
 * reaches), so this matrix currently sees every edge's real disposition.
 */
const UNCOVERED_EDGES: readonly string[] = [];

const rowSchema = z.record(z.string(), z.unknown());
type DbRow = z.infer<typeof rowSchema>;
const rowsSchema = z.array(z.object({ row: rowSchema }));
const idRowsSchema = z.array(
  z.object({ id: z.string(), shortcode: z.string() }),
);

class Rollback extends Error {}

type EdgeCase = {
  entity: EntityKernelEntity;
  edge: string;
  disposition: OperationDisposition;
};

// A read-only kernel entity (cookbook) deletes through its own workflow, not
// the kernel, so it is outside this kernel-delete sweep.
const deletableEntities = ENTITY_KERNEL_ENTITIES.filter(
  (entity) =>
    entityManifest[entity].lifecycle.delete !== null &&
    generatedEntityKernelContractCases[entity].actions.some(
      (action) => action === "delete",
    ),
);

const edgeOf = (entity: EntityKernelEntity, edge: string): IncomingEdge =>
  (INCOMING_EDGES[entity] as Record<string, IncomingEdge>)[edge]!;

const physical = (edge: IncomingEdge) => {
  const column = edge.column as PgColumn;
  const table = getColumnTable<PgTable>(column);
  const config = getTableConfig(table);
  const primary =
    config.primaryKeys[0]?.columns.map((c) => c.name) ??
    config.columns.filter((c) => c.primary).map((c) => c.name);
  // Retained membership tables use a unique pair instead of a primary key.
  const unique = config.indexes.find(
    (index) => index.config.unique && !index.config.where,
  );
  const identity = primary.length
    ? primary
    : (unique?.config.columns.flatMap((column) =>
        "name" in column && typeof column.name === "string"
          ? [column.name]
          : [],
      ) ?? []);
  if (!identity.length)
    throw new Error(`No stable row identity for ${config.name}`);
  return {
    tableName: config.name,
    columnName: column.name,
    primary: identity,
    softDeletable: "deletedAt" in getTableColumns(table),
    // An `EntityLink` edge is one link kind's rows of a shared column.
    scopeSql: edge.scope
      ? sql`AND s.${sql.identifier(edge.scope.column.name)} = ${edge.scope.value}`
      : sql``,
    scopeBare: edge.scope
      ? sql`AND ${sql.identifier(edge.scope.column.name)} = ${edge.scope.value}`
      : sql``,
  };
};

const liveRow = (softDeletable: boolean) =>
  softDeletable ? sql`AND s."deletedAt" IS NULL` : sql``;

/**
 * Insert one live identifier on `targetId` of a kind its entity kind accepts
 * (`EXTERNAL_ID_KINDS`): the generic filler cannot satisfy the pair CHECK or
 * the registered-source FK.
 */
const insertExternalIdAt = async (
  db: Database,
  targetId: string,
): Promise<boolean> => {
  const [identity] = z
    .array(z.object({ kind: z.string() }))
    .parse(
      await getDb(db).execute(
        sql`SELECT "kind" FROM "Entity" WHERE "id"::text = ${targetId}`,
        "objects",
      ),
    );
  const kind = Object.entries(EXTERNAL_ID_KINDS).find(([, declaration]) =>
    declaration.entities.some((entity: string) => entity === identity?.kind),
  )?.[0];
  const parsedKind = entityExternalIdKind.safeParse(kind);
  if (!identity || !parsedKind.success) return false;
  const entityKind = z.enum(shortcodeEntities).safeParse(identity.kind);
  if (!entityKind.success) return false;
  return getDb(db)
    .transaction(async (tx) => {
      await ensureExternalSources(tx, ["delete-policy"]);
      await tx.insert(entityExternalId).values({
        entityId: targetId,
        entityKind: entityKind.data,
        source: "delete-policy",
        kind: parsedKind.data,
        externalId: crypto.randomUUID(),
        isPrimary: EXTERNAL_ID_KINDS[parsedKind.data].primarySlot ? true : null,
      });
      return true;
    })
    .catch(() => false);
};

/**
 * Insert one live link of the edge's kind naming `targetId` at the edge's end
 * and some other live entity of the declared kind at the other end.
 */
const insertLinkAt = async (
  db: Database,
  edge: IncomingEdge,
  targetId: string,
): Promise<boolean> => {
  const kind = entityLinkKinds.find((value) => value === edge.scope?.value);
  if (!kind) return false;
  const declaration = ENTITY_LINK_KINDS[kind];
  const atFrom = edge.column.name === "fromEntityId";
  const otherTable =
    entityManifest[atFrom ? declaration.to : declaration.from].dbTable;
  if (!otherTable) return false;
  const [other] = z.array(z.object({ id: z.string() })).parse(
    await getDb(db).execute(
      sql`
        SELECT o."id"::text AS id FROM ${sql.identifier(otherTable)} o
        WHERE o."deletedAt" IS NULL AND o."id"::text <> ${targetId}
        LIMIT 1
      `,
      "objects",
    ),
  );
  if (!other) return false;
  return getDb(db)
    .transaction(async (tx) => {
      await tx
        .insert(entityLink)
        .values(
          atFrom
            ? linkValues(kind, targetId, other.id, 1)
            : linkValues(kind, other.id, targetId, 1),
        );
      return true;
    })
    .catch(() => false);
};

/** Live targets of `entity` that `edge` references, excluding `avoid`. */
const referencedTargets = async (
  db: Database,
  entity: EntityKernelEntity,
  edge: IncomingEdge,
): Promise<{ id: string; shortcode: string }[]> => {
  const { tableName, columnName, softDeletable, scopeSql } = physical(edge);
  const target = getTableConfig(SHORTCODE_TABLE[entity]).name;
  return idRowsSchema.parse(
    await getDb(db).execute(
      sql`
        SELECT DISTINCT t."id"::text AS id, t."shortcode" AS shortcode
        FROM ${sql.identifier(tableName)} s
        JOIN ${sql.identifier(target)} t ON t."id"::text = s.${sql.identifier(columnName)}::text
        WHERE t."deletedAt" IS NULL ${entity === "vendor" ? sql`AND t."systemKey" IS NULL` : sql``} ${liveRow(softDeletable)} ${scopeSql}
        ORDER BY 2
      `,
      "objects",
    ),
  );
};

const referencingRows = async (
  db: Database,
  edge: IncomingEdge,
  targetId: string,
) => {
  const { tableName, columnName, scopeSql } = physical(edge);
  return rowsSchema
    .parse(
      await getDb(db).execute(
        sql`
          SELECT to_jsonb(s.*) AS row FROM ${sql.identifier(tableName)} s
          WHERE s.${sql.identifier(columnName)}::text = ${targetId} ${scopeSql}
        `,
        "objects",
      ),
    )
    .map(({ row }) => row);
};

const rowsByKey = async (
  db: Database,
  edge: IncomingEdge,
  rows: readonly DbRow[],
) => {
  const { tableName, primary } = physical(edge);
  const keyOf = (row: DbRow) =>
    JSON.stringify(primary.map((name) => row[name]));
  const all = rowsSchema
    .parse(
      await getDb(db).execute(
        sql`SELECT to_jsonb(s.*) AS row FROM ${sql.identifier(tableName)} s`,
        "objects",
      ),
    )
    .map(({ row }) => row);
  const byKey = new Map(all.map((row) => [keyOf(row), row]));
  return rows.map((row) => byKey.get(keyOf(row)) ?? null);
};

const checkDisposition = async (
  db: Database,
  item: EdgeCase,
  target: { id: string; shortcode: string },
): Promise<string | null> => {
  const edge = edgeOf(item.entity, item.edge);
  const { columnName, softDeletable } = physical(edge);
  const before = (await referencingRows(db, edge, target.id)).filter(
    (row) => !softDeletable || row.deletedAt === null,
  );
  let error: string | null = null;
  let caught: unknown;
  try {
    await executeEntity(buildKernelContext(db), {
      action: "delete",
      entity: item.entity,
      ids: [target.shortcode],
    });
  } catch (err) {
    caught = err;
    error = describeError(err);
  }
  const { effect } = item.disposition;
  if (effect === "block") {
    if (error === null) return "delete was not refused";
    const isExpectedRefusal =
      (caught instanceof AppError &&
        (caught.code === "PRECONDITION_FAILED" ||
          caught.code === "CONFLICT" ||
          caught.code === "BAD_REQUEST")) ||
      (item.entity === "productCategory" &&
        caught instanceof Error &&
        caught.message ===
          "A category with a behavior binding cannot be deleted");
    if (!isExpectedRefusal)
      return `expected delete-block refusal, got: ${error}`;
    const targetTable = SHORTCODE_TABLE[item.entity];
    const targetColumns = getTableColumns(targetTable);
    const [targetRow] = await getDb(db)
      .select({
        id: targetTable.id,
        deletedAt:
          "deletedAt" in targetColumns
            ? (targetColumns.deletedAt as PgColumn)
            : sql<null>`NULL`,
      })
      .from(targetTable)
      .where(sql`${targetTable.id} = ${target.id}::uuid`)
      .limit(1);
    if (!targetRow || targetRow.deletedAt !== null)
      return "blocked delete did not leave target live";
    return null;
  }
  if (error !== null) return `delete failed: ${error}`;

  const after = await rowsByKey(db, edge, before);
  const wrong = after.flatMap((row, index) => {
    const was = before[index]!;
    switch (effect) {
      case "soft-delete":
        return (
          softDeletable ? row !== null && row.deletedAt !== null : row === null
        )
          ? []
          : ["a row was not removed"];
      case "hard-delete":
        return row === null ? [] : ["a row survived"];
      case "detach":
        // Cleared, or promoted to a surviving row (`Location.parentId`).
        return row !== null &&
          row[columnName] !== target.id &&
          (!softDeletable || row.deletedAt === null)
          ? []
          : ["a row was not detached"];
      case "preserve":
        return row !== null && row[columnName] === was[columnName]
          ? []
          : ["a row changed"];
      default:
        return [`${effect} is not a delete effect`];
    }
  });
  return wrong.length > 0 ? [...new Set(wrong)].join("; ") : null;
};

const liveTargets = async (db: Database, entity: EntityKernelEntity) =>
  idRowsSchema.parse(
    await getDb(db).execute(
      sql`
        SELECT t."id"::text AS id, t."shortcode" AS shortcode
        FROM ${sql.identifier(getTableConfig(SHORTCODE_TABLE[entity]).name)} t
        WHERE t."deletedAt" IS NULL ${entity === "vendor" ? sql`AND t."systemKey" IS NULL` : sql``} ORDER BY 2
      `,
      "objects",
    ),
  );

/** A literal for a required column no reference decides, by column type. */
const filler = (column: PgColumn): string | number | boolean | null => {
  const [first] = column.enumValues ?? [];
  if (first !== undefined) return first;
  switch (column.columnType) {
    case "PgUUID":
      return crypto.randomUUID();
    case "PgText":
    case "PgVarchar":
      return `delete-policy-${crypto.randomUUID()}`;
    case "PgInteger":
    case "PgSmallInt":
    case "PgBigInt53":
    case "PgBigInt64":
    case "PgNumeric":
    case "PgReal":
    case "PgDoublePrecision":
      return 1;
    case "PgBoolean":
      return false;
    case "PgTimestamp":
      return new Date().toISOString();
    case "PgDate":
      return "2024-01-15";
    case "PgJsonb":
    case "PgJson":
      return "{}";
    case "PgArray":
      return "{}";
    default:
      return null;
  }
};

/**
 * Make one live source row of `edge` name `targetId`, in its own savepoint:
 * re-point an existing row, or insert a minimal one (required columns only,
 * references onto live rows). `false` when a constraint refuses both.
 */
const pointEdgeAt = async (
  db: Database,
  edge: IncomingEdge,
  targetId: string,
): Promise<boolean> => {
  const { tableName, columnName, softDeletable, primary, scopeSql } =
    physical(edge);
  const table = sql.identifier(tableName);
  const column = sql.identifier(columnName);
  if (
    tableName === "FinancialTransaction" &&
    columnName === "ledgerTransferId"
  ) {
    const [transfer] = await getDb(db)
      .select()
      .from(ledgerTransfer)
      .where(eq(ledgerTransfer.id, parseEntityId("ledgerTransfer", targetId)));
    if (!transfer?.date) return false;
    const account = await insertWithShortcode(db, "financialAccount", {
      name: "Synthetic transfer deletion account",
      identity: { kind: "cash" },
      ledgerPartyId: transfer.fromPartyId,
    });
    await insertWithShortcode(db, "financialTransaction", {
      accountId: account.id,
      ledgerTransferId: transfer.id,
      kind: "account_transfer",
      status: "posted",
      amount: transfer.amount,
      transactionDate: transfer.date,
      postedDate: transfer.date,
    });
    return true;
  }
  if (
    tableName === "Product" &&
    ["ingredientId", "categoryId", "growsPlantId", "brandId"].includes(
      columnName,
    )
  ) {
    const found = await getDb(db).execute<{ id: string }>(
      sql`SELECT id FROM "Product" WHERE id::text <> ${targetId} AND "deletedAt" IS NULL LIMIT 1`,
    );
    if (!found.rows[0]) return false;
    await setFieldsFixture(db, "product", found.rows[0].id, {
      [columnName]: targetId,
    });
    return true;
  }
  const attempt = (statement: SQL) =>
    getDb(db)
      .transaction(
        async (tx) => ((await tx.execute<never>(statement)).rowCount ?? 0) > 0,
      )
      .catch(() => false);
  // A points program and its count are set together (`Purchase_points_check`).
  if (tableName === "Purchase" && columnName === "pointsAccountId")
    return attempt(sql`
      UPDATE ${table} SET ${column} = ${targetId}, "pointsUsed" = 1000
      WHERE ctid = (
        SELECT s.ctid FROM ${table} s WHERE s."deletedAt" IS NULL LIMIT 1
      )
    `);
  const repointed = await attempt(sql`
    UPDATE ${table} SET ${column} = ${targetId}
    WHERE ctid = (
      SELECT s.ctid FROM ${table} s
      WHERE s.${column} IS DISTINCT FROM ${targetId}
        ${tableName === "Vendor" ? sql`AND s."systemKey" IS NULL` : sql``}
        ${primary.includes("id") ? sql`AND s."id"::text <> ${targetId}` : sql``}
        ${liveRow(softDeletable)} ${scopeSql}
      LIMIT 1
    )
  `);
  if (repointed) return true;
  if (edge.scope) return insertLinkAt(db, edge, targetId);
  if (tableName === "EntityExternalId") return insertExternalIdAt(db, targetId);

  const config = getTableConfig(
    getColumnTable<PgTable>(edge.column as PgColumn),
  );
  const values = new Map<string, SQL>();
  for (const fk of config.foreignKeys) {
    const reference = fk.reference();
    const [local] = reference.columns;
    if (!local?.notNull || local.name === columnName) continue;
    const foreign = getTableConfig(reference.foreignTable).name;
    const [row] = z.array(z.object({ id: z.string() })).parse(
      await getDb(db).execute(
        sql`
            SELECT f.${sql.identifier(reference.foreignColumns[0]!.name)}::text AS id
            FROM ${sql.identifier(foreign)} f
            WHERE f.${sql.identifier(reference.foreignColumns[0]!.name)}::text <> ${targetId}
            LIMIT 1
          `,
        "objects",
      ),
    );
    if (!row) return false;
    values.set(local.name, sql`${row.id}`);
  }
  values.set(columnName, sql`${targetId}`);
  // An `entityRef` row carries the target's own stored kind, or the composite
  // FK to `Entity(id, kind)` refuses it.
  if (config.columns.some((col) => col.name === "entityKind")) {
    const [identity] = z
      .array(z.object({ kind: z.string() }))
      .parse(
        await getDb(db).execute(
          sql`SELECT "kind" FROM "Entity" WHERE "id"::text = ${targetId}`,
          "objects",
        ),
      );
    if (!identity) return false;
    values.set("entityKind", sql`${identity.kind}`);
  }
  for (const col of config.columns) {
    if (values.has(col.name) || !col.notNull || col.hasDefault) continue;
    const value = filler(col);
    if (value === null) return false;
    values.set(col.name, sql`${value}`);
  }
  const names = [...values.keys()];
  return attempt(sql`
    INSERT INTO ${table} (${sql.join(
      names.map((name) => sql.identifier(name)),
      sql`, `,
    )})
    VALUES (${sql.join(
      names.map((name) => values.get(name)!),
      sql`, `,
    )})
  `);
};

/** Fields a create requires beyond its references (see list smoke). */
const ENRICH_EXTRAS = new Map<
  EntityKernelEntity,
  { trade: string; date?: string }
>([
  ["task", { trade: "drywall" }],
  ["expense", { trade: "drywall", date: "2024-01-15" }],
]);

/**
 * Measure one edge against one target inside a rolled-back savepoint.
 * `false` when this target cannot isolate the edge (no source row could be
 * pointed at it, or another edge's blocker could not be cleared).
 */
async function measureEdge(
  db: Database,
  {
    item,
    target,
    synthetic,
    blockEdges,
    failures,
  }: {
    item: Parameters<typeof checkDisposition>[1];
    target: Parameters<typeof checkDisposition>[2];
    synthetic: boolean;
    blockEdges: readonly IncomingEdge[];
    failures: string[];
  },
): Promise<boolean> {
  const edge = edgeOf(item.entity, item.edge);
  let measured = false;
  await getDb(db)
    .transaction(async (tx) => {
      await acquireMoneyLock(tx);
      const txDb = databaseForTransaction(tx);
      if (synthetic && !(await pointEdgeAt(txDb, edge, target.id)))
        throw new Rollback();
      // Every other guard is cleared, so a refusal is this edge's own.
      const others = blockEdges.filter((other) => other !== edge);
      if (!(await clearBlockers(txDb, others, edge, target.id, item.entity)))
        throw new Rollback();
      measured = true;
      const problem = await checkDisposition(txDb, item, target);
      if (problem)
        failures.push(
          `${item.entity} ${item.edge} (${item.disposition.effect}): ${problem}`,
        );
      throw new Rollback();
    })
    .catch((err) => {
      if (!(err instanceof Rollback)) throw err;
    });
  return measured;
}

/**
 * Tombstone the live rows that reference `targetId` over the block edges, so
 * a non-block edge whose every target is also blocked can still be measured.
 * A blocker on a table with no `deletedAt` is removed (the savepoint rolls it
 * back); `false` when a constraint refuses that.
 */
const clearBlockers = async (
  db: Database,
  blockEdges: readonly IncomingEdge[],
  measured: IncomingEdge,
  targetId: string,
  entity: EntityKernelEntity,
): Promise<boolean> => {
  const own = physical(measured);
  for (const edge of blockEdges) {
    const { tableName, columnName, softDeletable, scopeBare } = physical(edge);
    // A row that also names the target over the measured edge stays.
    const keep =
      tableName === own.tableName
        ? sql`AND ${sql.identifier(own.columnName)}::text IS DISTINCT FROM ${targetId}`
        : sql``;
    const [row] = rowsSchema.parse(
      await getDb(db).execute(
        sql`
          SELECT to_jsonb(s.*) AS row FROM ${sql.identifier(tableName)} s
          WHERE ${sql.identifier(columnName)}::text = ${targetId} ${keep} ${scopeBare}
          LIMIT 1
        `,
        "objects",
      ),
    );
    if (!row) continue;
    const where = sql`WHERE ${sql.identifier(columnName)}::text = ${targetId} ${keep} ${scopeBare}`;
    if (softDeletable) {
      await getDb(db).execute(sql`
        UPDATE ${sql.identifier(tableName)} SET "deletedAt" = now() ${where}
      `);
      continue;
    }
    const removed = await getDb(db)
      .transaction(async (tx) => {
        await tx.execute(
          sql`DELETE FROM ${sql.identifier(tableName)} ${where}`,
        );
        return true;
      })
      .catch(() => false);
    if (removed) continue;
    // Retained evidence may itself reference a blocker. Move only the
    // unrelated blocking reference, preserving the measured proof/history.
    if (!edge.column.notNull) {
      const detached = await getDb(db)
        .transaction(async (tx) => {
          await tx.execute(
            sql`UPDATE ${sql.identifier(tableName)} SET ${sql.identifier(columnName)} = NULL ${where}`,
          );
          return true;
        })
        .catch(() => false);
      if (detached) continue;
    }
    const alternate = (await liveTargets(db, entity)).find(
      (target) => target.id !== targetId,
    );
    if (!alternate) return false;
    const repointed = await getDb(db)
      .transaction(async (tx) => {
        await tx.execute(
          sql`UPDATE ${sql.identifier(tableName)} SET ${sql.identifier(columnName)} = ${alternate.id} ${where}`,
        );
        return true;
      })
      .catch(() => false);
    if (!repointed) return false;
  }
  return true;
};

/**
 * A second row of every creatable entity with every optional shortcode
 * reference filled onto a seeded row, and an image on every gallery row —
 * the optional edges the base universe leaves empty.
 */
async function enrichUniverse(
  db: Database,
  shortcodeByPrefix: ReadonlyMap<string, string>,
) {
  for (const entity of ENTITY_KERNEL_ENTITIES) {
    const schema = ENTITY_SCHEMA_BINDINGS[entity].createInput;
    if (!schema) continue;
    try {
      const probe = mock(schema, { seed: 4242, fillOptionals: true });
      const overrides: Record<string, unknown> = {};
      const found: Array<{ path: JsonPath; code: string }> = [];
      collectShortcodePaths(probe, [], found);
      for (const { path, code } of found) {
        const prefix = prefixOf(code);
        const real = prefix ? shortcodeByPrefix.get(prefix) : undefined;
        if (real) setAtPath(overrides, path, real);
      }
      Object.assign(overrides, ENRICH_EXTRAS.get(entity));
      await seedEntity(db, entity, overrides as never);
    } catch {
      // A create that refuses this combination leaves its edges uncovered.
    }
  }
  const spendingCategoryCode = shortcodeByPrefix.get("SPC-");
  if (spendingCategoryCode) {
    const categoryId = await resolveOrThrow(
      db,
      "spendingCategory",
      spendingCategoryCode,
    );
    await insertWithShortcode(db, "spendingCategory", {
      name: "Delete policy fixture child category",
      parentId: categoryId,
    });
    // A mapping reference and its mode must satisfy the paired CHECK; the
    // generic single-column edge probe cannot create this valid source row.
    await insertWithShortcode(db, "productCategory", {
      name: "Delete policy fixture mapped category",
      spendingCategoryMode: "mapped",
      spendingCategoryId: categoryId,
    });
  }
  // Its own category: with no row to measure, the probe picks any live one,
  // including those bound to a behavior, which can never be deleted.
  const catalogued = await insertWithShortcode(db, "productCategory", {
    name: "Delete policy fixture catalogued category",
  });
  await getDb(db)
    .insert(catalogTable)
    .values({ categoryId: catalogued.id, title: "Synthetic fittings" });
  const image = await createImageFixture(db, "delete-policy");
  for (const code of shortcodeByPrefix.values()) {
    if (!attachableImageEntityId.safeParse(code).success) continue;
    await attachExistingImageToEntity(
      db,
      { imageId: image.shortcode, targetId: code },
      buildKernelContext(db).actorContext,
    ).catch(() => undefined);
  }
}

/**
 * An import run, and a source claim on the seeded purchase: no kernel create
 * writes either, and the synthetic insert cannot satisfy the claim's `kind`
 * check. The run also lets synthetic rows of the run-owned tables insert.
 * Returns the run's id so other staging-table seeds (below) can reuse it.
 */
async function seedImportSourceClaim(
  db: Database,
  shortcodeByPrefix: ReadonlyMap<string, string>,
): Promise<RunId | null> {
  const purchaseCode = shortcodeByPrefix.get("PUR-");
  const partyCode = shortcodeByPrefix.get("LPY-");
  if (!purchaseCode || !partyCode) return null;
  const { actorContext } = buildKernelContext(db);
  const run = await insertWithShortcode(db, "run", {
    actorUserId: actorContext.userId,
    actorName: "Delete policy",
    actorEmail: "delete-policy@example.test",
    ledgerPartyId: await resolveOrThrow(db, "ledgerParty", partyCode),
    actorLedgerPartyShortcode: partyCode,
    actorLedgerPartyName: "Delete policy member",
    actorLedgerPartyKind: "member",
    purpose: "file_import",
    trigger: "manual",
    status: "completed",
  });
  // Raw retained claims survive deleting their Purchase association.
  const retainedSourceParty = await insertWithShortcode(db, "ledgerParty", {
    name: "Delete policy retained source party",
    kind: "guest",
  });
  const [claim] = await getDb(db)
    .insert(importSourceClaim)
    .values({
      ledgerPartyId: retainedSourceParty.id,
      kind: "vendor_export",
      externalKey: "delete-policy-order-1",
      checksum: "delete-policy",
      firstRunId: run.id,
      lastRunId: run.id,
    })
    .returning({ id: importSourceClaim.id });
  if (!claim) throw new Error("Expected source claim fixture");
  await getDb(db)
    .insert(importSourceOrder)
    .values({
      id: claim.id,
      sourceClaimId: claim.id,
      purchaseId: await resolveOrThrow(db, "purchase", purchaseCode),
      orderKey: "delete-policy-order-1",
      checksum: "delete-policy",
      outputFingerprint: "delete-policy",
    });
  const productCode = shortcodeByPrefix.get("PRD-");
  if (productCode)
    await getDb(db)
      .insert(importSourceProduct)
      .values({
        sourceOrderId: claim.id,
        lineIndex: 0,
        expenseId: shortcodeByPrefix.get("EXP-")
          ? await resolveOrThrow(db, "expense", shortcodeByPrefix.get("EXP-")!)
          : null,
        productId: await resolveOrThrow(db, "product", productCode),
      });
  return run.id;
}

/** Every id `seedDeletePolicyStagingRows`'s helpers resolve and share. */
interface StagingIds {
  mealId: MealId | null;
  ledgerPartyId: LedgerPartyId | null;
  productId: ProductId | null;
  ingredientId: IngredientId | null;
  recipeId: RecipeId | null;
  purchaseId: PurchaseId | null;
  expenseId: ExpenseId | null;
  ledgerTransferId: LedgerTransferId | null;
  financialAccountId: FinancialAccountId | null;
  financialTransactionId: FinancialTransactionId | null;
  // Untyped uuid columns (no `.$type<VendorAccountId>()`/`<ImageId>()` on
  // these particular references) — a plain string, not a branded id.
  vendorAccountId: string | null;
  deviceId: DeviceId | null;
  deviceInstallId: DeviceInstallId | null;
  imageId: ImageId | null;
  productCategoryId: ProductCategoryId | null;
  locationId: LocationId | null;
}

/**
 * MealFoodEntry (product- and ingredient-sourced) and MealRecipePortion:
 * child rows of a meal, not kernel-creatable entities. `amount` is a jsonb
 * `{ value, unit }` shape — there is no `grams` column.
 */
async function seedMealChildRows(db: Database, ids: StagingIds) {
  const { mealId, ledgerPartyId, productId, ingredientId, recipeId } = ids;
  if (!mealId || !ledgerPartyId) return;
  if (productId)
    await insertAndReturn(db, mealFoodEntry, {
      mealId,
      ledgerPartyId,
      productId,
      sourceKind: "product",
      amountValue: 1,
      amountUnit: "g",
    }).catch(() => undefined);
  if (ingredientId)
    await insertAndReturn(db, mealFoodEntry, {
      mealId,
      ledgerPartyId,
      ingredientId,
      sourceKind: "ingredient",
      amountValue: 1,
      amountUnit: "g",
    }).catch(() => undefined);
  if (!recipeId) return;
  const recipe = await insertAndReturn(db, mealRecipe, {
    mealId,
    recipeId,
  }).catch(() => undefined);
  if (recipe)
    await insertAndReturn(db, mealRecipePortion, {
      mealRecipeId: recipe.id,
      mealId,
      ledgerPartyId,
      amountValue: 1,
      amountUnit: "g",
    }).catch(() => undefined);
}

/** LedgerSourceClaim: exactly one of expenseId/ledgerTransferId, never both. */
async function seedLedgerSourceClaims(db: Database, ids: StagingIds) {
  // Every claim source names a registered ExternalSource (FK).
  await ensureExternalSources(db, ["delete-policy"]);
  const claimEvidence = {
    normalizedEvidence: {
      amount: 10,
      occurredOn: null,
      description: null,
      context: null,
      disambiguator: null,
    },
    targetAmountMinor: 1000n,
    reconciliationDecision: "amounts_match" as const,
    sourceKeyVersion: 1,
  };
  if (ids.expenseId)
    await insertAndReturn(db, ledgerSourceClaim, {
      ...claimEvidence,
      expenseId: ids.expenseId,
      source: "delete-policy",
      sourceKey: "delete-policy-expense-claim",
    }).catch(() => undefined);
  if (ids.ledgerTransferId)
    await insertAndReturn(db, ledgerSourceClaim, {
      ...claimEvidence,
      ledgerTransferId: ids.ledgerTransferId,
      source: "delete-policy",
      sourceKey: "delete-policy-transfer-claim",
    }).catch(() => undefined);
}

/** Account resolution, explicit supersession, and retained intake memberships. */
async function seedSourceTransactionRecord(db: Database, ids: StagingIds) {
  if (!ids.financialAccountId) return;
  const descriptions = [
    "Synthetic deletion predecessor",
    "Synthetic deletion successor",
    "Synthetic deletion history predecessor",
    "Synthetic deletion history successor",
  ];
  await recordSourceTransactionRecords(
    db,
    recordSourceTransactionRecordsInput.parse({
      import: {
        source: "delete-policy",
        label: "Synthetic deletion evidence",
        fingerprint: "delete-policy-1",
        rowCountDeclared: descriptions.length,
      },
      rows: descriptions.map((rawDescription, index) => ({
        rowPosition: index + 1,
        accountDescriptor: "Synthetic deletion account",
        statementDate: "2026-01-15",
        providerAmount: -10,
        rawDescription,
      })),
    }),
    TEST_ACTOR,
  );
  await withTransaction(db, async (tx) => {
    await acquireMoneyLock(tx);
    const records = await tx
      .select()
      .from(sourceTransactionRecord)
      .where(inArray(sourceTransactionRecord.rawDescription, descriptions));
    const [predecessor, successor, historyPredecessor, historySuccessor] =
      descriptions.map((description) =>
        records.find((record) => record.rawDescription === description),
      );
    if (!predecessor || !successor || !historyPredecessor || !historySuccessor)
      throw new Error("Synthetic source record staging failed");

    // Seed the proof directly so a separate assignment decision cannot block deletion.
    await tx
      .update(sourceTransactionRecord)
      .set({
        supersededByEventId: successor.eventId,
        replacementObservationId: successor.id,
      })
      .where(eq(sourceTransactionRecord.id, predecessor.id));

    // Give the preserve edge a deletable target without a replacement proof.
    await tx
      .update(sourceTransactionRecord)
      .set({ supersededByEventId: historySuccessor.eventId })
      .where(eq(sourceTransactionRecord.id, historyPredecessor.id));
  });
}

/**
 * Cookbook.productId (createInput is null — not kernel-creatable, see
 * SKIPPED_ENTITIES-style entities in reference-universe.fixtures.ts),
 * ExpenseAttribution (covers both `expense`'s and `ledgerParty`'s edge), and a
 * second, person-owned InventoryEntry (the base universe's single row uses
 * the default `ownershipMode: "inherit"`, with no owner).
 */
async function seedCookbookExpenseAttributionInventory(
  db: Database,
  ids: StagingIds,
) {
  const { productId, expenseId, ledgerPartyId, locationId } = ids;
  if (productId)
    await insertWithShortcode(db, "cookbook", {
      name: "Delete policy fixture cookbook",
      sourceLabel: "delete-policy",
      rawJson: {
        contract: "delete-policy",
        source: {
          label: "delete-policy",
          sha256: "delete-policy",
          title: "Delete policy fixture cookbook",
          authors: [],
          identifiers: [],
          subjects: [],
        },
        chapters: [],
        edges: [],
      },
      productId,
    }).catch(() => undefined);

  if (expenseId && ledgerPartyId)
    await createPurchaseEventRecord(db, "ExpenseAttribution", {
      expenseId,
      role: "funder",
      ledgerPartyId,
      weight: 1,
    }).catch(() => undefined);

  if (productId && locationId && ledgerPartyId)
    await insertWithShortcode(db, "inventory", {
      productId,
      amountValue: 1,
      amountUnit: "each",
      locationId,
      ownershipMode: "explicit",
      ownerLedgerPartyId: ledgerPartyId,
    }).catch(() => undefined);
}

async function seedOutingAndRankingRows(
  db: Database,
  shortcodeByPrefix: ReadonlyMap<string, string>,
  ids: StagingIds,
) {
  const resolve = async <E extends ShortcodeEntity>(
    entity: E,
    prefix: string,
  ) => {
    const code = shortcodeByPrefix.get(prefix);
    return code ? resolveOrThrow(db, entity, code) : null;
  };
  const artistId =
    (await resolve("artist", "ART-")) ??
    (
      await insertWithShortcode(db, "artist", {
        name: "Synthetic primary delete-policy artist",
      })
    ).id;
  const placeId =
    (await resolve("place", "PLC-")) ??
    (
      await insertWithShortcode(db, "place", {
        name: "Synthetic primary delete-policy place",
        kind: "venue",
      })
    ).id;
  const outingId =
    (await resolve("outing", "OUT-")) ??
    (
      await insertWithShortcode(db, "outing", {
        name: "Synthetic delete-policy outing",
        kind: "concert",
        startDate: "2026-06-15",
        placeId,
      })
    ).id;

  await insertWithShortcode(db, "place", {
    name: "Synthetic child delete-policy place",
    kind: "venue",
    parentPlaceId: placeId,
  });

  const memberArtist = await insertWithShortcode(db, "artist", {
    name: "Synthetic member delete-policy artist",
  });
  await getDb(db)
    .insert(entityLink)
    .values(linkValues("artistMember", artistId, memberArtist.id));

  if (ids.ledgerPartyId) {
    const [setRow] = await getDb(db)
      .insert(outingSet)
      .values({
        outingId,
        date: "2026-06-15",
        sortOrder: 0,
        setType: "live",
      })
      .returning({ id: outingSet.id });
    if (setRow) {
      await getDb(db).insert(outingSetArtist).values({
        outingSetId: setRow.id,
        artistId,
        position: 0,
      });
      await getDb(db).insert(outingSetAttendance).values({
        outingSetId: setRow.id,
        ledgerPartyId: ids.ledgerPartyId,
        rating: "8.0",
      });
    }
  }

  if (ids.recipeId && ids.ledgerPartyId) {
    const secondRecipe = await insertWithShortcode(db, "recipe", {
      name: "Synthetic ranked delete-policy recipe",
    });
    await getDb(db).insert(rankingComparison).values({
      ledgerPartyId: ids.ledgerPartyId,
      scope: "recipes",
      recipeAId: ids.recipeId,
      recipeBId: secondRecipe.id,
      outcome: "a",
      isRecheck: false,
      idempotencyKey: "delete-policy:recipe-comparison",
    });
  }

  if (ids.ledgerPartyId) {
    const tried = async (name: string) => {
      const { id: productId } = await insertWithShortcode(db, "product", {
        name,
      });
      const [experience] = await getDb(db)
        .insert(productExperience)
        .values({ productId, placeId, idempotencyKey: `delete-policy:${name}` })
        .returning({ id: productExperience.id });
      await getDb(db).insert(productExperienceParticipant).values({
        experienceId: experience!.id,
        ledgerPartyId: ids.ledgerPartyId!,
      });
      return { productId, experienceIds: [experience!.id] };
    };
    const a = await tried("Synthetic rated delete-policy product");
    const b = await tried("Synthetic other rated delete-policy product");
    await getDb(db).insert(rankingComparison).values({
      ledgerPartyId: ids.ledgerPartyId,
      scope: "products",
      productAId: a.productId,
      productBId: b.productId,
      experienceAIds: a.experienceIds,
      experienceBIds: b.experienceIds,
      outcome: "a",
      isRecheck: false,
      idempotencyKey: "delete-policy:product-comparison",
    });
  }
}

/** Immutable outcomes preserve generic identity; only photo images are live membership. */
async function seedRunOwnedRows(db: Database, ids: StagingIds, runId: RunId) {
  const {
    ledgerPartyId,
    vendorAccountId,
    imageId,
    productId,
    purchaseId,
    deviceId,
    deviceInstallId,
  } = ids;
  if (deviceId) {
    await insertAndReturn(db, deviceMachineKey, {
      deviceId,
      machineKey: "synthetic-delete-policy-machine-key",
    });
  }
  for (const [entityKind, entityId] of [
    ["purchase", purchaseId],
    ["product", productId],
  ] as const) {
    if (!entityId) continue;
    await writeOutcomeReceipts(db, [
      {
        runId,
        entityKind,
        entityId,
        vendorAccountId: entityKind === "purchase" ? vendorAccountId : null,
        targetFingerprint: `delete-policy-outcome-${entityKind}`,
        state: "completed",
        outcome: "verified",
        completedAt: new Date("2026-09-01T18:00:00Z"),
      },
    ]);
  }
  if (imageId) {
    const [owner] = await getDb(db)
      .select()
      .from(runTable)
      .where(eq(runTable.id, runId))
      .limit(1);
    if (!owner) throw new Error("Delete policy import Run missing");
    const photoRun = await insertWithShortcode(db, "run", {
      purpose: "photo_inventory",
      coordinatorModel: coordinatorModelFor("photo_inventory"),
      trigger: "manual",
      ledgerPartyId: owner.ledgerPartyId,
      actorUserId: owner.actorUserId,
      actorName: owner.actorName,
      actorEmail: owner.actorEmail,
      actorLedgerPartyShortcode: owner.actorLedgerPartyShortcode,
      actorLedgerPartyName: owner.actorLedgerPartyName,
      actorLedgerPartyKind: owner.actorLedgerPartyKind,
    });
    if (!photoRun) throw new Error("Delete policy photo Run missing");
    if (deviceInstallId)
      await insertAndReturn(db, runPushRegistration, {
        runId: photoRun.id,
        deviceId: deviceInstallId,
        kind: "alert",
        pushToken: "synthetic-delete-policy-token",
        apnsEnvironment: "development",
        appIdentity: "production",
      });
    if (deviceInstallId)
      await insertAndReturn(db, deviceAlertDelivery, {
        deviceId: deviceInstallId,
        auditId: crypto.randomUUID(),
        creationKey: "synthetic:created-result",
        registration: crypto.randomUUID(),
      });
    if (deviceInstallId)
      await insertAndReturn(db, deliveryLiveActivityRegistration, {
        deviceId: deviceInstallId,
        userId: owner.actorUserId,
        sessionId: crypto.randomUUID(),
        generation: crypto.randomUUID(),
        apnsEnvironment: "development",
        appIdentity: "production",
        pushToStartToken: "synthetic-delete-policy-start-token",
      });
    await insertAndReturn(db, photoRunImage, {
      runId: photoRun.id,
      imageId,
      targetFingerprint: "delete-policy-photo-image",
    });
  }

  if (ledgerPartyId) {
    await insertWithShortcode(db, "email", {
      ledgerPartyId,
      mailboxId: "synthetic-delete-policy-mailbox",
      messageId: "synthetic-delete-policy-message",
      checksum: "a".repeat(64),
      classification: "related",
      classificationVersion: "synthetic-v1",
      status: "pending",
    });
  }
}

/** ImportPreparedOrder and PhotoGroupProposal: also run-owned. */
async function seedRunEvidenceRows(
  db: Database,
  ids: StagingIds,
  runId: RunId,
) {
  const {
    imageId,
    productId,
    productCategoryId,
    locationId,
    ledgerPartyId,
    purchaseId,
  } = ids;
  if (purchaseId) {
    const [imported] = await getDb(db)
      .select()
      .from(purchase)
      .where(eq(purchase.id, purchaseId))
      .limit(1);
    const [accepted] = await getDb(db)
      .select()
      .from(importSourceOrder)
      .where(eq(importSourceOrder.purchaseId, purchaseId))
      .limit(1);
    if (!imported || !accepted)
      throw new Error("Delete policy imported Purchase missing");
    await sourceOrderObservationFixture(db, {
      sourceClaimId: accepted.sourceClaimId,
      orderKey: accepted.orderKey,
      purchaseId,
      vendorId: imported.vendorId,
      runId,
      primaryDocumentImageId: imageId,
      screenshotImageId: imageId,
    });
  }
  if (imageId)
    await insertAndReturn(db, importPreparedOrder, {
      runId,
      prepareOperationId: "delete-policy-prepare-1",
      itemOperationId: "delete-policy-item-1",
      stableOrderId: "delete-policy-order-1",
      sourceKind: "vendor_export",
      sourceExternalKey: "delete-policy-order-1",
      sourceChecksum: "delete-policy",
      evidenceChecksum: "delete-policy",
      extractionRevision: "1",
      extraction: {},
      primaryDocumentImageId: imageId,
      screenshotImageId: imageId,
      targetFingerprint: "delete-policy-prepared-order",
      evidenceFingerprint: "delete-policy-prepared-order",
    }).catch(() => undefined);

  if (productId && productCategoryId && locationId && ledgerPartyId)
    await insertAndReturn(db, photoGroupProposal, {
      runId,
      groupKey: "delete-policy-group-1",
      productKind: "existing",
      productId,
      productCreateCategoryId: productCategoryId,
      inventoryLocationId: locationId,
      inventoryOwnerPartyId: ledgerPartyId,
    }).catch(() => undefined);
}

/**
 * OrderMail and its attachment. A dedicated, disposable party — not the
 * shared `ledgerPartyId` every other edge above also uses — for
 * `OrderMail.ledgerPartyId`. `OrderMail` has no `deletedAt`, and this row's
 * own `OrderMailAttachment` FK makes it undeletable; sharing the target party
 * would make every OTHER ledgerParty block edge's cleanup step try (and
 * fail) to hard-delete this row whenever ITS target is measured, marking
 * that other edge uncovered as a side effect. A party nothing else
 * references isolates the failure to `OrderMail.ledgerPartyId` alone (still
 * covered: the block disposition only requires the delete be refused).
 */
async function seedOrderMailAttachment(db: Database, ids: StagingIds) {
  if (!ids.imageId) return;
  const orderMailParty = await insertWithShortcode(db, "ledgerParty", {
    name: "Delete policy order mail party",
    kind: "guest",
  }).catch(() => undefined);
  if (!orderMailParty) return;
  const mail = await retainedMailFixture(db, {
    ledgerPartyId: orderMailParty.id,
    mailboxId: "delete-policy-mailbox",
    messageId: "delete-policy-msg-1",
    sender: "vendor@example.test",
    subject: "Delete policy fixture",
    receivedAt: new Date(),
    checksum: "delete-policy-checksum",
  }).catch(() => undefined);
  if (!mail) return;
  if (ids.purchaseId) {
    const event = await insertAndReturn(db, orderMailEvent, {
      orderMailId: mail.id,
      event: "ordered",
      sourceKey: "delete-policy-event-1",
    });
    await publishEmailLinkDecision(db, {
      eventId: event.id,
      purchaseId: ids.purchaseId,
      decision: "dismissed",
      evidenceChecksum: "delete-policy-checksum",
      decidedByUserId: "delete-policy-fixture",
      proposedBy: null,
    });
  }
  await insertAndReturn(db, orderMailAttachment, {
    orderMailId: mail.id,
    providerAttachmentId: "delete-policy-attachment-1",
    filename: "receipt.pdf",
    mimeType: "application/pdf",
    checksum: "delete-policy-attachment-checksum",
    imageId: ids.imageId,
  }).catch(() => undefined);
}

/** ImageProcessingJob.imageId and ImageDerivative.imageId. */
async function seedImageProcessingRows(db: Database, ids: StagingIds) {
  if (!ids.imageId) return;
  await insertAndReturn(db, imageDerivative, {
    imageId: ids.imageId,
    purpose: "transparent",
    status: "pending",
    key: "delete-policy-derivative-key",
    sourceContentHash: "delete-policy-hash",
    processorRevision: 1,
  }).catch(() => undefined);
  await insertWithShortcode(db, "imageJob", {
    lane: "cloud",
    imageId: ids.imageId,
    kind: "describe_image",
    state: "pending",
    sourceContentHash: "delete-policy-hash",
    processorRevision: 1,
  }).catch(() => undefined);
  if (ids.productId) {
    await insertAndReturn(db, entityImagePreference, {
      entityId: ids.productId,
      entityKind: "product",
      coverMode: "pinned",
      coverImageId: ids.imageId,
    }).catch(() => undefined);
    await insertAndReturn(db, entityHiddenImage, {
      entityId: ids.productId,
      entityKind: "product",
      imageId: ids.imageId,
    }).catch(() => undefined);
    await insertAndReturn(db, imageSubject, {
      imageId: ids.imageId,
      subjectEntityId: ids.productId,
      subjectEntityKind: "product",
    }).catch(() => undefined);
  }
}

/**
 * Direct inserts into staging/child tables the kernel never creates
 * (import/photo/statement/ledger-evidence rows), covering the remaining
 * incoming edges `UNCOVERED_EDGES` used to list: meal food entries and recipe
 * portions, the import-run staging tables (`ImportPreparedOrder`,
 * `RunOperation`, `PhotoRunImage`, `PhotoGroupProposal`, `OrderMailAttachment`),
 * settlement metadata (`LedgerSourceClaim`,
 * `SourceTransactionRecord`), `Cookbook`, `ExpenseAttribution`, a second `InventoryEntry`,
 * and image processing rows (`ImageProcessingJob`, `ImageDerivative`). Each
 * write targets real seeded rows resolved through `shortcodeByPrefix`, so a
 * subsequent delete of one of those rows exercises the edge's real
 * disposition.
 */
async function seedShipmentReferences(
  db: Database,
  codes: ReadonlyMap<string, string>,
) {
  // The generic Vendor fixture supplies a reference, not this source's literal carrier name.
  const carrierId = parseShortcodeFor("vendor", codes.get("VEN-"));
  await recordShipmentEvidence(
    db,
    {
      source: {
        kind: "tracking_page",
        url: "https://tracking.example/delete-policy",
        externalKey: "delete-policy-package",
        capturedAt: new Date().toISOString(),
        content: "Synthetic package collected by carrier",
      },
      purchaseId: parseShortcodeFor("purchase", codes.get("PUR-")),
      shipments: [
        {
          shipmentId: null,
          sourceShipmentKey: "delete-policy-package",
          distinctPackageEvidence: null,
          carrierId,
          carrierName: null,
          trackingNumber: "SYNTHETIC-DELETE-PACKAGE",
          extraTrackingNumbers: [],
          purpose: "incoming",
          observations: [
            {
              sourceEventKey: "pickup",
              timeBasis: "stated_event",
              kind: "carrier_possession",
              time: { kind: "date", value: "2026-06-03" },
              rawStatus: "Collected",
              location: null,
              carrierId,
              carrierName: null,
              trackingNumber: "SYNTHETIC-DELETE-PACKAGE",
            },
          ],
        },
      ],
    },
    buildKernelContext(db).actorContext,
  );
}

async function seedWardrobeRows(db: Database) {
  const conn = getDb(db);
  const { userId: authorUserId } = buildKernelContext(db).actorContext;
  const [apparel] = await conn
    .select({ id: productCategory.id })
    .from(productCategory)
    .where(eq(productCategory.feature, "apparel"));
  if (!apparel) throw new Error("Delete policy apparel category missing");

  // Dedicated targets let the matrix isolate the wardrobe blockers in its
  // savepoints without also clearing unrelated references in the universe.
  const member = await insertWithShortcode(db, "ledgerParty", {
    name: "Synthetic wardrobe member",
    kind: "member",
    userId: authorUserId,
  });
  const shirt = await insertWithShortcode(db, "product", {
    name: "Synthetic wardrobe shirt",
    categoryId: apparel.id,
    garmentType: "Shirt",
  });
  const inspiration = await createImageFixture(db, "delete-policy-look", {
    wardrobeUploadUserId: authorUserId,
  });
  const look = await insertWithShortcode(db, "inventorySet", {
    name: "Synthetic wardrobe look",
    authorMemberId: member.id,
    authorUserId,
    inspirationImageId: inspiration.id,
    revision: crypto.randomUUID(),
  });
  await conn
    .insert(entityLink)
    .values(linkValues("inventorySetProduct", look.id, shirt.id));

  const history = { authorUserId, memberId: member.id, productId: shirt.id };
  await conn.insert(productFit).values({ ...history, verdict: "fits" });
  await conn.insert(productUse).values({ ...history, localDate: "2026-06-03" });
}

async function seedNutritionRows(
  db: Database,
  { ledgerPartyId: memberId, deviceInstallId: installId }: StagingIds,
) {
  if (!memberId || !installId) return;
  const conn = getDb(db);
  const { userId } = buildKernelContext(db).actorContext;
  await conn.insert(healthConnection).values({
    memberId,
    installId,
    userId,
    generation: crypto.randomUUID(),
    types: ["HKQuantityTypeIdentifierBodyMass"],
  });
  const date = "2026-01-01";
  const program: CoachingProgramConfig = {
    effectiveFrom: date,
    effectiveTo: null,
    goalKind: "maintain",
    targetWeightKg: null,
    weeklyRatePct: 0,
    initialExpenditureKcal: null,
    calorieFloorKcal: 1200,
    proteinTargetMode: "g_per_kg",
    proteinTargetValue: 1.6,
    fatSharePct: 28,
    dayDistribution: { mode: "even" },
    checkInWeekday: 5,
    coachingMode: "adaptive",
    cutoverDate: null,
    sourcePrecedence: DEFAULT_SOURCE_PRECEDENCE,
    activeTargetKcal: null,
  };
  const [saved] = await conn
    .insert(coachingProgram)
    .values({ memberId, ...program })
    .returning();
  if (!saved) throw new Error("Missing coaching program fixture");
  const checkInDate = "2026-01-02";
  const proposal = buildCheckInProposal({
    program,
    checkInDate,
    seriesUpToCheckIn: [],
    previousTargetKcal: null,
  });
  const { windowFrom, windowTo, algorithmVersion } = proposal;
  await conn.insert(coachingCheckIn).values({
    memberId,
    programId: saved.id,
    checkInDate,
    windowFrom,
    windowTo,
    algorithmVersion,
    status: "held",
    proposal,
  });
  await conn.insert(coachingDayReview).values({
    memberId,
    date,
    completeness: "complete",
    reviewedByUserId: userId,
  });
  await conn.insert(coachingDailyState).values({
    memberId,
    date,
    algorithmVersion,
    dayCompleteness: "complete",
    completenessSource: "member_review",
    confidence: "none",
    inputFingerprint: "synthetic",
  });
  await conn.insert(coachingHistoryRecord).values({
    memberId,
    date,
    recordKind: "daily_intake",
    source: "synthetic",
    externalKey: "day",
    payload: {
      kind: "daily_intake",
      kcal: 2100,
      completeness: "complete",
      isEstimate: false,
    },
    payloadHash: "synthetic",
  });
}

async function seedDeletePolicyStagingRows(
  db: Database,
  shortcodeByPrefix: ReadonlyMap<string, string>,
  runId: RunId | null,
) {
  const resolve = async <E extends ShortcodeEntity>(
    entity: E,
    prefix: string,
  ) => {
    const code = shortcodeByPrefix.get(prefix);
    return code ? resolveOrThrow(db, entity, code) : null;
  };

  const ids: StagingIds = {
    mealId: await resolve("meal", "MEL-"),
    ledgerPartyId: await resolve("ledgerParty", "LPY-"),
    productId: await resolve("product", "PRD-"),
    ingredientId: await resolve("ingredient", "ING-"),
    recipeId: await resolve("recipe", "RCP-"),
    purchaseId: await resolve("purchase", "PUR-"),
    expenseId: await resolve("expense", "EXP-"),
    ledgerTransferId: await resolve("ledgerTransfer", "LTR-"),
    financialAccountId: await resolve("financialAccount", "FAC-"),
    financialTransactionId: await resolve("financialTransaction", "FTX-"),
    vendorAccountId: await resolve("vendorAccount", "VACCT-"),
    deviceId: await resolve("device", "DEV-"),
    deviceInstallId: await resolve("deviceInstall", "DVI-"),
    imageId: await resolve("image", "IMG-"),
    productCategoryId: await resolve("productCategory", "CAT-"),
    // The last-seeded (non-home) location — see reference-universe.fixtures.ts.
    locationId: await resolve("location", "LOC-"),
  };

  if (ids.purchaseId && ids.financialTransactionId) {
    // A live allocation set must conserve the transaction amount.
    const [parent] = await getDb(db)
      .select({ amount: financialTransaction.amount })
      .from(financialTransaction)
      .where(eq(financialTransaction.id, ids.financialTransactionId));
    await createPurchaseEventRecord(db, "FinancialTransactionAllocation", {
      purchaseId: ids.purchaseId,
      transactionId: ids.financialTransactionId,
      amountMinor: parent!.amount,
    });
  }
  // Generic FK synthesis cannot supply a token digest or a coordination target.
  if (ids.vendorAccountId) {
    const [account] = await getDb(db)
      .select()
      .from(vendorAccount)
      .where(
        eq(
          vendorAccount.id,
          parseEntityId("vendorAccount", ids.vendorAccountId),
        ),
      );
    if (account?.ledgerPartyId) {
      const userId = buildKernelContext(db).actorContext.userId;
      const ledgerPartyId = parseEntityId("ledgerParty", account.ledgerPartyId);
      const [grant] = await getDb(db)
        .insert(browserCompanionGrant)
        .values({
          userId,
          ledgerPartyId,
          installationId: crypto.randomUUID(),
          deviceLabel: "Synthetic browser",
        })
        .returning({ id: browserCompanionGrant.id });
      await getDb(db).insert(browserMediaReservation).values({
        imageId: account.id,
        userId,
        ledgerPartyId,
        grantId: grant!.id,
        contentType: "image/png",
        byteLength: 1,
      });
      await getDb(db)
        .insert(browserOrderLocator)
        .values({
          ledgerPartyId,
          vendorId: parseEntityId("vendor", account.vendorId),
          orderKey: "order:SYN-DELETE-POLICY",
          orderId: "SYN-DELETE-POLICY",
          ...(ids.purchaseId
            ? { purchaseId: parseEntityId("purchase", ids.purchaseId) }
            : {}),
          detailUrl: "https://shop.example.test/orders/syn-delete-policy",
          verifiedAt: new Date(),
        });
      await getDb(db)
        .insert(color)
        .values({
          shortcode: "CLR-SYNDEL",
          brandId: parseEntityId("vendor", account.vendorId),
          name: "Synthetic Fog",
          nameKey: "synthetic fog",
          family: "Gray",
          source: "member",
        });
      if (ids.productId) {
        await getDb(db)
          .insert(browserProductEvidence)
          .values({
            ledgerPartyId,
            vendorId: parseEntityId("vendor", account.vendorId),
            productId: parseEntityId("product", ids.productId),
            url: "https://shop.example.test/products/syn-delete-policy",
          });
      }
    }
  }
  await seedNutritionRows(db, ids);
  await seedMealChildRows(db, ids);
  const ingredientCode = shortcodeByPrefix.get("ING-");
  if (ingredientCode) {
    const derived = await executeEntity(buildKernelContext(db), {
      action: "create",
      entity: "ingredient",
      data: {
        name: "Synthetic derived delete-policy ingredient",
        aliases: [],
        naKinds: [],
        usuallyOnHand: false,
        derivedFromIngredientId: parseShortcodeFor(
          "ingredient",
          ingredientCode,
        ),
        yieldFactor: 2.3,
        nutritionMode: "conserved",
      },
    });
    if (ids.recipeId && ids.ingredientId) {
      const optionIngredientId = await resolveOrThrow(
        db,
        "ingredient",
        derived.item.id,
      );
      const section = await insertAndReturn(db, recipeSection, {
        recipeId: ids.recipeId,
      });
      // The option's parent line must stay live when the matrix clears other blockers.
      const line = await insertAndReturn(db, recipeSectionIngredient, {
        recipeSectionId: section.id,
        ingredientId: ids.ingredientId,
        amounts: [{ value: 100, unit: "g" }],
      });
      await getDb(db)
        .insert(recipeSectionIngredientOption)
        .values({
          recipeSectionIngredientId: line.id,
          ingredientId: optionIngredientId,
          amounts: [{ value: 50, unit: "g" }],
        });
    }
  }
  await seedShipmentReferences(db, shortcodeByPrefix);
  await seedLedgerSourceClaims(db, ids);
  await seedSourceTransactionRecord(db, ids);
  await seedCookbookExpenseAttributionInventory(db, ids);
  await seedOutingAndRankingRows(db, shortcodeByPrefix, ids);
  await seedWardrobeRows(db);

  // Everything below needs the import run seeded alongside the source claim.
  if (!runId) return;
  if (ids.ledgerPartyId) {
    const userId = buildKernelContext(db).actorContext.userId;
    const ledgerPartyId = parseEntityId("ledgerParty", ids.ledgerPartyId);
    await getDb(db)
      .insert(browserAgentCommand)
      .values({
        runId,
        ledgerPartyId,
        userId,
        generation: "delete-policy-gen",
        piTaskId: "1",
        kind: "read",
        url: "https://shop.example.test/orders/syn-delete-policy",
        expectedHost: "shop.example.test",
        expiresAt: new Date(Date.now() + 60_000),
      });
    if (ids.purchaseId) {
      await getDb(db)
        .insert(browserRepairProposal)
        .values({
          runId,
          purchaseId: parseEntityId("purchase", ids.purchaseId),
          ...(ids.vendorAccountId
            ? {
                vendorAccountId: parseEntityId(
                  "vendorAccount",
                  ids.vendorAccountId,
                ),
              }
            : {}),
          ...(ids.productId
            ? { productId: parseEntityId("product", ids.productId) }
            : {}),
          ledgerPartyId,
          userId,
          generation: "delete-policy-gen",
          piTaskId: "1",
          proposal: {
            summary: "Synthetic delete-policy proposal",
            findings: [],
            actions: [],
          },
          proposalHash: "a".repeat(64),
        });
    }
  }
  await seedRunOwnedRows(db, ids, runId);
  await seedRunEvidenceRows(db, ids, runId);
  await seedOrderMailAttachment(db, ids);
  await seedImageProcessingRows(db, ids);
  const projectId = await resolve("project", "PRJ-");
  if (projectId)
    await getDb(db)
      .insert(projectReportDraft)
      .values({
        projectId,
        kind: "outline",
        revision: 1,
        content: { lead: "Synthetic outline", phases: [] },
      });
  const accountId = await resolve("vendorAccount", "VACCT-");
  const purchaseId = await resolve("purchase", "PUR-");
  if (accountId && purchaseId)
    await getDb(db).insert(utilityBill).values({
      vendorAccountId: accountId,
      purchaseId,
      statementDate: "2026-01-05",
      amountMinor: 1000n,
      lines: [],
    });
}

describe("entity delete policy — declared dispositions at the DB boundary", () => {
  const ctx = withTestDb();

  it("applies every block, detach and cascade disposition", async () => {
    const universe = await seedReferenceUniverse(ctx.db);
    await enrichUniverse(ctx.db, universe.shortcodeByPrefix);
    const runId = await seedImportSourceClaim(
      ctx.db,
      universe.shortcodeByPrefix,
    );
    await seedDeletePolicyStagingRows(
      ctx.db,
      universe.shortcodeByPrefix,
      runId,
    );
    const failures: string[] = [];
    const uncovered: string[] = [];
    let covered = 0;
    for (const entity of deletableEntities) {
      const policy = (await loadEntityBinding(entity)).lifecycle.delete;
      const blockEdges = Object.entries(policy)
        .filter(([, disposition]) => disposition.effect === "block")
        .map(([edge]) => edgeOf(entity, edge));
      const blocked = new Set<string>();
      for (const edge of blockEdges)
        for (const target of await referencedTargets(ctx.db, entity, edge))
          blocked.add(target.id);

      for (const [edge, disposition] of Object.entries(policy)) {
        const item = { entity, edge, disposition };
        const referenced = await referencedTargets(
          ctx.db,
          entity,
          edgeOf(entity, edge),
        );
        // No live reference: point one existing source row at a live target
        // inside the savepoint instead.
        const synthetic = referenced.length === 0;
        const pool = (
          synthetic ? await liveTargets(ctx.db, entity) : referenced
        ).filter((row) => row.shortcode !== TEST_HOME_SHORTCODE);
        // The house root is undeletable by design, whatever references it.
        // Candidates come back in no particular order, and clearing another
        // edge's blockers can fail for one target (a non-soft-deletable row
        // that is itself undeletable) yet succeed for the next, so try each
        // candidate until one can be measured; otherwise the edge flickers
        // between covered and uncovered from run to run.
        const candidates =
          disposition.effect === "block"
            ? pool
            : [
                ...pool.filter((row) => !blocked.has(row.id)),
                ...pool.filter((row) => blocked.has(row.id)),
              ];
        let measured = false;
        for (const target of candidates) {
          measured = await measureEdge(ctx.db, {
            item,
            target,
            synthetic,
            blockEdges,
            failures,
          });
          if (measured) break;
        }
        if (measured) covered += 1;
        else uncovered.push(`${entity} ${edge}`);
      }
    }

    // Joined, not `toEqual`: vitest elides long arrays to `…(n)`.
    expect(
      failures.join("\n"),
      `${failures.length} of ${covered} delete disposition(s) disagree with the database`,
    ).toBe("");
    expect(uncovered).toEqual(UNCOVERED_EDGES);
  }, 300_000);
});
