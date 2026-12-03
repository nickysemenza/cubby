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
    const productId = "4fed8a07-ed8b-479b-9f93-0229edd063ca";
    const vendorId = "798264a7-05f0-4c6f-9a02-7b6756fbf4a9";
    await client.query(`
      INSERT INTO "Entity" (id, kind, shortcode) VALUES
        ('${productId}', 'product', 'PRD-TEST7'), ('${vendorId}', 'vendor', 'VEN-TEST7');
      INSERT INTO "Vendor" (id, shortcode, name) VALUES ('${vendorId}', 'VEN-TEST7', 'Synthetic vendor');
      INSERT INTO "Product" (id, shortcode, name, "brandId")
      VALUES ('${productId}', 'PRD-TEST7', 'Synthetic tool', '${vendorId}');
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "reconciliationBasis", "reconciledAt")
      VALUES ('fields','product:${productId}',6,'synthetic','done','{"facts":[],"answers":[],"revisions":[]}', now());
      INSERT INTO "ScopeDep" ("scopeKind","scopeKey",key) VALUES
        ('fields','product:${productId}','column:Vendor:name'),
        ('fields','product:${productId}','row:Product:${productId}'),
        ('emailState','synthetic','column:LedgerParty:name'),
        ('purchaseEvent','synthetic','column:Vendor:name');
      INSERT INTO "ScopeDirty" ("scopeKind","scopeKey",lane,reason) VALUES
        ('fields','product:${productId}','catalog','write:Vendor'),
        ('emailState','synthetic','money','write:Email'),
        ('fields','product:unaccepted','catalog','write:Product');
      INSERT INTO "Ask" ("inputHash", feature, producer, "promptVersion", input)
      VALUES ('synthetic-catalog-stale', 'field-suggestion', 'model', 'synthetic', '{}'),
        ('synthetic-catalog-shared', 'field-suggestion', 'model', 'synthetic', '{}');
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey")
      SELECT id, 'fields', 'product:${productId}'
      FROM "Ask";
      INSERT INTO "AskScope" ("askId", "scopeKind", "scopeKey")
      SELECT id, 'fields', 'product:unaccepted'
      FROM "Ask" WHERE "inputHash" = 'synthetic-catalog-shared';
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
          'SELECT "scopeKind", reason FROM "ScopeDirty" ORDER BY 1,2',
        )
      ).rows,
    ).toEqual([
      { scopeKind: "emailState", reason: "write:Email" },
      { scopeKind: "fields", reason: "stored-answer-follow-up" },
      { scopeKind: "fields", reason: "write:Product" },
    ]);
    expect(
      (
        await client.query(
          `SELECT "cancelledAt" IS NOT NULL AS cancelled FROM "Ask"
        WHERE "inputHash" LIKE 'synthetic-catalog-%' ORDER BY "inputHash"`,
        )
      ).rows,
    ).toEqual([{ cancelled: false }, { cancelled: true }]);
    expect(
      (await client.query('SELECT key FROM "ScopeDep" ORDER BY 1')).rows,
    ).toEqual([
      { key: "column:LedgerParty:name" },
      { key: "column:Vendor:name" },
      { key: `index:fields.label.Vendor:${vendorId}` },
      { key: `row:Product:${productId}` },
    ]);
  });
});
