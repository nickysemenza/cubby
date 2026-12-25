import { parseShortcodeFor } from "@cubby/schemas/identifiers";
import { and, asc, eq } from "drizzle-orm";
import { withTestDb } from "tooling/test/test-setup";
import { describe, expect, it } from "vite-plus/test";

import { insertFieldsFixture } from "~/server/ai/fields/fields.fixtures";
import { getDb } from "~/server/db/helpers/core";
import { auditLog } from "~/server/db/schema";

import { setOutingExpenses } from "./outing";

describe("setOutingExpenses", () => {
  const ctx = withTestDb();

  it("records each Expense's own change, and nothing for one already there", async () => {
    const outing = await insertFieldsFixture(ctx.db, "outing", {
      name: "Synthetic outing",
      startDate: "2026-05-01",
    });
    const expense = await insertFieldsFixture(ctx.db, "expense", {
      name: "Synthetic ticket",
      date: "2026-05-01",
      costType: "services",
    });
    const outingId = parseShortcodeFor("outing", outing.shortcode);
    const expenseId = parseShortcodeFor("expense", expense.shortcode);
    const set = (assign: boolean) =>
      setOutingExpenses(
        ctx.db,
        {
          outingId,
          assignExpenseIds: assign ? [expenseId] : [],
          unassignExpenseIds: assign ? [] : [expenseId],
        },
        ctx.actor,
      );
    await set(true);
    await set(true);
    await set(false);
    const rows = await getDb(ctx.db)
      .select({ changes: auditLog.changes })
      .from(auditLog)
      .where(
        and(eq(auditLog.entityId, expense.id), eq(auditLog.action, "update")),
      )
      .orderBy(asc(auditLog.createdAt));
    expect(rows.map((row) => row.changes)).toEqual([
      { outingId: { from: null, to: outing.id } },
      { outingId: { from: outing.id, to: null } },
    ]);
  });
});
