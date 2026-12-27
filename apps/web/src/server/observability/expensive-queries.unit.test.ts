import { fromPartial } from "@total-typescript/shoehorn";
import { describe, expect, it, vi } from "vite-plus/test";

import type { Database } from "~/server/db/database";
import {
  recordExpensiveQueryMetric,
  TELEMETRY_EVENT_INDEX,
} from "~/server/observability/analytics-engine";
import type { LogFields, Logger } from "~/server/observability/log";

import {
  checkExpensiveQueries,
  EXPENSIVE_QUERY_THRESHOLDS,
  sanitizeNormalizedQueryPrefix,
  shouldFlagQueryShape,
} from "./expensive-queries";

const { repositoryTransaction } = vi.hoisted(() => ({
  repositoryTransaction: vi.fn(),
}));

// oxlint-disable-next-line vitest/no-restricted-vi-methods -- unit tests drive SQL failure modes and two-phase query behavior without Postgres.
vi.mock("~/server/db/repository-access.boundary", () => ({
  repositoryTransaction,
}));

function makeTestLogger() {
  const warn = vi.fn<(message: string, fields?: LogFields) => void>();
  const error = vi.fn<(message: string, fields?: LogFields) => void>();
  const logger: Logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn,
    error,
    child: () => logger,
  };
  return { logger, warn, error };
}

describe("shouldFlagQueryShape", () => {
  it("flags a repeated cached scan crossing per-call and window-share thresholds", () => {
    expect(
      shouldFlagQueryShape(
        { calls: 2_000, totalPages: 2_000 * 90_000 },
        400_000_000,
      ),
    ).toBe(true);
  });

  it("does not flag a cheap frequent query even with high total pages and high window share", () => {
    expect(
      shouldFlagQueryShape(
        { calls: 500_000, totalPages: 25_000_000 },
        50_000_000,
      ),
    ).toBe(false);
  });

  it("does not flag one-off or twice-run queries below minCalls", () => {
    expect(
      shouldFlagQueryShape({ calls: 2, totalPages: 40_000_000 }, 50_000_000),
    ).toBe(false);
  });

  it("flags shapes above minPagesPerCall and minTotalPagesOverride even when share is under 5%", () => {
    expect(
      shouldFlagQueryShape(
        { calls: 1_000, totalPages: 20_000_000 },
        1_000_000_000,
      ),
    ).toBe(true);
    expect(
      shouldFlagQueryShape(
        { calls: 1_000, totalPages: 19_999_999 },
        1_000_000_000,
      ),
    ).toBe(false);
  });

  it("requires both minPagesPerCall and minShareOfTotalPages below the 20M total override", () => {
    expect(
      shouldFlagQueryShape(
        {
          calls: 3,
          totalPages: 3 * EXPENSIVE_QUERY_THRESHOLDS.minPagesPerCall,
        },
        400_000,
      ),
    ).toBe(true);
    expect(
      shouldFlagQueryShape(
        {
          calls: 3,
          totalPages: 3 * EXPENSIVE_QUERY_THRESHOLDS.minPagesPerCall,
        },
        1_000_000,
      ),
    ).toBe(false);
  });
});

describe("sanitizeNormalizedQueryPrefix", () => {
  it("keeps normalized DML prefixes, strips comments, and scrubs residual quoted literals", () => {
    expect(
      sanitizeNormalizedQueryPrefix(
        `/* trace: secret-token-123 */\n  SELECT "id", "name"\n  -- comment secret\n  FROM "Product"\n  WHERE "name" = $1 AND "kind" = 'raw-literal' AND "tag" = $$dollar-secret$$`,
      ),
    ).toBe(
      `SELECT "id", "name" FROM "Product" WHERE "name" = $1 AND "kind" = $? AND "tag" = $?`,
    );
  });

  it("skips utility statements and insufficient-privilege placeholders", () => {
    for (const utility of [
      "SET application_name = 'secret-app'",
      "CREATE TABLE t AS SELECT 'secret'",
      "EXPLAIN ANALYZE SELECT * FROM t WHERE x = 'secret'",
      "COPY t TO STDOUT",
      "VACUUM ANALYZE t",
      "DO $$ BEGIN PERFORM 'secret'; END $$",
      "NOTIFY chan, 'secret'",
      "ALTER TABLE t ADD COLUMN c text DEFAULT 'secret'",
      "DROP TABLE t",
      "<insufficient privilege>",
    ]) {
      expect(sanitizeNormalizedQueryPrefix(utility)).toBeNull();
    }
  });

  it("skips self-inspection queries referencing pg_stat_statements", () => {
    expect(
      sanitizeNormalizedQueryPrefix(
        "WITH info AS (SELECT stats_reset FROM pg_stat_statements_info) SELECT * FROM pg_stat_statements(false)",
      ),
    ).toBeNull();
  });

  it("truncates long prefixes cleanly with an ellipsis", () => {
    const longQuery = `SELECT ${"a, ".repeat(100)}b FROM "Product"`;
    const prefix = sanitizeNormalizedQueryPrefix(longQuery, 40);
    expect(prefix).not.toBeNull();
    expect(prefix!.length).toBeLessThanOrEqual(40);
    expect(prefix!.endsWith("…")).toBe(true);
  });
});

