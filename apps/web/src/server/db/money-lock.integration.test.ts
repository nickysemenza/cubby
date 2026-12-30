import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { sleep } from "~/lib/retry";
import {
  databaseForTransaction,
  withTransaction,
  withTransactionDatabase,
} from "~/server/db/helpers/core";
import {
  acquireMoneyLock,
  acquireMoneyScope,
  hasExclusiveMoneyLock,
  moneyLockCoversScopes,
  MoneyLockUpgradeError,
  withMoneyLock,
  withMoneyScope,
} from "~/server/db/money-lock";
import {
  repositoryAfterCommit,
  repositoryQueries,
  repositorySavepoint,
} from "~/server/db/repository-access.boundary";
import { withRequestDb } from "~/server/db/request-scope";
import {
  findPgError,
  translateDatabaseWriteFailure,
  withDatabaseWriteOutcome,
} from "~/server/errors/db-errors";
import {
  setLogObserver,
  withLogContext,
  type ObservedLogEntry,
} from "~/server/observability/log";

import * as moneyLockState from "./money-lock-state";

/**
 * The two-tier money lock on a real server: shared `cubby:money` admits
 * scoped writers on different records, while the same record or an exclusive
 * writer waits. Each probe runs on its own connection with a short lock wait.
 */
describe("two-tier money lock", () => {
  const ctx = withTestDb();

  it("bounds only the HTTP money lock wait and reports a retryable refusal", async ({
    onTestFinished,
  }) => {
    const cap = vi
      .spyOn(moneyLockState, "MONEY_LOCK_WAIT_MS", "get")
      .mockReturnValue(150);
    onTestFinished(() => cap.mockRestore());
    const http = (run: () => Promise<void>) =>
      withRequestDb({ strong: "unused", boundedStale: "unused" }, async () => {
        await run();
        return new Response(null);
      });
    const keys = ["product:synthetic-wait"];
    let outside: Promise<string> | undefined;
    await withMoneyScope(ctx.db, keys, async () => {
      const started = Promise.withResolvers<void>();
      outside = withTransaction(ctx.db, async (tx) => {
        started.resolve();
        await acquireMoneyScope(tx, keys);
        return "held";
      }).catch((error: unknown) => findPgError(error)?.code ?? "failed");
      await Promise.race([started.promise, outside]);
      await http(async () => {
        await withDatabaseWriteOutcome(async () => {
          let start = 0;
          const error = await withTransaction(ctx.db, async (tx) => {
            // Guard against an unbounded wait when the cap regresses.
            await tx.execute(sql`SET LOCAL statement_timeout = '3s'`);
            start = performance.now();
            await acquireMoneyScope(tx, keys);
          }).catch((cause: unknown) => cause);
          const elapsed = performance.now() - start;
          expect(findPgError(error)?.code).toBe("55P03");
          expect(translateDatabaseWriteFailure(error)).toMatchObject({
            reason: "DATABASE_WRITE_BUSY",
          });
          expect(elapsed).toBeGreaterThan(120);
          expect(elapsed).toBeLessThan(2500);
        });
      });
    });
    expect(await outside).toBe("held");
    await http(async () => {
      await withMoneyLock(ctx.db, async (tx) => {
        expect(
          await repositoryQueries(tx).execute(
            sql`SHOW lock_timeout`,
            "objects",
          ),
        ).toEqual([{ lock_timeout: "0" }]);
      });
    });
    await http(async () => {
      await withTransaction(ctx.db, async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '75ms'`);
        await acquireMoneyLock(tx);
        expect(await tx.execute(sql`SHOW lock_timeout`, "objects")).toEqual([
          { lock_timeout: "75ms" },
        ]);
      });
    });
  });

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
    });

    // Compatible concurrent join awaits in-flight lock acquisition cleanly.
    const joinBlockerHeld = Promise.withResolvers<void>();
    const releaseJoinBlocker = Promise.withResolvers<void>();
    const joinBlocker = withMoneyScope(
      ctx.db,
      ["product:race-join"],
      async () => {
        joinBlockerHeld.resolve();
        await releaseJoinBlocker.promise;
      },
    );
    await joinBlockerHeld.promise;
    await withTransaction(ctx.db, async (outer) => {
      let firstSettled = false;
      let secondSettled = false;
      const first = acquireMoneyScope(outer, ["product:race-join"]).then(() => {
        firstSettled = true;
      });
      const second = acquireMoneyScope(outer, ["product:race-join"]).then(
        () => {
          secondSettled = true;
        },
      );
      await sleep(40);
      expect(firstSettled).toBe(false);
      expect(secondSettled).toBe(false);
      releaseJoinBlocker.resolve();
      await Promise.all([first, second]);
    });
    await joinBlocker;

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
    //    (with a distinct savepoint name sp2) so exclusive acquisition refuses
    //    AND rolling back inner then outer cleanly drops the outer child's lock!
    await withTransaction(ctx.db, async (outer) => {
      await expect(
        outer.transaction(async (child1) => {
          await acquireMoneyScope(child1, ["product:nested-child"]);
          expect(await probe(["product:nested-child"])).toBe("55P03");
          await expect(
            outer.transaction(async (child2) => {
              await expect(acquireMoneyLock(child2)).rejects.toBeInstanceOf(
                MoneyLockUpgradeError,
              );
              throw new Error("rollback inner sp2");
            }),
          ).rejects.toThrow("rollback inner sp2");
          // child1 still holds its lock after inner sp2 rolled back.
          expect(await probe(["product:nested-child"])).toBe("55P03");
          throw new Error("rollback outer sp1");
        }),
      ).rejects.toThrow("rollback outer sp1");
      // Rolling back sp1 genuinely released child1's lock (did not target inner sp1)!
      expect(await probe(["product:nested-child"])).toBe("acquired");
      // Outer must NOT think it holds child1's lock: exclusive acquire succeeds!
      await acquireMoneyLock(outer);
      expect(await probe("exclusive")).toBe("55P03");
    });

    // 6. Queueing acquireMoneyLock(outer) synchronously after outer.transaction()
    //    starts (after SAVEPOINT is queued, before child callback runs) binds to
    //    that savepoint so rolling it back never leaves outer claiming the lock!
    await withTransaction(ctx.db, async (outer) => {
      const sp = outer.transaction(async () => {
        throw new Error("rollback queued savepoint");
      });
      let spError: unknown;
      const spSettled = sp.then(
        () => undefined,
        (error: unknown) => {
          spError = error;
        },
      );
      const queuedLock = acquireMoneyLock(outer);
      await spSettled;
      expect(spError).toBeInstanceOf(Error);
      expect(spError).toMatchObject({ message: "rollback queued savepoint" });
      await queuedLock;
      expect(await probe("exclusive")).toBe("acquired");
      // Reacquiring through outer must actually execute SQL in Postgres (not hit stale cache)!
      await acquireMoneyLock(outer);
      expect(await probe("exclusive")).toBe("55P03");
    });

    // 7. Nested withTransaction(outerDb) inside an active child savepoint must NOT
    //    double-promote onto outer when child rolls back!
    await withTransaction(ctx.db, async (outer) => {
      const outerDb = databaseForTransaction(outer);
      await expect(
        withTransaction(outerDb, async () => {
          await withTransaction(outerDb, async (grandchild) => {
            await acquireMoneyLock(grandchild);
            expect(await probe("exclusive")).toBe("55P03");
          });
          throw new Error("rollback parent savepoint");
        }),
      ).rejects.toThrow("rollback parent savepoint");
      expect(await probe("exclusive")).toBe("acquired");
      // Outer must genuinely reacquire in Postgres!
      await acquireMoneyLock(outer);
      expect(await probe("exclusive")).toBe("55P03");
    });
  });

  it("reports scope coverage accurately for exclusive and shared holds", async () => {
    expect(hasExclusiveMoneyLock(ctx.db)).toBe(false);
    expect(moneyLockCoversScopes(ctx.db, ["expense:synthetic-1"])).toBe(false);

    await withMoneyScope(
      ctx.db,
      ["expense:synthetic-1", "purchase:synthetic-2"],
      async (tx) => {
        expect(hasExclusiveMoneyLock(tx)).toBe(false);
        expect(moneyLockCoversScopes(tx, ["expense:synthetic-1"])).toBe(true);
        expect(
          moneyLockCoversScopes(tx, [
            "expense:synthetic-1",
            "purchase:synthetic-2",
          ]),
        ).toBe(true);
        expect(
          moneyLockCoversScopes(tx, [
            "expense:synthetic-1",
            "product:synthetic-3",
          ]),
        ).toBe(false);
      },
    );

    await withMoneyLock(ctx.db, async (tx) => {
      expect(hasExclusiveMoneyLock(tx)).toBe(true);
      expect(
        moneyLockCoversScopes(tx, [
          "expense:synthetic-1",
          "product:synthetic-3",
        ]),
      ).toBe(true);
    });
  });

  it("emits a structured slow-lock warning only when wait >= 100ms or hold >= 250ms without leaking log context", async ({
    onTestFinished,
  }) => {
    const entries: ObservedLogEntry[] = [];
    setLogObserver((entry) => {
      if (entry.scope === "money-lock") entries.push(entry);
    });
    onTestFinished(() => setLogObserver(null));

    // Fast acquisition and release emits nothing.
    await withLogContext(
      {
        userId: "usr_synthetic_secret",
        sessionId: "sess_synthetic_secret",
        runId: "run_synthetic_secret",
      },
      () =>
        withMoneyScope(
          ctx.db,
          ["product:synthetic-fast"],
          async () => undefined,
          { label: "synthetic.fast" },
        ),
    );
    expect(entries).toHaveLength(0);

    // Slow hold (>= 250ms) inside a populated request log context emits ONLY
    // allowlisted timing fields — never userId, sessionId, runId, or raw scope keys.
    await withLogContext(
      {
        userId: "usr_synthetic_secret",
        sessionId: "sess_synthetic_secret",
        runId: "run_synthetic_secret",
      },
      () =>
        withMoneyScope(
          ctx.db,
          ["product:synthetic-slow-hold"],
          async () => {
            await sleep(265);
          },
          { label: "synthetic.slow_hold" },
        ),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: "warn",
      scope: "money-lock",
      message: "slow money lock",
      fields: {
        mode: "shared",
        scopeCount: 1,
        label: "synthetic.slow_hold",
      },
    });
    expect(Object.keys(entries[0]!.fields).sort()).toEqual([
      "holdMs",
      "label",
      "mode",
      "scopeCount",
      "waitMs",
    ]);
    expect(Number(entries[0]!.fields.holdMs)).toBeGreaterThanOrEqual(250);
    expect(JSON.stringify(entries[0]!.fields)).not.toContain(
      "synthetic_secret",
    );
    expect(JSON.stringify(entries[0]!.fields)).not.toContain(
      "synthetic-slow-hold",
    );

    entries.length = 0;

    // Slow wait (>= 100ms) emits a warning for the waiter.
    const holderReady = Promise.withResolvers<number>();
    const releaseHolder = Promise.withResolvers<void>();
    const holder = withMoneyLock(
      ctx.db,
      async (tx) => {
        const pidRow = (
          await repositoryQueries(tx).execute<{ pid: number }>(
            sql`SELECT pg_backend_pid() AS pid`,
          )
        ).rows[0];
        holderReady.resolve(pidRow!.pid);
        await releaseHolder.promise;
      },
      { label: "synthetic.holder" },
    );
    const holderPid = await holderReady.promise;
    const waiter = withMoneyLock(ctx.db, async () => undefined, {
      label: "synthetic.waiter",
    });
    await expect
      .poll(
        async () => {
          const blocked = await repositoryQueries(ctx.db).execute<{
            pid: number;
          }>(
            sql`SELECT pid FROM pg_stat_activity WHERE ${holderPid} = ANY(pg_blocking_pids(pid))`,
          );
          return blocked.rows.length;
        },
        { timeout: 5000 },
      )
      .toBeGreaterThan(0);
    await sleep(120);
    releaseHolder.resolve();
    await Promise.all([waiter, holder]);

    const waiterEntry = entries.find(
      (entry) => entry.fields.label === "synthetic.waiter",
    );
    expect(waiterEntry).toMatchObject({
      level: "warn",
      scope: "money-lock",
      message: "slow money lock",
      fields: {
        mode: "exclusive",
        scopeCount: 0,
        label: "synthetic.waiter",
      },
    });
    expect(Number(waiterEntry!.fields.waitMs)).toBeGreaterThanOrEqual(100);
  });
});
