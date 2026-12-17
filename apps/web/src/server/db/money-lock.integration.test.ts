import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import {
  databaseForTransaction,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  acquireMoneyLock,
  acquireMoneyScope,
  MoneyLockUpgradeError,
  withMoneyLock,
  withMoneyScope,
} from "~/server/db/money-lock";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositorySavepoint,
} from "~/server/db/repository-access.boundary";
import { findPgError } from "~/server/errors/db-errors";

/**
 * The two-tier money lock on a real server: shared `cubby:money` admits
 * scoped writers on different records, while the same record or an exclusive
 * writer waits. Each probe runs on its own connection with a short lock wait.
 */
describe("two-tier money lock", () => {
  const ctx = withTestDb();

  const probe = (scopes: readonly string[] | "exclusive") =>
    withTransactionDatabase(ctx.db, async (tx) => {
      await repositoryQueries(tx).execute(
        sql`SET LOCAL lock_timeout = '100ms'`,
      );
      const done = () => Promise.resolve("acquired" as const);
      return scopes === "exclusive"
        ? withMoneyLock(tx, done)
        : withMoneyScope(tx, scopes, done);
    }).catch((error: unknown) => findPgError(error)?.code ?? error);

  it("admits scoped writers on other records and holds back the same record and exclusive writers", async () => {
    const seen = await withMoneyScope(
      ctx.db,
      ["vendor:synthetic-v", "product:synthetic-a"],
      async () => ({
        otherRecord: await probe(["product:synthetic-b"]),
        sameRecord: await probe(["product:synthetic-a", "product:synthetic-c"]),
        exclusive: await probe("exclusive"),
      }),
    );
    expect(seen).toEqual({
      otherRecord: "acquired",
      sameRecord: "55P03",
      exclusive: "55P03",
    });
  });

  it("holds every scoped writer back while an exclusive writer runs", async () => {
    const seen = await withMoneyLock(ctx.db, () =>
      probe(["product:synthetic-b"]),
    );
    expect(seen).toBe("55P03");
    expect(await probe("exclusive")).toBe("acquired");
  });

  it("transfers bare savepoint holds to the parent on release and drops them on rollback", async () => {
    await withTransaction(ctx.db, async (outer) => {
      const outerDb = databaseForTransaction(outer);
      // 1. Rolled-back savepoint releases its advisory lock immediately.
      await expect(
        withTransaction(outerDb, async (rolledBack) => {
          await acquireMoneyScope(rolledBack, ["product:synthetic-rb"]);
          expect(await probe(["product:synthetic-rb"])).toBe("55P03");
          throw new Error("rollback savepoint");
        }),
      ).rejects.toThrow("rollback savepoint");
      expect(await probe(["product:synthetic-rb"])).toBe("acquired");

      // 2. Released plain savepoint transfers lock ownership to outer until outer commits.
      await withTransaction(outerDb, async (released) => {
        await acquireMoneyScope(released, ["product:synthetic-kept"]);
      });
      expect(await probe(["product:synthetic-kept"])).toBe("55P03");
      expect(await probe("exclusive")).toBe("55P03");
      expect(await probe(["product:synthetic-other"])).toBe("acquired");
      await expect(
        acquireMoneyScope(outer, ["product:synthetic-other"]),
      ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
      await expect(acquireMoneyLock(outer)).rejects.toBeInstanceOf(
        MoneyLockUpgradeError,
      );
    });
    // Outer committed -> competing writers proceed immediately.
    expect(await probe(["product:synthetic-kept"])).toBe("acquired");
    expect(await probe("exclusive")).toBe("acquired");

    // 3. repositorySavepoint also promotes and outer rollback releases cleanly.
    await expect(
      withTransaction(ctx.db, async (outer) => {
        await repositorySavepoint(outer, async (inner) => {
          await acquireMoneyScope(inner, ["product:synthetic-sp"]);
        });
        expect(await probe(["product:synthetic-sp"])).toBe("55P03");
        await expect(
          acquireMoneyScope(outer, ["product:synthetic-sp2"]),
        ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
        throw new Error("abort outer");
      }),
    ).rejects.toThrow("abort outer");
    expect(await probe(["product:synthetic-sp"])).toBe("acquired");
  });

  it("promotes native outer.transaction savepoints, rejects concurrent bare scope races, and keeps repositorySavepoint separate from afterCommit", async () => {
    // 1. Native outer.transaction savepoint promotes on release and drops on rollback.
    await withTransaction(ctx.db, async (outer) => {
      await expect(
        outer.transaction(async (rolledBack) => {
          await acquireMoneyScope(rolledBack, ["product:native-rb"]);
          expect(await probe(["product:native-rb"])).toBe("55P03");
          throw new Error("rollback native savepoint");
        }),
      ).rejects.toThrow("rollback native savepoint");
      expect(await probe(["product:native-rb"])).toBe("acquired");

      await outer.transaction(async (child) => {
        await acquireMoneyScope(child, ["product:native-kept"]);
      });
      expect(await probe(["product:native-kept"])).toBe("55P03");
      await expect(acquireMoneyLock(outer)).rejects.toBeInstanceOf(
        MoneyLockUpgradeError,
      );
      await expect(
        acquireMoneyScope(outer, ["product:native-other"]),
      ).rejects.toBeInstanceOf(MoneyLockUpgradeError);
    });
    expect(await probe(["product:native-kept"])).toBe("acquired");

    // 2. Concurrent bare acquires on one transaction reserve synchronously so upgrades refuse instead of racing.
    await withTransaction(ctx.db, async (outer) => {
      const results = await Promise.allSettled([
        acquireMoneyScope(outer, ["product:race-b"]),
        acquireMoneyScope(outer, ["product:race-a"]),
      ]);
      expect(results[0]?.status).toBe("fulfilled");
      expect(results[1]).toMatchObject({
        status: "rejected",
        reason: expect.any(MoneyLockUpgradeError),
      });
      // Compatible concurrent join awaits in-flight lock acquisition cleanly.
      await acquireMoneyScope(outer, ["product:race-b"]);
    });

    // 3. repositorySavepoint must NEVER invoke repositoryAfterCommit before commit/rollback.
    let ran = false;
    await expect(
      withTransaction(ctx.db, async (outer) => {
        await repositorySavepoint(outer, async (child) => {
          await repositoryAfterCommit(child, async () => {
            ran = true;
          });
        });
      }),
    ).rejects.toThrow(
      "After-commit work requires a transaction opened with withTransaction",
    );
    expect(ran).toBe(false);

    // 4. Calling acquireMoneyLock(outer) while a child savepoint is active binds
    //    the hold to the child savepoint: if the child rolls back, outer must NOT
    //    claim the lock PostgreSQL released!
    await withTransaction(ctx.db, async (outer) => {
      await expect(
        outer.transaction(async () => {
          await acquireMoneyLock(outer);
          expect(await probe("exclusive")).toBe("55P03");
          throw new Error("rollback outer-acquired child savepoint");
        }),
      ).rejects.toThrow("rollback outer-acquired child savepoint");
      // PostgreSQL released the lock on ROLLBACK TO SAVEPOINT -> probe succeeds!
      expect(await probe("exclusive")).toBe("acquired");
      // Calling acquireMoneyLock(outer) now must genuinely re-acquire in Postgres!
      await acquireMoneyLock(outer);
      expect(await probe("exclusive")).toBe("55P03");
    });
    expect(await probe("exclusive")).toBe("acquired");

    // 5. Calling outer.transaction() from inside an active child savepoint that
    //    holds a shared scope must parent the new savepoint under the active child
    //    so exclusive acquisition inside it refuses with MoneyLockUpgradeError!
    await withTransaction(ctx.db, async (outer) => {
      await outer.transaction(async (child1) => {
        await acquireMoneyScope(child1, ["product:nested-child"]);
        await outer.transaction(async (child2) => {
          await expect(acquireMoneyLock(child2)).rejects.toBeInstanceOf(
            MoneyLockUpgradeError,
          );
        });
      });
    });

    // 6. Queueing acquireMoneyLock(outer) synchronously after outer.transaction()
    //    starts (after SAVEPOINT is queued, before child callback runs) binds to
    //    that savepoint so rolling it back never leaves outer claiming the lock!
    await withTransaction(ctx.db, async (outer) => {
      const sp = outer
        .transaction(async () => {
          throw new Error("rollback queued savepoint");
        })
        .catch(() => "rolled-back" as const);
      const queuedLock = acquireMoneyLock(outer).catch(() => "failed" as const);
      expect(await sp).toBe("rolled-back");
      await queuedLock;
      expect(await probe("exclusive")).toBe("acquired");
    });
  });
});
