import { expect, it, vi } from "vite-plus/test";

import {
  beginDatabaseQuery,
  databaseMetricAttributes,
  statementShapeId,
  withDatabaseOperationMetrics,
  withDatabasePhase,
} from "./db-observability";
import * as ownedColumns from "./owned-columns";

it.each([
  ["SELECT pg_advisory_xact_lock(hashtext($1))", "lock:advisory"],
  [
    "SELECT CASE WHEN locks.ord = 1 THEN pg_advisory_xact_lock_shared(hashtext(locks.key)) ELSE pg_advisory_xact_lock(hashtextextended(locks.key, 0)) END FROM locks",
    "lock:advisory",
  ],
  [
    "WITH a AS (SELECT 1) SELECT pg_catalog.pg_advisory_xact_lock($1)",
    "lock:advisory",
  ],
  ["SELECT id FROM records FOR NO KEY UPDATE OF records", "lock:row"],
  ["SELECT (clock_timestamp() AT TIME ZONE 'UTC')::text AS at", "clock"],
  ["SELECT id AS clock_timestamp FROM records", "SELECT"],
  ["SELECT 1 AS clock_timestamp", "SELECT"],
  ["SELECT 1 FROM records AS pg_advisory_xact_lock(col)", "SELECT"],
  ["SELECT 1 AS pg_advisory_lock", "SELECT"],
  ["UPDATE records SET computed_at = clock_timestamp()", "UPDATE"],
])("assigns a static category to %s", (sql, category) => {
  expect(statementShapeId(sql)).toMatch(
    new RegExp(`^${category}#[0-9a-f]{8}$`, "u"),
  );
});

it("keeps comment, literal, bind, and identifier spelling out of query keys", () => {
  const tag = `$${"x".repeat(63)}$`;
  const alternateTag = "$étiquette$";
  expect(
    statementShapeId(`
    /* outer /* inner */ pg_advisory_xact_lock(1) SELECT */ SELECT
    "private_column" FROM "private_table" WHERE owner = E'Private\\'s'
    AND body = ${tag}private ' SELECT 18${tag}
    AND other = ${alternateTag}hidden AND FOR UPDATE${alternateTag}
    AND id IN ($9, $8)
  `),
  ).toBe(
    statementShapeId(`
    SELECT "other_column" FROM other_table WHERE creator = 'other'
    AND text = 'other' AND third_column = $1 AND id IN ($2)
  `),
  );
  expect(
    statementShapeId(`SELECT E'first'
    'continued\\' FOR UPDATE private'`),
  ).toBe(statementShapeId("SELECT 'first' 'second'"));
  expect(statementShapeId("SELECT $$payload$$ -- private\r")).toBe(
    statementShapeId("SELECT -.34e+4"),
  );
  expect(statementShapeId("SELECT 1 WHERE id = $1")).not.toBe(
    statementShapeId("SELECT 1 WHERE id < $1"),
  );
  expect(statementShapeId("INSERT INTO t VALUES ($1, $2), ($3, $4)")).toBe(
    statementShapeId("INSERT INTO t VALUES ($1, $2)"),
  );
  expect(statementShapeId('SAVEPOINT "private_name"')).toBe("SAVEPOINT");
  expect(statementShapeId('ROLLBACK TO SAVEPOINT "private_name"')).toBe(
    "ROLLBACK",
  );
  expect(statementShapeId('RELEASE "private_name"')).toBe("RELEASE");
});

it("uses a category-only label when the complete shape is unavailable", () => {
  expect(statementShapeId(`SELECT ${"1,".repeat(256)}1`)).toBe("SELECT");
  expect(statementShapeId(`SELECT $$${"x".repeat(4_096)}$$`)).toBe("SELECT");
  expect(statementShapeId(`/* ${"x".repeat(4_096)} */ SELECT 1`)).toBe("OTHER");
  expect(statementShapeId("SELECT /* unclosed")).toBe("SELECT");
  expect(statementShapeId("SELECT 1; SELECT 2")).toBe("SELECT");
});

it("checks immutable evidence writes beyond both telemetry bounds", async () => {
  await expect(
    ownedColumns.guardOwnedWrites(`
    SELECT ${"1,".repeat(256)}1; /* ${"x".repeat(4_096)} */
    UPDATE "Email" SET "sender" = E'a\\'b'
  `),
  ).rejects.toThrow(/insert-only: Email/u);
  await expect(
    ownedColumns.guardOwnedWrites(
      'INSERT INTO "Answer" (id, output) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET output = EXCLUDED.output',
    ),
  ).rejects.toThrow(/insert-only: Answer/u);
  await expect(
    ownedColumns.guardOwnedWrites(
      'UPDATE "Email" SET status = $1 /* outer /* nested */ UPDATE "Email" SET sender = $2 */',
    ),
  ).resolves.toBeUndefined();
  await expect(
    ownedColumns.withDecisionScopeRekey(() =>
      ownedColumns.guardOwnedWrites(
        'UPDATE "Decision" SET subject = $1, value = $2',
      ),
    ),
  ).resolves.toBeUndefined();
});

it("only lexes a new slowest query once and clears its label when a longer unlabeled query finishes", async () => {
  const tokenize = vi.spyOn(ownedColumns, "tokenizeSql");
  try {
    await withDatabaseOperationMetrics(async (outer) => {
      await withDatabaseOperationMetrics(async (inner) => {
        const fast = beginDatabaseQuery(0, 1, "SELECT $1");
        const slow = withDatabasePhase("receipts", () =>
          beginDatabaseQuery(100, 2, "SELECT $1 FROM records"),
        );
        fast(249);
        expect(tokenize).not.toHaveBeenCalled();
        slow(350);
        slow(351);
        beginDatabaseQuery(0, 0, "SELECT 2")(250);
        expect(tokenize).toHaveBeenCalledTimes(1);
        expect(inner).toMatchObject({
          queryCount: 3,
          queryMaxConcurrency: 2,
          queryParameterCount: 3,
          queryMaxParameterCount: 2,
        });
        expect(databaseMetricAttributes(outer)).toMatchObject({
          "db.query.slowest.id": expect.stringMatching(/^SELECT#[a-f0-9]{8}$/),
          "db.query.slowest.phase": "receipts",
        });
        beginDatabaseQuery(0)(400);
        expect(inner.slowestQueryId).toBeUndefined();
      });
      tokenize.mockImplementationOnce(() => {
        throw new Error("telemetry error");
      });
      expect(() => beginDatabaseQuery(0, 0, "SELECT 3")(500)).not.toThrow();
      expect(outer.slowestQueryId).toBeUndefined();
    });
  } finally {
    tokenize.mockRestore();
  }
});
