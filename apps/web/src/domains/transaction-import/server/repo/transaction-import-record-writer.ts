import type { EntityId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";

import {
  DERIVED_BROAD_ENTITY_ID,
  derivedWriteOpSchema,
  tableDirtyCompute,
} from "~/server/db/derived-write-schema";
import {
  repositoryQueries,
  type RepositoryQueryClient,
  type RepositoryQueryInput,
} from "~/server/db/repository-access.boundary";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import { DERIVED_SOURCE_LOCK_PREFIX } from "~/server/generic/derived/repo/write-capture";

/** Past this many distinct (importId, statementRowId) pairs per insert/update phase, record broadly. */
const DERIVED_CAPTURE_MAX_IDS = 1000;
const TRANSACTION_IMPORT_RECORD_TABLE = "TransactionImportRecord";
const TRANSACTION_IMPORT_RECORD_COMPUTE = tableDirtyCompute(
  TRANSACTION_IMPORT_RECORD_TABLE,
);
const TRANSACTION_IMPORT_RECORD_LOCK_KEY = `${DERIVED_SOURCE_LOCK_PREFIX}${TRANSACTION_IMPORT_RECORD_TABLE}`;
const DERIVED_CAPTURE_SETTING = "cubby.derived_capture";
const DERIVED_CAPTURE_OFF = "off";
const INSERT_OP = sqlEnumConstant(derivedWriteOpSchema, "insert");

type ExecutableClient = Pick<RepositoryQueryClient, "execute">;

export type TransactionImportRecordWriteClient =
  | RepositoryQueryInput
  | ExecutableClient;

export type TransactionImportRecordUpsertRow = {
  importId: EntityId<"transactionImport">;
  statementRowId: EntityId<"sourceTransactionRecord">;
  rowPosition?: number | null;
  requestFingerprint?: string | null;
  createdAt?: Date;
};

export type UpsertedTransactionImportRecordRef = {
  statementRowId: EntityId<"sourceTransactionRecord">;
  importId: EntityId<"transactionImport">;
};

/**
 * Owning writer for `"TransactionImportRecord"` memberships. Performs the
 * idempotent membership upsert and records coalesced `"DerivedDirtyTarget"`
 * rows (with the E1 shared source-table commit fence) in a single atomic CTE
 * matching `derived_membership_{insert,update}()` semantics so C2f-2 can drop
 * the SQL membership triggers with zero drift.
 *
 * Uses `jsonb_to_recordset` so arbitrarily large batches execute in one
 * statement without hitting Postgres bind limits, evaluates the >1,000 distinct
 * `(importId, statementRowId)` broad threshold independently for inserted vs
 * updated rows (mirroring the separate INSERT and UPDATE statement triggers),
 * and coalesces overlapping targets before the single `ORDER BY 2` upsert.
 */
export async function upsertTransactionImportRecords(
  tx: TransactionImportRecordWriteClient,
  memberships: readonly TransactionImportRecordUpsertRow[],
): Promise<UpsertedTransactionImportRecordRef[]> {
  if (memberships.length === 0) return [];
  const client = "execute" in tx ? tx : repositoryQueries(tx);
  const payload = memberships.map((row) => ({
    importId: row.importId,
    statementRowId: row.statementRowId,
    rowPosition: row.rowPosition ?? null,
    requestFingerprint: row.requestFingerprint ?? null,
    createdAt:
      row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : (row.createdAt ?? null),
  }));

  const res = await client.execute<UpsertedTransactionImportRecordRef>(sql`
    WITH capture_state AS (
      SELECT coalesce(current_setting(${DERIVED_CAPTURE_SETTING}, true), '') <> ${DERIVED_CAPTURE_OFF} AS enabled
    ),
    upserted AS (
      INSERT INTO "TransactionImportRecord" (
        "importId",
        "statementRowId",
        "rowPosition",
        "requestFingerprint",
        "createdAt"
      )
      SELECT
        v."importId",
        v."statementRowId",
        v."rowPosition",
        v."requestFingerprint",
        coalesce(v."createdAt", now())
      FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb)
        AS v(
          "importId" uuid,
          "statementRowId" uuid,
          "rowPosition" integer,
          "requestFingerprint" text,
          "createdAt" timestamp
        )
      ON CONFLICT ("importId", "statementRowId") DO UPDATE SET
        "rowPosition" = COALESCE("TransactionImportRecord"."rowPosition", EXCLUDED."rowPosition")
      WHERE "TransactionImportRecord"."rowPosition" IS NULL
        AND EXCLUDED."rowPosition" IS NOT NULL
      RETURNING "statementRowId", "importId", (xmax = 0) AS is_insert
    ),
    affected AS MATERIALIZED (
      SELECT DISTINCT u."statementRowId", u."importId", u.is_insert
      FROM upserted u
      CROSS JOIN capture_state cs
      WHERE cs.enabled
    ),
    fence AS MATERIALIZED (
      SELECT pg_advisory_xact_lock_shared(
        hashtext(${TRANSACTION_IMPORT_RECORD_LOCK_KEY})
      ) AS locked
      FROM (SELECT 1 FROM affected LIMIT 1) _has_rows
    ),
    bounds AS MATERIALIZED (
      SELECT
        count(*) FILTER (WHERE is_insert) AS insert_pairs,
        count(*) FILTER (WHERE NOT is_insert) AS update_pairs
      FROM affected
    ),
    raw_targets AS (
      SELECT
        a."statementRowId" AS entity_id,
        a."importId" AS import_id
      FROM affected a
      CROSS JOIN bounds b
      WHERE a.is_insert
        AND b.insert_pairs > 0
        AND b.insert_pairs <= ${DERIVED_CAPTURE_MAX_IDS}
      UNION ALL
      SELECT
        ${DERIVED_BROAD_ENTITY_ID}::uuid AS entity_id,
        NULL::uuid AS import_id
      FROM bounds b
      WHERE b.insert_pairs > ${DERIVED_CAPTURE_MAX_IDS}
      UNION ALL
      SELECT
        a."statementRowId" AS entity_id,
        a."importId" AS import_id
      FROM affected a
      CROSS JOIN bounds b
      WHERE NOT a.is_insert
        AND b.update_pairs > 0
        AND b.update_pairs <= ${DERIVED_CAPTURE_MAX_IDS}
      UNION ALL
      SELECT
        ${DERIVED_BROAD_ENTITY_ID}::uuid AS entity_id,
        NULL::uuid AS import_id
      FROM bounds b
      WHERE b.update_pairs > ${DERIVED_CAPTURE_MAX_IDS}
    ),
    coalesced_targets AS (
      SELECT
        entity_id,
        CASE
          WHEN entity_id = ${DERIVED_BROAD_ENTITY_ID}::uuid THEN NULL::jsonb
          ELSE jsonb_build_object('importId', jsonb_agg(DISTINCT import_id))
        END AS previous
      FROM raw_targets
      GROUP BY entity_id
    ),
    dirty AS (
      INSERT INTO "DerivedDirtyTarget" (
        compute,
        "entityId",
        op,
        columns,
        previous,
        "dirtyAt"
      )
      SELECT
        ${TRANSACTION_IMPORT_RECORD_COMPUTE}::text,
        c.entity_id,
        ${INSERT_OP},
        NULL::text[],
        c.previous,
        clock_timestamp()
      FROM coalesced_targets c
      CROSS JOIN fence
      ORDER BY 2
      ON CONFLICT (compute, "entityId") DO UPDATE SET
        op = ${INSERT_OP},
        columns = NULL,
        version = DEFAULT,
        previous = derived_merge_previous("DerivedDirtyTarget".previous, EXCLUDED.previous),
        "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt")
    )
    SELECT "statementRowId", "importId" FROM upserted
  `);
  return res.rows;
}

export type DeletedTransactionImportRecordRow = {
  importId: EntityId<"transactionImport">;
  statementRowId: EntityId<"sourceTransactionRecord">;
  rowPosition: number | null;
  requestFingerprint: string | null;
  createdAt: Date;
};

/**
 * Owning delete helper for `"TransactionImportRecord"` memberships. Deletes
 * matching rows and records coalesced `"DerivedDirtyTarget"` rows (with the E1
 * shared source-table commit fence) in a single atomic CTE matching retired
 * `derived_membership_delete()` semantics.
 */
export async function deleteTransactionImportRecords(
  tx: TransactionImportRecordWriteClient,
  filter:
    | { statementRowId: EntityId<"sourceTransactionRecord">; importId?: never }
    | { importId: EntityId<"transactionImport">; statementRowId?: never },
): Promise<DeletedTransactionImportRecordRow[]> {
  const client = "execute" in tx ? tx : repositoryQueries(tx);
  const predicate =
    "statementRowId" in filter && filter.statementRowId !== undefined
      ? sql`"statementRowId" = ${filter.statementRowId}::uuid`
      : sql`"importId" = ${filter.importId}::uuid`;

  const res = await client.execute<
    Omit<DeletedTransactionImportRecordRow, "createdAt"> & {
      createdAt: Date | string;
    }
  >(sql`
    WITH capture_state AS (
      SELECT coalesce(current_setting(${DERIVED_CAPTURE_SETTING}, true), '') <> ${DERIVED_CAPTURE_OFF} AS enabled
    ),
    deleted AS (
      DELETE FROM "TransactionImportRecord"
      WHERE ${predicate}
      RETURNING "importId", "statementRowId", "rowPosition", "requestFingerprint", "createdAt"
    ),
    affected AS MATERIALIZED (
      SELECT DISTINCT d."statementRowId", d."importId"
      FROM deleted d
      CROSS JOIN capture_state cs
      WHERE cs.enabled
    ),
    fence AS MATERIALIZED (
      SELECT pg_advisory_xact_lock_shared(
        hashtext(${TRANSACTION_IMPORT_RECORD_LOCK_KEY})
      ) AS locked
      FROM (SELECT 1 FROM affected LIMIT 1) _has_rows
    ),
    bounds AS MATERIALIZED (
      SELECT count(*) <= ${DERIVED_CAPTURE_MAX_IDS} AS narrow
      FROM affected
    ),
    coalesced_targets AS (
      SELECT
        a."statementRowId" AS entity_id,
        jsonb_build_object('importId', jsonb_agg(DISTINCT a."importId")) AS previous
      FROM affected a
      CROSS JOIN bounds b
      WHERE b.narrow
      GROUP BY a."statementRowId"
      UNION ALL
      SELECT
        ${DERIVED_BROAD_ENTITY_ID}::uuid AS entity_id,
        NULL::jsonb AS previous
      FROM bounds b
      WHERE NOT b.narrow
    ),
    dirty AS (
      INSERT INTO "DerivedDirtyTarget" (
        compute,
        "entityId",
        op,
        columns,
        previous,
        "dirtyAt"
      )
      SELECT
        ${TRANSACTION_IMPORT_RECORD_COMPUTE}::text,
        c.entity_id,
        ${INSERT_OP},
        NULL::text[],
        c.previous,
        clock_timestamp()
      FROM coalesced_targets c
      CROSS JOIN fence
      ORDER BY 2
      ON CONFLICT (compute, "entityId") DO UPDATE SET
        op = ${INSERT_OP},
        columns = NULL,
        version = DEFAULT,
        previous = derived_merge_previous("DerivedDirtyTarget".previous, EXCLUDED.previous),
        "dirtyAt" = LEAST("DerivedDirtyTarget"."dirtyAt", EXCLUDED."dirtyAt")
    )
    SELECT "importId", "statementRowId", "rowPosition", "requestFingerprint", "createdAt"
    FROM deleted
  `);
  return res.rows.map((row) => ({
    ...row,
    createdAt:
      row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
  }));
}
