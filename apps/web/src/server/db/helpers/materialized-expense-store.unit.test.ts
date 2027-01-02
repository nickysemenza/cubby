import { parseEntityId } from "@cubby/schemas/identifiers";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vite-plus/test";

import type { DrizzleTransaction } from "~/server/db";
import {
  refreshMaterializedForPurchases,
  upsertMaterializedRowsSql,
} from "~/server/db/helpers/materialized-expense-store";

const dialect = new PgDialect();

describe("materialized-expense-store helpers", () => {
  it("builds a delete + upsert + IS DISTINCT FROM SQL fragment for materialized tables", () => {
    const query = dialect.sqlToQuery(
      upsertMaterializedRowsSql({
        table: "ExpenseShare",
        alias: "s",
        deleteScope: (s) =>
          sql`${s}."expenseId" IN (SELECT id FROM replaced_ids)`,
        keyColumns: ["expenseId", "rowKey"],
        valueColumns: ["projectId", "sourceCents"],
      }),
    );

    expect(query.sql).toContain('DELETE FROM "ExpenseShare" "s"');
    expect(query.sql).toContain(
      'WHERE d."expenseId" = "s"."expenseId" AND d."rowKey" = "s"."rowKey"',
    );
    expect(query.sql).toContain(
      'INSERT INTO "ExpenseShare" ("expenseId", "rowKey", "projectId", "sourceCents", "updatedAt")',
    );
    expect(query.sql).toContain(
      'ON CONFLICT ("expenseId", "rowKey") DO UPDATE SET',
    );
    expect(query.sql).toContain(
      'WHERE ("ExpenseShare"."projectId", "ExpenseShare"."sourceCents") IS DISTINCT FROM (EXCLUDED."projectId", EXCLUDED."sourceCents")',
    );
  });

  it("skips empty purchase lists and forwards deduplicated expense IDs", async () => {
    const execute = vi.fn(async () => ({
      rows: [{ id: "00000000-0000-4000-8000-000000000010" }],
    }));
    const tx = { execute, rollback: vi.fn() } as unknown as DrizzleTransaction;
    const refresh = vi.fn(async () => {});

    await refreshMaterializedForPurchases(tx, [], refresh);
    expect(execute).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();

    const p1 = parseEntityId(
      "purchase",
      "00000000-0000-4000-8000-000000000001",
    );
    await refreshMaterializedForPurchases(tx, [p1, p1], refresh);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith(tx, [
      "00000000-0000-4000-8000-000000000010",
    ]);
  });
});
