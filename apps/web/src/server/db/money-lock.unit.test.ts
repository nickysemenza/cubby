import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";

import { createDatabase, type DatabaseRuntime } from "./database-runtime";
import { databaseForTransaction, withTransaction } from "./helpers/core";
import {
  acquireMoneyLock,
  acquireMoneyScope,
  moneyScopeKeys,
  MoneyLockUpgradeError,
  withEntityWrite,
  withMoneyLock,
  withMoneyScope,
} from "./money-lock";
import {
  repositoryHouseholdWriteDatabase,
  repositorySavepoint,
} from "./repository-access.boundary";

const dialect = new PgDialect();

/**
 * A recording stand-in for the node-postgres Drizzle client: every
 * `transaction` opens a child client (a savepoint when nested), and every
 * statement is rendered so a test can read the lock SQL and its parameters.
 */
function recordingDatabase() {
  const statements: { sql: string; params: unknown[] }[] = [];
  const client = (transaction: boolean): object => ({
    ...(transaction ? { rollback: () => undefined } : {}),
    execute: async (query: SQL) => {
      statements.push(dialect.sqlToQuery(query));
      return { rows: [] };
    },
    transaction: async <T>(run: (tx: object) => Promise<T>) =>
      run(client(true)),
  });
  const pool = client(false);
  // SAFETY: the stand-in implements every client member these paths call.
  const runtime = {
    client: pool,
    withConnection: (fn: (c: object) => unknown) => fn(pool),
  } as unknown as DatabaseRuntime;
  const db = createDatabase(() => runtime);
  const locks = () =>
    statements.filter((statement) => statement.sql.includes("advisory"));
  return { db, statements, locks };
}

const EXCLUSIVE = "SELECT pg_advisory_xact_lock(hashtext($1))";

describe("moneyScopeKeys", () => {
  it("deduplicates and sorts keys in code-unit order", () => {
    expect(
      moneyScopeKeys([
        "purchase:b",
        "account:z",
        "purchase:b",
        "product:a",
        "email:c",
      ]),
    ).toEqual(["account:z", "email:c", "product:a", "purchase:b"]);
  });

  it("rejects a key that does not name kind:id", () => {
    expect(() => moneyScopeKeys(["cubby:money", "no-kind"])).toThrow(
      "is not kind:id",
    );
    expect(() => moneyScopeKeys(["product:"])).toThrow("is not kind:id");
  });
});

