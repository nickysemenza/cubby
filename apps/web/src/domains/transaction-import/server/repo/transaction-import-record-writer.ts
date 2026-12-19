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

/** Past this many distinct statementRowIds one statement records broadly instead of by ID. */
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
 * Uses `jsonb_to_recordset` so arbitrarily large batches (>1,000 distinct
 * `statementRowId`s) execute in one statement, never hit Postgres bind limits,
 * and coalesce cleanly onto `DERIVED_BROAD_ENTITY_ID`.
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
    createdAt: row.createdAt ? row.createdAt.toISOString() : null,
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
      RETURNING "statementRowId", "importId"
    ),
    affected AS MATERIALIZED (
      SELECT DISTINCT u."statementRowId", u."importId"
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
    bounded AS (
      SELECT
        count(DISTINCT "statementRowId") AS distinct_rows,
        count(DISTINCT "statementRowId") <= ${DERIVED_CAPTURE_MAX_IDS} AS narrow
      FROM affected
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
        a."statementRowId",
        ${INSERT_OP},
        NULL::text[],
        jsonb_build_object('importId', jsonb_agg(DISTINCT a."importId")),
        clock_timestamp()
      FROM affected a
      CROSS JOIN bounded b
      CROSS JOIN fence
      WHERE b.distinct_rows > 0 AND b.narrow
      GROUP BY a."statementRowId"
      UNION ALL
      SELECT
        ${TRANSACTION_IMPORT_RECORD_COMPUTE}::text,
        ${DERIVED_BROAD_ENTITY_ID}::uuid,
        ${INSERT_OP},
        NULL::text[],
        NULL::jsonb,
        clock_timestamp()
      FROM bounded b
      CROSS JOIN fence
      WHERE b.distinct_rows > 0 AND NOT b.narrow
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
