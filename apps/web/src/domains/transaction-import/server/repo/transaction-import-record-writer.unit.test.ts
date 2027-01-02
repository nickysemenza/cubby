import { parseEntityId } from "@cubby/schemas/identifiers";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";

import { tableDirtyCompute } from "~/server/db/derived-compute-names";
import { DERIVED_BROAD_ENTITY_ID } from "~/server/db/derived-write-schema";
import { DERIVED_SOURCE_LOCK_PREFIX } from "~/server/generic/derived/repo/write-capture";

import {
  deleteTransactionImportRecords,
  upsertTransactionImportRecords,
} from "./transaction-import-record-writer";

const dialect = new PgDialect();

const COMPUTE = tableDirtyCompute("TransactionImportRecord");
const LOCK_KEY = `${DERIVED_SOURCE_LOCK_PREFIX}TransactionImportRecord`;

function createMockClient<T>(rows: T[] = []) {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const execute = vi.fn(
    async (query: Parameters<PgDialect["sqlToQuery"]>[0]) => {
      executed.push(dialect.sqlToQuery(query));
      return { rows };
    },
  );
  return { client: { execute }, executed };
}

describe("transaction-import-record-writer SQL characterization", () => {
  it("short-circuits empty upsert batches without executing SQL", async () => {
    const { client, executed } = createMockClient();
    const rows = await upsertTransactionImportRecords(client as never, []);
    expect(rows).toEqual([]);
    expect(executed).toHaveLength(0);
  });

  it("emits atomic capture_state, fence, threshold, and DerivedDirtyTarget upsert CTEs for upsertTransactionImportRecords", async () => {
    const importId = parseEntityId(
      "transactionImport",
      "11111111-1111-4111-8111-111111111111",
    );
    const statementRowId = parseEntityId(
      "sourceTransactionRecord",
      "22222222-2222-4222-8222-222222222222",
    );
    const createdAt = new Date("2026-05-01T12:34:56.000Z");
    const expectedRow = { statementRowId, importId };
    const { client, executed } = createMockClient([expectedRow]);

    const result = await upsertTransactionImportRecords(client as never, [
      {
        importId,
        statementRowId,
        rowPosition: 3,
        requestFingerprint: "fp-synthetic",
        createdAt,
      },
    ]);

    expect(result).toEqual([expectedRow]);
    expect(executed).toHaveLength(1);
    const { sql, params } = executed[0]!;
    expect(sql).toContain("WITH capture_state AS (");
    expect(sql).toContain("upserted AS (");
    expect(sql).toContain('INSERT INTO "TransactionImportRecord"');
    expect(sql).toContain("affected AS MATERIALIZED (");
    expect(sql).toContain("fence AS MATERIALIZED (");
    expect(sql).toContain("pg_advisory_xact_lock_shared(");
    expect(sql).toContain("bounds AS MATERIALIZED (");
    expect(sql).toContain("raw_targets AS (");
    expect(sql).toContain("coalesced_targets AS (");
    expect(sql).toContain('dirty AS (\n      INSERT INTO "DerivedDirtyTarget"');
    expect(sql).toContain('ON CONFLICT (compute, "entityId") DO UPDATE SET');
    expect(sql).toContain('SELECT "statementRowId", "importId" FROM upserted');
    expect(params).toContain("cubby.derived_capture");
    expect(params).toContain("off");
    expect(params).toContain(LOCK_KEY);
    expect(params).toContain(COMPUTE);
    expect(params).toContain(DERIVED_BROAD_ENTITY_ID);
    expect(params).toContain(1000);
    expect(params).toContain(
      JSON.stringify([
        {
          importId,
          statementRowId,
          rowPosition: 3,
          requestFingerprint: "fp-synthetic",
          createdAt: createdAt.toISOString(),
        },
      ]),
    );
  });

  it("emits atomic capture_state, fence, threshold, and DerivedDirtyTarget upsert CTEs for deleteTransactionImportRecords", async () => {
    const importId = parseEntityId(
      "transactionImport",
      "33333333-3333-4333-8333-333333333333",
    );
    const statementRowId = parseEntityId(
      "sourceTransactionRecord",
      "44444444-4444-4444-8444-444444444444",
    );

    const byImport = createMockClient([]);
    await deleteTransactionImportRecords(byImport.client as never, {
      importId,
    });
    expect(byImport.executed).toHaveLength(1);
    const importQuery = byImport.executed[0]!;
    expect(importQuery.sql).toContain("WITH capture_state AS (");
    expect(importQuery.sql).toContain("deleted AS (");
    expect(importQuery.sql).toContain('DELETE FROM "TransactionImportRecord"');
    expect(importQuery.sql).toContain('"importId" = $3::uuid');
    expect(importQuery.sql).toContain("affected AS MATERIALIZED (");
    expect(importQuery.sql).toContain("fence AS MATERIALIZED (");
    expect(importQuery.sql).toContain("pg_advisory_xact_lock_shared(");
    expect(importQuery.sql).toContain("bounds AS MATERIALIZED (");
    expect(importQuery.sql).toContain("coalesced_targets AS (");
    expect(importQuery.sql).toContain(
      'dirty AS (\n      INSERT INTO "DerivedDirtyTarget"',
    );
    expect(importQuery.sql).toContain(
      'ON CONFLICT (compute, "entityId") DO UPDATE SET',
    );
    expect(importQuery.sql).toContain(
      'SELECT "importId", "statementRowId", "rowPosition", "requestFingerprint", "createdAt"',
    );
    expect(importQuery.params).toContain(importId);
    expect(importQuery.params).toContain(LOCK_KEY);
    expect(importQuery.params).toContain(COMPUTE);
    expect(importQuery.params).toContain(DERIVED_BROAD_ENTITY_ID);

    const byRow = createMockClient([]);
    await deleteTransactionImportRecords(byRow.client as never, {
      statementRowId,
    });
    expect(byRow.executed).toHaveLength(1);
    expect(byRow.executed[0]!.sql).toContain('"statementRowId" = $3::uuid');
    expect(byRow.executed[0]!.params).toContain(statementRowId);
  });
});
