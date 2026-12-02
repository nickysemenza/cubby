import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("publishes existing unknown Ask work without changing Ask state or including cancelled work", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261202114500_publish_money_work_gaps",
    });
    await client.query(`
      INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, state, "sentAt", "cancelledAt")
      VALUES
        ('synthetic-owed','synthetic','source','1','{}','unknown','2026-09-02T03:04:05.006',NULL),
        ('synthetic-abandoned','synthetic','source','1','{}','unknown','2026-09-02T03:04:05.006',now())
    `);
    await migrateDatabase(db, {
      through: "20261202125355_publish_background_work",
    });
    const { rows } = await client.query(`
      SELECT a."inputHash", a.state, a."cancelledAt" IS NOT NULL AS abandoned,
        s.gaps->0->>'since' AS since, s.gaps->0->>'workClass' AS "workClass"
      FROM "Ask" a LEFT JOIN "ScopeState" s ON s."scopeKind" = 'unknownAsk'
        AND s."scopeKey" = a.id::text
      WHERE a.feature = 'synthetic' ORDER BY a."inputHash"
    `);
    expect(rows).toEqual([
      {
        inputHash: "synthetic-abandoned",
        state: "unknown",
        abandoned: true,
        since: null,
        workClass: null,
      },
      {
        inputHash: "synthetic-owed",
        state: "unknown",
        abandoned: false,
        since: "2026-09-02T03:04:05.006Z",
        workClass: "evidence_wait",
      },
    ]);
  });
});
