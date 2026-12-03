import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("refreshes dirty catalog work with stored answers and keeps exact and accepted evidence", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261203043921_reenqueue_open_money_questions",
    });
    await client.query(`
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "reconciliationBasis")
      VALUES ('fields','product:synthetic',6,'synthetic','done','{"facts":[],"answers":[],"revisions":[]}');
      INSERT INTO "ScopeDep" ("scopeKind","scopeKey",key) VALUES
        ('fields','product:synthetic','column:Vendor:name'),
        ('fields','product:synthetic','row:Product:synthetic'),
        ('emailState','synthetic','column:LedgerParty:name'),
        ('purchaseEvent','synthetic','column:Vendor:name');
      INSERT INTO "ScopeDirty" ("scopeKind","scopeKey",lane,reason) VALUES
        ('fields','product:synthetic','catalog','write:Vendor'),
        ('emailState','synthetic','money','write:Email');
    `);
    const states = () =>
      client.query('SELECT * FROM "ScopeState"').then(({ rows }) => rows);
    const before = await states();
    await migrateDatabase(db, {
      through: "20261203070200_scope_catalog_dependencies",
    });
    expect(await states()).toEqual(before);
    expect(
      (
        await client.query(
          'SELECT "scopeKind", reason FROM "ScopeDirty" ORDER BY 1',
        )
      ).rows,
    ).toEqual([
      { scopeKind: "emailState", reason: "write:Email" },
      { scopeKind: "fields", reason: "stored-answer-follow-up" },
    ]);
    expect(
      (await client.query('SELECT key FROM "ScopeDep" ORDER BY 1')).rows,
    ).toEqual([
      { key: "column:Vendor:name" },
      { key: "row:Product:synthetic" },
    ]);
  });
});
