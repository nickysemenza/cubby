import { fromPartial } from "@total-typescript/shoehorn";
import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import type { Database } from "~/server/db/database";
import {
  createDatabase,
  type DatabaseClient,
} from "~/server/db/database-runtime";
import { repositoryQueries } from "~/server/db/repository-access.boundary";

import { runBoundedDiagnosticRead } from "./work-diagnostic-facts";

const dialect = new PgDialect();

describe("Bounded work diagnostics", () => {
  it("restores the outer timeout on successful release and rolls back a timed-out savepoint", async () => {
    let timeout = "19s";
    let aborted = false;
    const actions: string[] = [];
    const client = fromPartial<DatabaseClient & { rollback: () => void }>({
      rollback: () => {},
      execute: async (query: SQL) => {
        if (aborted) throw new Error("Transaction is aborted");
        const statement = dialect.sqlToQuery(query);
        if (statement.sql.includes("current_setting"))
          return { rows: [{ timeout }] };
        if (statement.sql.includes("set_config")) {
          timeout = String(statement.params[0]);
          actions.push(`timeout ${timeout}`);
        }
        if (statement.sql.includes("simulate_timeout")) {
          aborted = true;
          throw Object.assign(
            new Error("canceling statement due to statement timeout"),
            { code: "57014" },
          );
        }
        return { rows: [] };
      },
      transaction: async (fn: (tx: DatabaseClient) => Promise<unknown>) => {
        const priorTimeout = timeout;
        actions.push("savepoint");
        try {
          const result = await fn(client);
          if (aborted) throw new Error("Cannot release an aborted savepoint");
          actions.push("release");
          return result;
        } catch (error) {
          actions.push("rollback");
          timeout = priorTimeout;
          aborted = false;
          throw error;
        }
      },
    });
    const db = createDatabase(() => ({
      client,
      withConnection: (fn) => fn(client),
    }));
    const read = async (_tx: Database) => {
      expect(timeout).toBe("1000");
      return 7;
    };
    await expect(runBoundedDiagnosticRead(db, 1_000, read)).resolves.toEqual({
      timedOut: false,
      value: 7,
    });
    expect(timeout).toBe("19s");

    const fail = (tx: Database) =>
      repositoryQueries(tx).execute(sql`SELECT simulate_timeout`);
    await expect(runBoundedDiagnosticRead(db, 2_000, fail)).resolves.toEqual({
      timedOut: true,
    });
    expect(timeout).toBe("19s");
    await expect(repositoryQueries(db).execute(sql`SELECT 1`)).resolves.toEqual(
      { rows: [] },
    );
    expect(actions).toEqual([
      "savepoint",
      "timeout 1000",
      "timeout 19s",
      "release",
      "savepoint",
      "timeout 2000",
      "rollback",
    ]);
  });
});
