import { describe, expect, it, vi } from "vite-plus/test";

import {
  beginDatabaseAcquire,
  beginDatabaseClientQueue,
  beginDatabaseQuery,
  databaseMetricAttributes,
  statementShapeId,
  withDatabaseOperationMetrics,
  withDatabasePhase,
} from "./db-observability";
import * as ownedColumns from "./owned-columns";

describe("statement shape identity", () => {
  it("classifies static lock/clock/verb categories without leaking literals, identifiers, or value-derived hashes", () => {
    expect(
      statementShapeId("SELECT pg_advisory_xact_lock(hashtext($1))"),
    ).toMatch(/^lock:advisory#[0-9a-f]{8}$/);
    expect(
      statementShapeId(
        'SELECT "id" FROM "SearchDocument" WHERE "id" = $1 FOR NO KEY UPDATE OF d',
      ),
    ).toMatch(/^lock:row#[0-9a-f]{8}$/);
    expect(
      statementShapeId(
        "SELECT (clock_timestamp() AT TIME ZONE 'UTC')::text AS at",
      ),
    ).toMatch(/^clock#[0-9a-f]{8}$/);
    expect(
      statementShapeId(
        'UPDATE "QualitySnapshot" SET "computedAt" = clock_timestamp()',
      ),
    ).toMatch(/^UPDATE#[0-9a-f]{8}$/);
    expect(statementShapeId("SYNTHETIC_CUSTOM_VERB foo")).toMatch(
      /^OTHER#[0-9a-f]{8}$/,
    );

    const secrets = [
      "alice.synthetic@example.com",
      "Secret Household Note",
      "550e8400-e29b-41d4-a716-446655440000",
      "98765.43",
      "private_table_alice_999",
      "secret_column_42",
      "bob_secret_alias",
      "comment-token-xyz",
      "dollar-secret-payload",
      "sp_secret_cursor_77",
    ];
    const shapeA = statementShapeId(`
      /* comment-token-xyz */
      -- alice.synthetic@example.com
      SELECT "secret_column_42" AS "bob_secret_alias"
      FROM "private_table_alice_999"
      WHERE "owner" = 'alice.synthetic@example.com'
        AND "note" = E'Secret Household Note\\'s'
        AND "body" = $tag$dollar-secret-payload$tag$
        AND "ref" = '550e8400-e29b-41d4-a716-446655440000'
        AND "amount" = -98765.43
        AND "id" IN ($1, $2, $3)
    `);
    const shapeB = statementShapeId(`
      SELECT "secret_column_42" AS "bob_secret_alias"
      FROM "private_table_alice_999"
      WHERE "owner" = 'other@example.org'
        AND "note" = E'Other'
        AND "body" = $$other$$
        AND "ref" = '11111111-1111-4111-8111-111111111111'
        AND "amount" = 1
        AND "id" IN ($1)
    `);
    expect(shapeA).toBe(shapeB);
    expect(shapeA).toMatch(/^SELECT#[0-9a-f]{8}$/);
    for (const secret of secrets) expect(shapeA).not.toContain(secret);

    expect(
      statementShapeId(
        'INSERT INTO "Expense" ("id", "cost") VALUES ($1, $2) ON CONFLICT ("id") DO NOTHING',
      ),
    ).toBe(
      statementShapeId(
        'INSERT INTO "Expense" ("id", "cost") VALUES ($1, $2), ($3, $4), ($5, $6) ON CONFLICT ("id") DO NOTHING',
      ),
    );
    expect(statementShapeId('SAVEPOINT "sp_secret_cursor_77"')).toBe(
      statementShapeId('SAVEPOINT "sp_other_001"'),
    );
    expect(
      statementShapeId('SELECT "id" FROM "Email" WHERE "status" = $1'),
    ).not.toBe(
      statementShapeId('SELECT "id" FROM "Email" WHERE "receivedAt" < $1'),
    );
  });

  it("bounds lookahead and long comment/literal scans at the 4096-char limit without throwing", () => {
    expect(statementShapeId(`${" ".repeat(4_095)}$1`)).toMatch(
      /^OTHER#[0-9a-f]{8}$/,
    );
    expect(statementShapeId(`${" ".repeat(4_095)}E'secret'`)).toMatch(
      /^OTHER#[0-9a-f]{8}$/,
    );
    expect(statementShapeId(`${" ".repeat(4_095)}$tag$secret$tag$`)).toMatch(
      /^OTHER#[0-9a-f]{8}$/,
    );
    expect(statementShapeId(`/* ${"a".repeat(200_000)} */ SELECT 1`)).toMatch(
      /^OTHER#[0-9a-f]{8}$/,
    );
    expect(statementShapeId(`-- ${"a".repeat(200_000)}\nSELECT 1`)).toMatch(
      /^OTHER#[0-9a-f]{8}$/,
    );
    expect(statementShapeId(`SELECT $tag$${"a".repeat(200_000)}$tag$`)).toMatch(
      /^SELECT#[0-9a-f]{8}$/,
    );
  });

  it("preserves owned-column write enforcement semantics", async () => {
    await expect(
      ownedColumns.guardOwnedWrites(
        `UPDATE "Email" SET "sender" = E'a\\'b', "subject" = $tag$x$tag$ WHERE id = $1`,
      ),
    ).rejects.toThrow(/insert-only: Email/u);
    await expect(
      ownedColumns.guardOwnedWrites(
        `INSERT INTO "Answer" ("id", "output") VALUES ($1, $2) ON CONFLICT ("id") DO UPDATE SET "output" = EXCLUDED."output"`,
      ),
    ).rejects.toThrow(/insert-only: Answer/u);
    await expect(
      ownedColumns.guardOwnedWrites(
        `UPDATE "Email" SET "status" = 'settled' WHERE id = $1`,
      ),
    ).resolves.toBeUndefined();
    await expect(
      ownedColumns.withDecisionScopeRekey(() =>
        ownedColumns.guardOwnedWrites(
          `UPDATE "Decision" SET "subject" = 'x', "value" = '{}'::jsonb WHERE id = $1`,
        ),
      ),
    ).resolves.toBeUndefined();
  });
});

describe("database operation metrics slow-query tracking", () => {
  it("skips tokenization below 250ms and on non-max queries, and makes telemetry errors harmless", async () => {
    const tokenizeSpy = vi.spyOn(ownedColumns, "tokenizeSql");
    try {
      await withDatabaseOperationMetrics(async (outer) => {
        await withDatabaseOperationMetrics(async (inner) => {
          beginDatabaseQuery(0, 1, 'SELECT "id" FROM "Email"')(40);
          beginDatabaseQuery(50, 1, 'SELECT "id" FROM "Purchase"')(249);
          expect(tokenizeSpy).not.toHaveBeenCalled();
          expect(inner.slowestQueryId).toBeUndefined();

          beginDatabaseQuery(
            300,
            1,
            "SELECT pg_advisory_xact_lock(hashtext($1))",
          )(600);
          expect(tokenizeSpy).toHaveBeenCalledTimes(1);

          // Slower than 250ms but below current max (300ms): skipped.
          beginDatabaseQuery(700, 1, 'SELECT "id" FROM "Shipment"')(960);
          expect(tokenizeSpy).toHaveBeenCalledTimes(1);

          // New max (450ms): tokenized once across both nested collectors.
          beginDatabaseQuery(
            1_000,
            1,
            'UPDATE "Expense" SET "cost" = $1',
          )(1_450);
          expect(tokenizeSpy).toHaveBeenCalledTimes(2);
          expect(inner.slowestQueryId).toMatch(/^UPDATE#[0-9a-f]{8}$/);
        });
        expect(outer.queryCount).toBe(5);
        expect(outer.slowestQueryId).toMatch(/^UPDATE#[0-9a-f]{8}$/);
      });

      // Tokenizer throwing during completion must never fail the query or leave metrics active.
      tokenizeSpy.mockImplementationOnce(() => {
        throw new Error("synthetic telemetry failure");
      });
      await withDatabaseOperationMetrics(async (metrics) => {
        expect(() =>
          beginDatabaseQuery(0, 1, 'SELECT "id" FROM "Email"')(320),
        ).not.toThrow();
        expect(metrics.isIdle()).toBe(true);
        expect(metrics.queryCount).toBe(1);
        expect(metrics.queryMaxDurationMs).toBe(320);
        expect(metrics.slowestQueryId).toBeUndefined();
      });
    } finally {
      tokenizeSpy.mockRestore();
    }
  });

  it("preserves nested phases, concurrency, overlapping active wall time, and unlabeled max clearing", async () => {
    const [a, b] = await Promise.all([
      withDatabaseOperationMetrics(async (metrics) => {
        beginDatabaseAcquire(0)(15);
        beginDatabaseClientQueue(15)(25);
        const q1 = beginDatabaseQuery(
          100,
          1,
          'SELECT "id" FROM "Email" WHERE "id" = $1',
        );
        const q2 = beginDatabaseQuery(
          110,
          1,
          'SELECT "id" FROM "Purchase" WHERE "id" = $1',
        );
        await Promise.resolve();
        q2(400);
        q1(500);
        return metrics;
      }),
      withDatabaseOperationMetrics(async (metrics) => {
        await expect(
          withDatabasePhase("finance_duplicates", async () => {
            beginDatabaseQuery(
              0,
              1,
              'SELECT "id" FROM "Expense" FOR UPDATE',
            )(310);
            throw new Error("synthetic phase error");
          }),
        ).rejects.toThrow("synthetic phase error");
        beginDatabaseQuery(400, 0, "SELECT 1")(410);
        return metrics;
      }),
    ]);

    expect(a).toMatchObject({
      queryCount: 2,
      queryActiveWallMs: 400,
      queryMaxDurationMs: 400,
      queryMaxConcurrency: 2,
      queryBusyIntervals: 1,
      acquireActiveWallMs: 15,
      clientQueueActiveWallMs: 10,
      slowestQueryId: statementShapeId(
        'SELECT "id" FROM "Email" WHERE "id" = $1',
      ),
      slowestQueryPhase: "control",
    });
    expect(b.queryCountByPhase).toEqual({
      finance_duplicates: 1,
      control: 1,
    });
    expect(b.slowestQueryId).toMatch(/^lock:row#[0-9a-f]{8}$/);
    expect(databaseMetricAttributes(b)).toMatchObject({
      "db.query.slowest.id": b.slowestQueryId,
      "db.query.slowest.phase": "finance_duplicates",
    });

    await withDatabaseOperationMetrics(async (metrics) => {
      beginDatabaseQuery(0, 0, 'SELECT "id" FROM "Email"')(300);
      expect(metrics.slowestQueryId).toBeDefined();
      beginDatabaseQuery(300, 0)(700);
      expect(metrics.slowestQueryId).toBeUndefined();
    });
  });
});
