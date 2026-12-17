import { sql } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { withTransactionDatabase } from "~/server/db/helpers/core";
import { withMoneyLock, withMoneyScope } from "~/server/db/money-lock";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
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
});
