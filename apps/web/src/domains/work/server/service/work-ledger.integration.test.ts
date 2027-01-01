import { eq } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it, vi } from "vite-plus/test";

import { mutateWorkPriority } from "~/domains/work/server/repo/work-priority";
import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { decision, project } from "~/server/db/schema";

import { readMemberWorkLedger } from "./work-ledger";

describe("member Work ledger", () => {
  const ctx = withTestDb();

  it("forecasts the exact visible check and reads stale priority state without writing to the database", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic ledger member",
      userId: ctx.actor.userId,
    });
    const second = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic second member",
    });
    const target = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic first project",
    });
    const other = await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic second project",
    });
    const outcome = { id: target.shortcode, check: "project_kind" };
    await mutateWorkPriority(ctx.db, ctx.actor, member.id, {
      ...outcome,
      intent: "boost",
      reason: "Synthetic priority",
      revision: null,
    });

    const details = await withTransactionDatabase(
      ctx.db,
      async (db) =>
        readMemberWorkLedger(db, member.id, { id: target.shortcode }),
      { accessMode: "read only" },
    );
    const selected = details.items.find((row) => row.check === outcome.check);
    expect(selected?.key).toBe(`${outcome.id}:${outcome.check}`);
    expect(selected?.priority?.mode).toBe("boost");
    expect(selected?.dataQuality?.score).toBe(0);
    expect(selected?.scoreAfter).toBeGreaterThan(0);
    const secondView = await readMemberWorkLedger(ctx.db, second.id, {
      id: target.shortcode,
    });
    expect(
      secondView.items.find((row) => row.check === outcome.check)?.priority,
    ).toBeNull();

    await getDb(ctx.db)
      .update(project)
      .set({ kind: "household" })
      .where(eq(project.id, target.id));
    const before = await getDb(ctx.db).$count(decision);
    const afterVerification = await withTransactionDatabase(
      ctx.db,
      async (db) =>
        readMemberWorkLedger(db, member.id, { id: other.shortcode }),
      { accessMode: "read only" },
    );
    expect(
      afterVerification.items.some((row) => row.check === outcome.check),
    ).toBe(true);
    // Also exercise the normal pooled connection, where an accidental expiry
    // write could otherwise succeed unnoticed.
    await readMemberWorkLedger(ctx.db, member.id, { id: other.shortcode });
    expect(await getDb(ctx.db).$count(decision)).toBe(before);
  });

  it("bounds SQL batches for the full composed member ledger", async () => {
    const member = await insertFieldsFixture(ctx.db, "ledgerParty", {
      kind: "member",
      name: "Synthetic ledger member",
      userId: ctx.actor.userId,
    });
    await insertFieldsFixture(ctx.db, "project", {
      name: "Synthetic overdue project",
      status: "in_progress",
      endDate: "2020-01-01",
    });
    const execute = vi.spyOn(getDb(ctx.db), "execute");
    try {
      const start = performance.now();
      const result = await readMemberWorkLedger(ctx.db, member.id, {});
      const elapsedMs = performance.now() - start;
      const dialect = new PgDialect();
      const parameterCounts = execute.mock.calls.flatMap(([statement]) => {
        if (typeof statement === "string") return [];
        const query = dialect.sqlToQuery(statement.getSQL());
        return query.sql.includes("window_position")
          ? [query.params.length]
          : [];
      });
      expect(
        result.items.some((row) => row.check === "project-missed-end"),
      ).toBe(true);
      expect(parameterCounts.length).toBeGreaterThan(1);
      expect(Math.max(...parameterCounts)).toBeLessThan(3_000);
      // Leave ample room for cold, concurrent PostgreSQL test runners.
      expect(elapsedMs).toBeLessThan(10_000);
    } finally {
      execute.mockRestore();
    }
  });
});