describe("recordExpensiveQueryMetric", () => {
  it("writes the documented expensive_query Analytics Engine data point", () => {
    const writeDataPoint = vi.fn();
    recordExpensiveQueryMetric(
      {
        queryId: "-7744221100998877",
        role: "app_role",
        queryPrefix: 'SELECT count(*) FROM "Product" WHERE "deletedAt" IS NULL',
        release: "abc1234",
        statsSince: "2026-12-27T12:00:00.000Z",
        statsResetAt: "2026-12-27T07:00:00.000Z",
        calls: 2_000,
        pagesPerCall: 90_000,
        totalPages: 180_000_000,
        share: 0.45,
        meanExecTimeMs: 412.5678,
        sharedBlksRead: 12,
        windowTotalPages: 400_000_000,
        dealloc: 3,
      },
      { writeDataPoint },
    );
    expect(writeDataPoint).toHaveBeenCalledExactlyOnceWith({
      indexes: [TELEMETRY_EVENT_INDEX.expensiveQuery],
      blobs: [
        "-7744221100998877",
        "app_role",
        'SELECT count(*) FROM "Product" WHERE "deletedAt" IS NULL',
        "abc1234",
        "2026-12-27T12:00:00.000Z",
        "2026-12-27T07:00:00.000Z",
      ],
      doubles: [2_000, 90_000, 180_000_000, 0.45, 412.568, 12, 400_000_000, 3],
    });
  });

  it("no-ops when dataset is absent", () => {
    expect(() =>
      recordExpensiveQueryMetric(
        {
          queryId: "1",
          role: "postgres",
          queryPrefix: "SELECT $1",
          release: "unknown",
          statsSince: null,
          statsResetAt: null,
          calls: 3,
          pagesPerCall: 10_000,
          totalPages: 30_000,
          share: 0.5,
          meanExecTimeMs: 10,
          sharedBlksRead: 0,
          windowTotalPages: 60_000,
          dealloc: 0,
        },
        undefined,
      ),
    ).not.toThrow();
  });
});

describe("checkExpensiveQueries", () => {
  it("skips Phase 2 text lookup when Phase 1 returns no candidates", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] }) // set_config
      .mockResolvedValueOnce({ rows: [{ schemaName: "public" }] }) // pg_extension
      .mockResolvedValueOnce({
        rows: [
          {
            windowTotalPages: "50000",
            totalShapes: 12,
            statsResetAt: "2026-12-27T07:00:00.000Z",
            dealloc: "0",
            candidates: [],
          },
        ],
      });
    repositoryTransaction.mockImplementationOnce(async (_db, run) =>
      run({ execute }),
    );
    const { logger, warn } = makeTestLogger();
    const dataset = { writeDataPoint: vi.fn() };

    const result = await checkExpensiveQueries(fromPartial<Database>({}), {
      logger,
      dataset,
      release: "testsha",
    });

    expect(result).toEqual({
      status: "ok",
      release: "testsha",
      windowTotalPages: 50_000,
      totalShapes: 12,
      statsResetAt: "2026-12-27T07:00:00.000Z",
      dealloc: 0,
      skippedUtilityShapes: 0,
      flagged: [],
    });
    expect(execute).toHaveBeenCalledTimes(3);
    expect(warn).not.toHaveBeenCalled();
    expect(dataset.writeDataPoint).not.toHaveBeenCalled();
  });

  it("quietly skips on missing privilege or unloaded extension without logging warnings", async () => {
    for (const [code, reason] of [
      ["42501", "insufficient_privilege"],
      ["42883", "extension_missing"],
      ["42P01", "extension_missing"],
      ["55000", "extension_not_loaded"],
    ] as const) {
      repositoryTransaction.mockRejectedValueOnce(
        Object.assign(new Error("Failed query"), {
          cause: { code, message: "pg error" },
        }),
      );
      const { logger, warn } = makeTestLogger();
      const dataset = { writeDataPoint: vi.fn() };

      const result = await checkExpensiveQueries(fromPartial<Database>({}), {
        logger,
        dataset,
      });

      expect(result).toEqual({ status: "skipped", reason });
      expect(warn).not.toHaveBeenCalled();
      expect(dataset.writeDataPoint).not.toHaveBeenCalled();
    }
  });

  it("logs a warning and does not throw on statement_timeout or unexpected errors", async () => {
    repositoryTransaction.mockRejectedValueOnce(
      Object.assign(new Error("Failed query"), {
        cause: {
          code: "57014",
          message: "canceling statement due to statement timeout",
        },
      }),
    );
    const { logger, warn } = makeTestLogger();

    const result = await checkExpensiveQueries(fromPartial<Database>({}), {
      logger,
      dataset: undefined,
    });

    expect(result).toMatchObject({
      status: "failed",
      reason: "statement_timeout",
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "expensive_query_check_failed",
      expect.objectContaining({
        reason: "statement_timeout",
        pgCode: "57014",
      }),
    );
  });
});
