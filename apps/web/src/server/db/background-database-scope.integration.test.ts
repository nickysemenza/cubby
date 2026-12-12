import { sql } from "drizzle-orm";
import { createPostgresPool } from "tooling/db/postgres-pool";
import { withTestDb } from "tooling/test/test-setup";
import { expect, it } from "vite-plus/test";
import { z } from "zod";

import { afterResponse } from "~/server/cf-env";
import { type Database, db, withInvocationDb } from "~/server/db";
import { resolveDatabaseRuntime } from "~/server/db/database-runtime";
import { withDatabaseOperationMetrics } from "~/server/db/db-observability";
import { tracePool } from "~/server/db/db-pg-tracing";
import {
  getDb,
  runAfterCommit,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  withOperationReadBudget,
  withoutInteractiveReadBudget,
} from "~/server/db/interactive-read-budget";
import { systemPrincipal } from "~/server/http/authenticate";
import { requireActor } from "~/server/http/request-context";
import { executeOperation } from "~/server/operation-runtime/operation.server";
import { createTestRequestContext } from "~/server/testing/request-context";

const ctx = withTestDb();
const backendRow = z.object({ pid: z.number().int() });

// Independent maintenance transactions share an invocation, never a commit.
// One committing while another awaits work must not commit the latter's rows.
it("isolates concurrent background transactions and their after-commit effects", async () => {
  await getDb(ctx.db).execute(sql`CREATE TABLE synthetic_background_scope (
    name text PRIMARY KEY
  )`);
  const firstWritten = Promise.withResolvers<void>();
  const secondFinished = Promise.withResolvers<void>();
  const published: string[] = [];
  const backendIds: number[] = [];

  await withInvocationDb(ctx.databaseUrl, async () => {
    const first = withTransactionDatabase(db, async (transactionDb) => {
      const backend = await getDb(transactionDb).execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      backendIds.push(backendRow.parse(backend.rows[0]).pid);
      await getDb(transactionDb).execute(
        sql`INSERT INTO synthetic_background_scope VALUES ('rolled-back')`,
      );
      await runAfterCommit(transactionDb, async () => {
        published.push("rolled-back");
      });
      firstWritten.resolve();
      await secondFinished.promise;
      throw new Error("Synthetic transaction rollback");
    });
    // Attach rejection handling before releasing either transaction barrier.
    const firstOutcome = first.catch((error: unknown) => error);
    await firstWritten.promise;
    try {
      await withTransactionDatabase(db, async (transactionDb) => {
        const backend = await getDb(transactionDb).execute<{ pid: number }>(
          sql`SELECT pg_backend_pid() AS pid`,
        );
        backendIds.push(backendRow.parse(backend.rows[0]).pid);
        await getDb(transactionDb).execute(
          sql`INSERT INTO synthetic_background_scope VALUES ('kept-row')`,
        );
        await runAfterCommit(transactionDb, async () => {
          published.push("committed");
        });
      });
    } finally {
      secondFinished.resolve();
    }
    expect(await firstOutcome).toEqual(
      new Error("Synthetic transaction rollback"),
    );
  });

  const rows = await getDb(ctx.db).execute<{ name: string }>(
    sql`SELECT name FROM synthetic_background_scope ORDER BY name`,
  );
  expect(rows.rows.map((row) => row.name)).toEqual(["kept-row"]);
  expect(published).toEqual(["committed"]);
  // Client shutdown precedes PostgreSQL removing its backend from the activity view.
  // One second is below the pool's ten-second idle timeout, so a missing close still fails.
  await expect
    .poll(
      async () => {
        const remaining = await getDb(ctx.db).execute<{ pid: number }>(
          sql`SELECT pid FROM pg_stat_activity WHERE pid IN (${sql.join(
            backendIds.map((pid) => sql`${pid}`),
            sql`, `,
          )})`,
        );
        return remaining.rows;
      },
      { timeout: 1000 },
    )
    .toEqual([]);
});

// A rejected task must release its database resources before its caller retries.
it("closes background database connections when the invocation throws", async () => {
  let backendId: number | undefined;
  await expect(
    withInvocationDb(ctx.databaseUrl, async () => {
      const result = await getDb(db).execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );
      backendId = backendRow.parse(result.rows[0]).pid;
      throw new Error("Synthetic invocation failure");
    }),
  ).rejects.toThrow("Synthetic invocation failure");
  await expect
    .poll(
      async () => {
        const remaining = await getDb(ctx.db).execute<{ pid: number }>(
          sql`SELECT pid FROM pg_stat_activity WHERE pid = ${backendId}`,
        );
        return remaining.rows;
      },
      { timeout: 1000 },
    )
    .toEqual([]);
});

