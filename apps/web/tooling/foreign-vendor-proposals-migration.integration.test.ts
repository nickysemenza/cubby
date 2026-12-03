import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("enrolls only the stale proposal whose descriptor was unchanged", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261203083419_requeue_email_link_projection_failures",
    });
    const vendor = "580e04ae-a8e7-45e9-a26c-fbebc318a641";
    const unchanged = "6be30598-2b4a-462b-b33f-1d774e52b35d";
    const matching = "4cf1840f-ce90-4456-aaf6-298ad4458e02";
    await client.query(`
      INSERT INTO "user" (id,name,email)
      VALUES ('synthetic-foreign-wake','Synthetic tester','synthetic-foreign-wake@example.test');
      INSERT INTO "Entity" (id,kind,shortcode) VALUES ('${vendor}','vendor','VEN-SYNT7');
      INSERT INTO "AuditLog" ("entityKind","entityId",action,changes,"userId",provenance,"createdAt")
      VALUES ('vendor','${vendor}','update',
        '{"aliases":{"from":[],"to":["Synthetic Learned Alias"]}}',
        'synthetic-foreign-wake','{"scope":{"kind":"purchaseEvent"}}','2000-01-01');
      INSERT INTO "KeyRev" (key, rev) VALUES
        ('index:vendor.identityRow:${vendor}', 1),
        ('index:vendor.merchant:synthetic learned alias', 1),
        ('index:vendor.merchant:synthetic existing alias', 1);
      INSERT INTO "ScopeState" ("scopeKind","scopeKey",version,rules,stage,gaps,"reconciliationBasis")
      SELECT 'purchaseEvent', key, 1, 'synthetic', 'needs_you',
        '[{"input":"approval of the change to accepted records"}]',
        jsonb_build_object('revisions',jsonb_build_array(
          jsonb_build_array('index:vendor.identityRow:${vendor}', 0),
          jsonb_build_array(descriptor, 0)
        ))
      FROM (VALUES
        ('${unchanged}', 'index:vendor.merchant:synthetic existing alias'),
        ('${matching}', 'index:vendor.merchant:synthetic learned alias')
      ) d(key,descriptor);
      INSERT INTO "Drift" ("scopeKind","scopeKey",version,rules,"proposalHash","inputsHash",difference)
      SELECT "scopeKind","scopeKey",1,'synthetic','preview','basis','{}' FROM "ScopeState"
      WHERE "scopeKind" = 'purchaseEvent' AND "scopeKey" IN ('${unchanged}', '${matching}');
      INSERT INTO "RecordKey" ("scopeKind","scopeKey",entity,"naturalKey","entityId")
      SELECT "scopeKind","scopeKey",'expense','synthetic-expense',gen_random_uuid() FROM "ScopeState"
      WHERE "scopeKind" = 'purchaseEvent' AND "scopeKey" IN ('${unchanged}', '${matching}');
    `);
    await migrateDatabase(db, {
      through: "20261203085500_revisit_foreign_vendor_proposals",
    });
    expect(
      (await client.query('SELECT "scopeKey", reason FROM "ScopeDirty"')).rows,
    ).toEqual([
      { scopeKey: unchanged, reason: "accepted-history-refresh:preview" },
    ]);
    expect(
      (
        await client.query(
          'SELECT "scopeKey" FROM "Drift" WHERE "scopeKind" = $1 AND "scopeKey" = ANY($2)',
          ["purchaseEvent", [unchanged, matching]],
        )
      ).rows,
    ).toEqual(
      expect.arrayContaining([{ scopeKey: unchanged }, { scopeKey: matching }]),
    );
  });
});
