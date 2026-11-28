import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("keeps pending deadlines and existing scope claims immediately eligible", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      through: "20261126190629_pass_transient_failures",
    });
    await client.query(
      `INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, seq, attempts)
       VALUES ('purchaseEvent', 'synthetic-window', 'money', 'synthetic', 7, 2)`,
    );
    await client.query(
      `INSERT INTO "KernelWake" (singleton, at) VALUES (true, '2026-12-01 15:00:00')
       ON CONFLICT (singleton) DO UPDATE SET at = excluded.at`,
    );
    await migrateDatabase(db, {
      through: "20261128175854_routine_work_windows",
    });
    const scopes = await client.query(
      `SELECT routine, seq::int, attempts FROM "ScopeDirty"
       WHERE "scopeKind" = 'purchaseEvent' AND "scopeKey" = 'synthetic-window'`,
    );
    expect(scopes.rows).toEqual([{ routine: false, seq: 7, attempts: 2 }]);
    const wake = await client.query(
      `SELECT at = '2026-12-01 15:00:00'::timestamp AS retained, "routineAt"
       FROM "KernelWake" WHERE singleton`,
    );
    expect(wake.rows).toEqual([{ retained: true, routineAt: null }]);
  });
});