// A continuation inherits its AsyncLocalStorage scope, but not a new lifetime.
// It must not open an unowned pool after the invocation has already closed.
it("refuses database work inherited from a completed background scope", async () => {
  const resume = Promise.withResolvers<void>();
  const late = Promise.withResolvers<unknown>();
  await withInvocationDb(ctx.databaseUrl, async () => {
    void resume.promise
      .then(async () => {
        const runtime = resolveDatabaseRuntime(db);
        try {
          return await runtime.client.execute(sql`SELECT 1`);
        } finally {
          // Contain an unexpectedly opened pool if the lifetime guard fails.
          await runtime.close?.();
        }
      })
      .then(late.resolve, late.reject);
  });
  const outcome = late.promise.catch((error: unknown) => error);
  resume.resolve();
  expect(await outcome).toEqual(
    new Error("Database invocation scope has completed"),
  );
});

it("returns PostgreSQL's statement timeout to an interactive caller and keeps background work unbounded", async () => {
  const setting = async (database: Database) => {
    const result = await getDb(database).execute<{ ms: string }>(
      sql`SELECT setting AS ms FROM pg_settings WHERE name = 'statement_timeout'`,
    );
    return result.rows[0]?.ms;
  };
  const baseline = await setting(ctx.db);
  const actor = requireActor(
    createTestRequestContext(ctx.db, { auth: { userId: ctx.actor.userId } }),
  );
  const request = {
    headers: new Headers(),
    signal: new AbortController().signal,
    principal: systemPrincipal(actor, { channel: "browser" }),
  };
  const operation = {
    operation: { id: "test.read-timeout", kind: "query" },
    type: "query",
    input: null,
    inputSchema: z.null(),
    outputSchema: z.string().optional(),
    request,
  } as const;
  const browser = await executeOperation({
    ...operation,
    run: async ({ db: handle }) => {
      expect(await setting(handle)).toBe("30000");
      expect(await withInvocationDb(ctx.databaseUrl, () => setting(db))).toBe(
        baseline,
      );
      await afterResponse(async () => {
        expect(await setting(handle)).toBe(baseline);
      });
      return withTransactionDatabase(handle, async (tx) => {
        await getDb(tx).execute(sql`SAVEPOINT fixture`);
        expect(await setting(tx)).toBe("30000");
        await withoutInteractiveReadBudget(() =>
          getDb(tx).execute(sql`ROLLBACK TO SAVEPOINT fixture`),
        );
        return setting(tx);
      });
    },
  });
  expect(browser).toMatchObject({ ok: true, data: "30000" });
  const mcp = await executeOperation({
    ...operation,
    request: {
      ...request,
      principal: systemPrincipal(actor, {
        channel: "mcp",
        budget: { ms: { read: 1250, modelRead: 1250, write: 1250 } },
      }),
    },
    run: async ({ db: handle }) => {
      await getDb(handle).execute(sql`SELECT pg_sleep(${2})`);
      return "completed";
    },
  });
  expect(mcp).toMatchObject({
    ok: false,
    error: {
      code: "SERVICE_UNAVAILABLE",
      reason: "DATABASE_STATEMENT_TIMEOUT",
      message: "SQLSTATE 57014: canceling statement due to statement timeout",
      diagnostics: {
        causes: expect.arrayContaining([
          expect.objectContaining({
            code: "57014",
            message: "canceling statement due to statement timeout",
          }),
        ]),
      },
    },
  });
  expect(await setting(ctx.db)).toBe(baseline);

  for (const role of ["strong", "bounded-stale"] as const) {
    const capped = tracePool(
      createPostgresPool({
        connectionString: ctx.databaseUrl,
        options: "-c statement_timeout=30000",
        max: 1,
      }),
      role,
      30_000,
    );
    try {
      const read = () =>
        capped.query<{ autocommit: boolean }>(
          "SELECT transaction_timestamp() = statement_timestamp() AS autocommit",
        );
      await withDatabaseOperationMetrics(async (metrics) => {
        const ordinary = await withOperationReadBudget(true, undefined, read);
        expect(ordinary.rows).toEqual([{ autocommit: true }]);
        expect(metrics.queryCount).toBe(1);
      });
      await withDatabaseOperationMetrics(async (metrics) => {
        const shorter = await withOperationReadBudget(true, 2_000, read);
        expect(shorter.rows).toEqual([{ autocommit: true }]);
        expect(metrics.queryCount).toBe(1);
      });
      await expect(
        withOperationReadBudget(true, 1_100, () =>
          capped.query("SELECT pg_sleep(1)"),
        ),
      ).rejects.toMatchObject({ code: "57014" });
      const reused = await withOperationReadBudget(true, undefined, read);
      expect(reused.rows).toEqual([{ autocommit: true }]);
    } finally {
      await capped.end();
    }
  }
});
