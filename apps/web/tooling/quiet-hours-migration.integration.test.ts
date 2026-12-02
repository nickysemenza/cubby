import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("carries live, member and queued obligations through the quiet-hours cutover", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      through: "20261202004012_standing_identity_answers",
    });
    await client.query(`
      INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, routine)
      VALUES ('fields','automatic','catalog','synthetic',true), ('fields','member','catalog','synthetic',false);
      INSERT INTO "Pass" (name,key,cursor,"claimToken","claimDeadline") VALUES
        ('retention','claimed','{}',gen_random_uuid(),now()+interval '1 minute'),
        ('derived.snapshot','member','{"memberRequestedAt":"synthetic"}',NULL,NULL),
        ('purchase.discovery','queued','{"page":3}',NULL,NULL),
        ('work.window','synthetic','{}',NULL,NULL);
      INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input, state)
        VALUES ('sent','synthetic','source','1','{}','sent'), ('queued','synthetic','source','1','{}','queued');
    `);
    await migrateDatabase(db);
    const { rows } = await client.query(`
      SELECT 'scope' AS kind, "scopeKey" AS key, "admittedAt" IS NOT NULL AS admitted FROM "ScopeDirty" WHERE reason='synthetic'
      UNION ALL SELECT 'pass',key,"admittedAt" IS NOT NULL FROM "Pass" WHERE key IN ('claimed','member','queued','synthetic')
      UNION ALL SELECT 'ask', "inputHash","admittedAt" IS NOT NULL FROM "Ask" WHERE feature='synthetic'
      ORDER BY 1,2`);
    expect(
      rows.map(({ kind, key, admitted }) => [kind, key, admitted]),
    ).toEqual([
      ["ask", "queued", false],
      ["ask", "sent", true],
      ["pass", "claimed", true],
      ["pass", "member", true],
      ["pass", "queued", false],
      ["scope", "automatic", false],
      ["scope", "member", true],
    ]);
    expect(
      (await client.query(`SELECT cursor FROM "Pass" WHERE key='queued'`)).rows,
    ).toEqual([{ cursor: { page: 3 } }]);
  });
});
