import { randomBytes } from "node:crypto";

import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Client } from "pg";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { createDatabase } from "~/server/db/database-runtime";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { TELEMETRY_EVENT_INDEX } from "~/server/observability/analytics-engine";
import type { Logger } from "~/server/observability/log";

import { checkExpensiveQueries } from "./expensive-queries";

const ctx = withTestDb();

function makeRecordingLogger() {
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> =
    [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (message, fields) => {
      warnings.push({ message, fields });
    },
    error: () => {},
    child: () => logger,
  };
  return { logger, warnings };
}

/**
 * Create a synthetic table with enough heap pages (~160+ 8 KB pages) that
 * scanning it repeatedly from shared buffers produces a clear per-call page
 * count while a primary-key lookup stays at a handful of pages.
 */
async function seedSyntheticScanTable(): Promise<void> {
  const q = repositoryQueries(ctx.db);
  await q.execute(sql`
    CREATE TABLE IF NOT EXISTS "SyntheticPgssProbe" (
      id integer PRIMARY KEY,
      label text NOT NULL,
      payload text NOT NULL
    )
  `);
  await q.execute(sql`TRUNCATE "SyntheticPgssProbe"`);
  await q.execute(sql`
    INSERT INTO "SyntheticPgssProbe" (id, label, payload)
    SELECT g, 'row_' || g, repeat('x', 1800)
    FROM generate_series(1, 600) AS g
  `);
}

