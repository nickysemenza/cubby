import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("requeues only idle Email scopes with retained link UUID projection failures", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261203073800_scope_evidence_dependencies",
    });
    await client.query(`
      INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, attempts, "claimDeadline")
      VALUES ('emailState', 'synthetic-link', 'money', 'synthetic', 5, NULL),
             ('emailState', 'synthetic-active', 'money', 'synthetic', 5, now() + interval '1 hour'),
             ('emailState', 'synthetic-unrelated', 'money', 'synthetic', 5, NULL);
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "errorClass", error)
      SELECT "scopeKind", "scopeKey", 6, 'synthetic', 'stuck', 'failed',
        CASE WHEN "scopeKey" = 'synthetic-unrelated' THEN 'Synthetic unrelated failure'
        ELSE jsonb_build_object('causes', jsonb_build_array(jsonb_build_object(
          'name', 'ZodError', 'message', '[{"code":"invalid_format","format":"uuid","path":["decisionId"]}]'
        )))::text END
      FROM "ScopeDirty" WHERE "scopeKey" LIKE 'synthetic-%';
    `);
    const keys = await client.query('SELECT * FROM "KeyRev" ORDER BY key');
    await migrateDatabase(db, {
      through: "20261203083419_requeue_email_link_projection_failures",
    });
    expect(
      (
        await client.query(`
      SELECT "scopeKey" AS key, attempts FROM "ScopeDirty" WHERE "scopeKey" LIKE 'synthetic-%' ORDER BY key
    `)
      ).rows,
    ).toEqual([
      { key: "synthetic-active", attempts: 5 },
      { key: "synthetic-link", attempts: 0 },
      { key: "synthetic-unrelated", attempts: 5 },
    ]);
    expect(
      (await client.query('SELECT * FROM "KeyRev" ORDER BY key')).rows,
    ).toEqual(keys.rows);
  });
});