describe("withMoneyScope", () => {
  it("takes shared cubby:money, then the sorted scope keys, in one statement", async () => {
    const { db, locks } = recordingDatabase();
    await withMoneyScope(db, ["vendor:v1", "product:p1", "vendor:v1"], () =>
      Promise.resolve(),
    );
    expect(locks()).toHaveLength(1);
    const [statement] = locks();
    expect(statement!.sql).toContain("pg_advisory_xact_lock_shared");
    expect(statement!.sql).toContain("WITH ORDINALITY");
    expect(statement!.params).toEqual([
      "cubby:money",
      "product:p1",
      "vendor:v1",
    ]);
  });

  it("takes only shared cubby:money when it names no scope", async () => {
    const { db, locks } = recordingDatabase();
    await withMoneyScope(db, [], () => Promise.resolve());
    expect(locks()).toEqual([
      {
        sql: "SELECT pg_advisory_xact_lock_shared(hashtext($1))",
        params: ["cubby:money"],
      },
    ]);
  });

  it("joins a caller holding a superset of its scopes without locking again", async () => {
    const { db, locks } = recordingDatabase();
    await withMoneyScope(db, ["product:p1", "vendor:v1"], (tx) =>
      withMoneyScope(tx, ["product:p1"], async (inner) => {
        expect(inner).toBe(tx);
      }),
    );
    expect(locks()).toHaveLength(1);
  });

  it("refuses to add a scope beneath held scopes", async () => {
    const { db } = recordingDatabase();
    await expect(
      withMoneyScope(db, ["product:p1"], (tx) =>
        withMoneyScope(tx, ["product:p2"], () => Promise.resolve()),
      ),
    ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
  });

  it("joins a caller holding exclusive cubby:money", async () => {
    const { db, locks } = recordingDatabase();
    await withMoneyLock(db, (tx) =>
      withMoneyScope(tx, ["purchase:a"], () => Promise.resolve()),
    );
    expect(locks()).toEqual([{ sql: EXCLUSIVE, params: ["cubby:money"] }]);
  });

  it("hands shared scopes from a released savepoint to its parent, blocking upgrades and sibling scopes", async () => {
    const { db, locks } = recordingDatabase();
    await withTransaction(db, async (tx) => {
      const handle = databaseForTransaction(tx);
      await withMoneyScope(handle, ["product:p1"], () => Promise.resolve());
      // Subset joins without re-locking.
      await withMoneyScope(handle, ["product:p1"], () => Promise.resolve());
      // Disjoint sibling scope or exclusive upgrade refuses instead of risking deadlock.
      await expect(
        withMoneyScope(handle, ["product:p2"], () => Promise.resolve()),
      ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
      await expect(
        withMoneyLock(handle, () => Promise.resolve()),
      ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
    });
    expect(locks().map((lock) => lock.params)).toEqual([
      ["cubby:money", "product:p1"],
    ]);
  });
});

describe("exclusive money lock", () => {
  it("refuses to upgrade a shared money scope", async () => {
    const { db } = recordingDatabase();
    await expect(
      withMoneyScope(db, ["purchase:a"], (tx) =>
        withMoneyLock(tx, () => Promise.resolve()),
      ),
    ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
    await expect(
      withMoneyScope(db, ["purchase:a"], (tx) =>
        withTransaction(tx, (native) => acquireMoneyLock(native)),
      ),
    ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
    await expect(
      withMoneyScope(db, ["purchase:a"], (tx) =>
        repositoryHouseholdWriteDatabase(tx, () => Promise.resolve()),
      ),
    ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
  });

  it("joins nested exclusive holders on raw transactions and handles", async () => {
    const { db, locks } = recordingDatabase();
    await withMoneyLock(db, (tx) =>
      withTransaction(tx, async (native) => {
        await acquireMoneyLock(native);
        await acquireMoneyScope(native, ["product:p1"]);
        await withMoneyLock(tx, () => Promise.resolve());
      }),
    );
    expect(locks()).toEqual([{ sql: EXCLUSIVE, params: ["cubby:money"] }]);
  });

  it("hands an exclusive lock from a released savepoint to its parent", async () => {
    const { db, locks } = recordingDatabase();
    await withTransaction(db, async (tx) => {
      const handle = databaseForTransaction(tx);
      await withMoneyLock(handle, () => Promise.resolve());
      await withMoneyLock(handle, () => Promise.resolve());
      await withMoneyScope(handle, ["purchase:a"], () => Promise.resolve());
    });
    expect(locks()).toEqual([{ sql: EXCLUSIVE, params: ["cubby:money"] }]);
  });

  it("refuses a new scope after successful plain savepoint release", async () => {
    const { db, locks } = recordingDatabase();
    await withTransaction(db, async (parent) => {
      await withTransaction(databaseForTransaction(parent), async (child) =>
        acquireMoneyScope(child, ["product:a"]),
      );
      await expect(
        acquireMoneyScope(parent, ["product:b"]),
      ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
      await expect(acquireMoneyLock(parent)).rejects.toBeInstanceOf(
        MoneyLockUpgradeError,
      );
      // Same/subset scope still joins without issuing new lock SQL.
      await acquireMoneyScope(parent, ["product:a"]);
    });
    expect(locks().map((lock) => lock.params)).toEqual([
      ["cubby:money", "product:a"],
    ]);
  });

  it("promotes bare holds across repositorySavepoint and three nesting levels", async () => {
    const { db, locks } = recordingDatabase();
    await withTransaction(db, async (outer) => {
      await withTransaction(databaseForTransaction(outer), async (mid) => {
        await repositorySavepoint(mid, async (inner) => {
          await acquireMoneyScope(inner, ["product:a", "product:b"]);
        });
        await acquireMoneyScope(mid, ["product:a"]);
        await expect(
          acquireMoneyScope(mid, ["product:c"]),
        ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
      });
      await expect(
        acquireMoneyScope(outer, ["product:c"]),
      ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
    });
    expect(locks().map((lock) => lock.params)).toEqual([
      ["cubby:money", "product:a", "product:b"],
    ]);
  });

  it("discards descendant holds when an intermediate savepoint rolls back", async () => {
    const { db, locks } = recordingDatabase();
    await withTransaction(db, async (outer) => {
      await expect(
        withTransaction(databaseForTransaction(outer), async (mid) => {
          await withTransaction(databaseForTransaction(mid), async (inner) => {
            await acquireMoneyScope(inner, ["product:a"]);
          });
          throw new Error("rollback intermediate savepoint");
        }),
      ).rejects.toThrow("rollback intermediate savepoint");
      // Rolled-back child lock was released by Postgres, so outer can take a disjoint scope.
      await acquireMoneyScope(outer, ["product:b"]);
    });
    expect(locks().map((lock) => lock.params)).toEqual([
      ["cubby:money", "product:a"],
      ["cubby:money", "product:b"],
    ]);
  });

  it("promotes an empty shared hold and refuses shared-to-exclusive or scope expansion before SQL", async () => {
    const { db, locks } = recordingDatabase();
    await withTransaction(db, async (outer) => {
      await withTransaction(databaseForTransaction(outer), async (child) => {
        await acquireMoneyScope(child, []);
      });
      await expect(acquireMoneyLock(outer)).rejects.toBeInstanceOf(
        MoneyLockUpgradeError,
      );
      await expect(
        acquireMoneyScope(outer, ["product:a"]),
      ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
    });
    expect(locks()).toEqual([
      {
        sql: "SELECT pg_advisory_xact_lock_shared(hashtext($1))",
        params: ["cubby:money"],
      },
    ]);
  });

  it("does not leak holds across sequential transactions on the same pool client", async () => {
    const { db, locks } = recordingDatabase();
    await expect(
      withTransaction(db, async (tx) => {
        await acquireMoneyScope(tx, ["product:a"]);
        throw new Error("abort outer");
      }),
    ).rejects.toThrow("abort outer");
    await withTransaction(db, async (tx) => {
      await acquireMoneyLock(tx);
    });
    expect(locks().map((lock) => lock.params)).toEqual([
      ["cubby:money", "product:a"],
      ["cubby:money"],
    ]);
  });
});

describe("withEntityWrite", () => {
  it("scopes a money write that names its records and locks the rest exclusively", async () => {
    const scoped = recordingDatabase();
    await withEntityWrite(scoped.db, "purchase", () => Promise.resolve(), [
      "purchase:a",
    ]);
    expect(scoped.locks()[0]!.params).toEqual(["cubby:money", "purchase:a"]);

    const exclusive = recordingDatabase();
    await withEntityWrite(exclusive.db, "purchase", () => Promise.resolve());
    expect(exclusive.locks()).toEqual([
      { sql: EXCLUSIVE, params: ["cubby:money"] },
    ]);

    const plain = recordingDatabase();
    await withEntityWrite(plain.db, "product", () => Promise.resolve(), [
      "product:p1",
    ]);
    expect(plain.locks()).toEqual([]);
  });
});