describe("checkExpensiveQueries (pg_stat_statements integration)", () => {
  it("skips quietly when pg_stat_statements is not installed in the database", async () => {
    const { logger, warnings } = makeRecordingLogger();
    const writeDataPoint = vi.fn();

    const result = await checkExpensiveQueries(ctx.db, {
      logger,
      dataset: { writeDataPoint },
      release: "synthetic-sha",
    });

    expect(result).toEqual({
      status: "skipped",
      reason: "extension_missing",
    });
    expect(warnings).toEqual([]);
    expect(writeDataPoint).not.toHaveBeenCalled();
  });

  it("flags an expensive cached scan, ignores cheap frequent queries, and never leaks literals or utility statements", async () => {
    const q = repositoryQueries(ctx.db);
    await q.execute(sql`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);
    await seedSyntheticScanTable();

    // Warm the synthetic table into PostgreSQL shared buffers BEFORE resetting
    // pg_stat_statements so subsequent scans are served purely from cache hits.
    await q.execute(
      sql`SELECT count(*) FROM "SyntheticPgssProbe" WHERE payload LIKE '%z%'`,
    );
    await q.execute(sql`SELECT pg_stat_statements_reset()`);

    // 1. Cheap frequent query: 120 primary-key lookups (~3 pages/call).
    for (let i = 1; i <= 120; i++) {
      await q.execute(
        sql`SELECT label FROM "SyntheticPgssProbe" WHERE id = ${(i % 50) + 1}`,
      );
    }

    // 2. Expensive repeated DML query served from cache, with both a literal
    //    filter constant and a comment carrying a synthetic secret value.
    const dmlSecret = "SYNTHETIC_DML_SECRET_9981";
    const commentSecret = "SYNTHETIC_COMMENT_SECRET_7742";
    for (let i = 0; i < 5; i++) {
      await q.execute(
        sql.raw(
          `/* ${commentSecret} */ SELECT count(*) FROM "SyntheticPgssProbe" WHERE label <> '${dmlSecret}' AND length(payload) > 0`,
        ),
      );
    }

    // 3. Expensive repeated utility statement carrying a literal secret that
    //    pg_stat_statements does not normalize — must be skipped entirely.
    const utilitySecret = "SYNTHETIC_UTILITY_SECRET_5519";
    for (let i = 0; i < 4; i++) {
      await q.execute(
        sql.raw(
          `EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM "SyntheticPgssProbe" WHERE label <> '${utilitySecret}'`,
        ),
      );
    }

    const { logger, warnings } = makeRecordingLogger();
    const writeDataPoint = vi.fn();

    const result = await checkExpensiveQueries(ctx.db, {
      thresholds: {
        minCalls: 3,
        minPagesPerCall: 80,
        minShareOfTotalPages: 0.05,
        minTotalPagesOverride: 10_000_000,
      },
      logger,
      dataset: { writeDataPoint },
      release: "synthetic-sha",
    });

    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("Expected ok result");

    // Cheap PK lookup is NOT flagged; expensive cached scan IS flagged; utility EXPLAIN is skipped.
    expect(result.flagged).toHaveLength(1);
    expect(result.skippedUtilityShapes).toBeGreaterThanOrEqual(1);
    expect(result.statsResetAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u);

    const [shape] = result.flagged;
    expect(shape).toBeDefined();
    expect(shape!.calls).toBe(5);
    expect(shape!.role).toBe("postgres");
    expect(shape!.pagesPerCall).toBeGreaterThanOrEqual(80);
    // Served from shared_buffers cache (hits > 0, disk reads = 0).
    expect(shape!.sharedBlksHit).toBeGreaterThanOrEqual(400);
    expect(shape!.sharedBlksRead).toBe(0);
    expect(shape!.share).toBeGreaterThanOrEqual(0.05);
    expect(shape!.meanExecTimeMs).toBeGreaterThanOrEqual(0);
    expect(shape!.statsSince).toMatch(/^\d{4}-\d{2}-\d{2}T/u);
    expect(shape!.queryPrefix).toContain('FROM "SyntheticPgssProbe"');
    expect(shape!.queryPrefix).toContain("$1");

    // Structured log and cubby_telemetry data point both emitted once.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe("expensive_query_shape");
    expect(warnings[0]?.fields).toMatchObject({
      queryId: shape!.queryId,
      role: "postgres",
      calls: 5,
      pagesPerCall: shape!.pagesPerCall,
      share: shape!.share,
      release: "synthetic-sha",
    });

    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    const [point] = writeDataPoint.mock.calls[0]!;
    expect(point.indexes).toEqual([TELEMETRY_EVENT_INDEX.expensiveQuery]);
    expect(point.blobs[0]).toBe(shape!.queryId);
    expect(point.blobs[1]).toBe("postgres");
    expect(point.blobs[2]).toBe(shape!.queryPrefix);
    expect(point.blobs[3]).toBe("synthetic-sha");

    // No literal value appears anywhere in result, logs, or telemetry payload.
    const serialized = JSON.stringify({ result, warnings, point });
    expect(serialized).not.toContain(dmlSecret);
    expect(serialized).not.toContain(commentSecret);
    expect(serialized).not.toContain(utilitySecret);
  });

  it("handles pg_stat_statements_reset cleanly across counter resets", async () => {
    const q = repositoryQueries(ctx.db);
    await q.execute(sql`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);
    await seedSyntheticScanTable();

    await q.execute(sql`SELECT count(*) FROM "SyntheticPgssProbe"`);
    await q.execute(sql`SELECT pg_stat_statements_reset()`);

    for (let i = 0; i < 4; i++) {
      await q.execute(
        sql`SELECT count(*) FROM "SyntheticPgssProbe" WHERE length(payload) > 0`,
      );
    }

    const before = await checkExpensiveQueries(ctx.db, {
      thresholds: { minCalls: 3, minPagesPerCall: 80 },
      logger: makeRecordingLogger().logger,
      dataset: undefined,
    });
    expect(before.status).toBe("ok");
    if (before.status !== "ok") throw new Error("Expected ok before reset");
    expect(before.flagged).toHaveLength(1);

    // Reset counters (simulating compute restart / manual reset).
    await q.execute(sql`SELECT pg_stat_statements_reset()`);

    const rightAfterReset = await checkExpensiveQueries(ctx.db, {
      thresholds: { minCalls: 3, minPagesPerCall: 80 },
      logger: makeRecordingLogger().logger,
      dataset: undefined,
    });
    expect(rightAfterReset.status).toBe("ok");
    if (rightAfterReset.status !== "ok")
      throw new Error("Expected ok right after reset");
    expect(rightAfterReset.flagged).toEqual([]);
    expect(rightAfterReset.statsResetAt).not.toBeNull();
    expect(Date.parse(rightAfterReset.statsResetAt!)).toBeGreaterThanOrEqual(
      Date.parse(before.statsResetAt!),
    );

    // A new expensive shape after reset is flagged under the new stats window.
    for (let i = 0; i < 3; i++) {
      await q.execute(
        sql`SELECT sum(length(payload)) FROM "SyntheticPgssProbe"`,
      );
    }

    const afterNewWork = await checkExpensiveQueries(ctx.db, {
      thresholds: { minCalls: 3, minPagesPerCall: 80 },
      logger: makeRecordingLogger().logger,
      dataset: undefined,
    });
    expect(afterNewWork.status).toBe("ok");
    if (afterNewWork.status !== "ok")
      throw new Error("Expected ok after new work");
    expect(afterNewWork.flagged).toHaveLength(1);
    expect(afterNewWork.flagged[0]?.calls).toBe(3);
    expect(
      Date.parse(afterNewWork.flagged[0]!.statsSince!),
    ).toBeGreaterThanOrEqual(Date.parse(rightAfterReset.statsResetAt!));
  });

  it("skips quietly when the database role lacks execute permission on pg_stat_statements", async () => {
    const q = repositoryQueries(ctx.db);
    await q.execute(sql`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);

    const roleName = `pgss_restricted_${randomBytes(4).toString("hex")}`;
    const rolePassword = "synthetic_test_password";
    const restrictedUrl = new URL(ctx.databaseUrl);
    restrictedUrl.username = roleName;
    restrictedUrl.password = rolePassword;

    await q.execute(
      sql.raw(
        `CREATE ROLE ${roleName} LOGIN PASSWORD '${rolePassword}' NOSUPERUSER`,
      ),
    );
    const restrictedClient = new Client({
      connectionString: restrictedUrl.href,
    });

    try {
      await q.execute(
        sql`REVOKE EXECUTE ON FUNCTION public.pg_stat_statements(boolean) FROM PUBLIC`,
      );
      await q.execute(
        sql.raw(
          `REVOKE EXECUTE ON FUNCTION public.pg_stat_statements(boolean) FROM ${roleName}`,
        ),
      );

      await restrictedClient.connect();
      const restrictedDrizzle = drizzle({
        client: restrictedClient,
        paramsInErrors: true,
      });
      const restrictedDb = createDatabase(() => ({
        client: restrictedDrizzle,
        withConnection: async (fn) => fn(restrictedDrizzle),
      }));

      const { logger, warnings } = makeRecordingLogger();
      const writeDataPoint = vi.fn();

      const result = await checkExpensiveQueries(restrictedDb, {
        logger,
        dataset: { writeDataPoint },
        release: "synthetic-sha",
      });

      expect(result).toEqual({
        status: "skipped",
        reason: "insufficient_privilege",
      });
      expect(warnings).toEqual([]);
      expect(writeDataPoint).not.toHaveBeenCalled();
    } finally {
      await restrictedClient.end().catch(() => {});
      await q
        .execute(
          sql`GRANT EXECUTE ON FUNCTION public.pg_stat_statements(boolean) TO PUBLIC`,
        )
        .catch(() => {});
      await q
        .execute(sql.raw(`DROP ROLE IF EXISTS ${roleName}`))
        .catch(() => {});
    }
  });
});
