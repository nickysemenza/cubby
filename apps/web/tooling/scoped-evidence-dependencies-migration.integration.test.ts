import { readFile } from "node:fs/promises";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { fieldsPlans } from "~/server/ai/fields/repo/plan";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("preserves the parent and hidden order account memberships of idle scopes", async () => {
  const migration = await readFile(
    new URL(
      "../drizzle/20261203073800_scope_evidence_dependencies/migration.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const entries = Array.from(
    migration.matchAll(
      /^\s*\('([\w]+)', '([\w]+)', '([\w]+)', '([\w]+)'\),?$/gmu,
    ),
    (match) => match.slice(1),
  );
  const expectedEntries = [...fieldsPlans()].flatMap(([entity, plan]) =>
    plan.fields.flatMap((field) =>
      field.parents.map((parent) => [
        plan.tableName,
        entity,
        field.key,
        parent,
      ]),
    ),
  );
  expect(entries.sort()).toEqual(expectedEntries.sort());

  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261203070200_scope_catalog_dependencies",
    });
    await client.query(`
      INSERT INTO "Entity" (id, kind, shortcode)
      SELECT gen_random_uuid(), kind, shortcode
      FROM (VALUES ('product', 'PRD-SCP7'), ('vendor', 'VEN-SCP7'),
        ('ledgerParty', 'LPY-MAIL'), ('ledgerParty', 'LPY-ACCT'),
        ('vendorAccount', 'VACCT-SCP7'), ('purchase', 'PUR-SCP7'), ('email', 'EML-SCP7')
      ) AS fixture(kind, shortcode);
      INSERT INTO "Vendor" (id, shortcode, name)
      SELECT id, shortcode, 'Synthetic Vendor' FROM "Entity" WHERE shortcode = 'VEN-SCP7';
      INSERT INTO "Product" (id, shortcode, name, "brandId")
      SELECT e.id, e.shortcode, 'Synthetic pruners', v.id
      FROM "Entity" e CROSS JOIN "Vendor" v WHERE e.shortcode = 'PRD-SCP7' AND v.shortcode = 'VEN-SCP7';
      INSERT INTO "LedgerParty" (id, shortcode, name, kind)
      SELECT id, shortcode, 'Synthetic participant', 'member' FROM "Entity" WHERE kind = 'ledgerParty';
      INSERT INTO "VendorAccount" (id, shortcode, "ledgerPartyId", "vendorId")
      SELECT e.id, e.shortcode, l.id, v.id
      FROM "Entity" e CROSS JOIN "LedgerParty" l CROSS JOIN "Vendor" v
      WHERE e.shortcode = 'VACCT-SCP7' AND l.shortcode = 'LPY-ACCT' AND v.shortcode = 'VEN-SCP7';
      INSERT INTO "Purchase" (id, shortcode, "vendorId", "vendorAccountId", "orderId")
      SELECT e.id, e.shortcode, a."vendorId", a.id, 'synthetic-order'
      FROM "Entity" e CROSS JOIN "VendorAccount" a WHERE e.shortcode = 'PUR-SCP7' AND a.shortcode = 'VACCT-SCP7';
      INSERT INTO "OrderMail" ("ledgerPartyId", "vendorId", "rawChecksum")
      SELECT l.id, v.id, 'synthetic-checksum' FROM "LedgerParty" l CROSS JOIN "Vendor" v
      WHERE l.shortcode = 'LPY-MAIL' AND v.shortcode = 'VEN-SCP7';
      INSERT INTO "OrderMailEvent" ("orderMailId", event, "orderId", "sourceKey")
      SELECT id, 'confirmation', 'synthetic-order', 'synthetic-source' FROM "OrderMail" WHERE "rawChecksum" = 'synthetic-checksum';
      INSERT INTO "Email" (id, shortcode, "ledgerPartyId", "mailboxId", "messageId", checksum, status, "orderMailId")
      SELECT e.id, e.shortcode, o."ledgerPartyId", 'synthetic-mailbox', e.shortcode,
        o."rawChecksum", 'unsettled', o.id
      FROM "Entity" e CROSS JOIN "OrderMail" o WHERE e.shortcode = 'EML-SCP7' AND o."rawChecksum" = 'synthetic-checksum';
      INSERT INTO "Decision" (channel, subject, slot, field, kind, value, "actorKind", "actorId")
      SELECT 'assignment', 'email:' || e.id, 'link:' || p.id || ':' || event.id,
        'link:' || p.id || ':' || event.id, 'set', jsonb_build_object(
          'decision', 'dismissed', 'eventId', event.id, 'originalId', event."orderMailId",
          'evidenceChecksum', e.checksum
        ), 'member', 'synthetic'
      FROM "Email" e JOIN "OrderMailEvent" event ON event."orderMailId" = e."orderMailId"
      CROSS JOIN "Purchase" p WHERE e.shortcode = 'EML-SCP7' AND p.shortcode = 'PUR-SCP7';
      INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key)
      SELECT 'fields', 'product:' || id, 'index:decision.fieldAssignment:product.categoryId' FROM "Product" WHERE shortcode = 'PRD-SCP7'
      UNION ALL SELECT 'emailState', id::text, 'column:VendorAccount:ledgerPartyId' FROM "Email" WHERE shortcode = 'EML-SCP7'
      UNION ALL SELECT 'emailState', id::text, 'column:Entity:kind' FROM "Email" WHERE shortcode = 'EML-SCP7';
    `);
    await migrateDatabase(db, {
      through: "20261203073800_scope_evidence_dependencies",
    });
    const expected = await client.query<{ key: string }>(`
      SELECT 'index:decision.fieldAssignment:["product","categoryId","brandId","' || "brandId" || '"]' AS key FROM "Product" WHERE shortcode = 'PRD-SCP7'
      UNION ALL SELECT 'row:Entity:' || id FROM "Purchase" WHERE shortcode = 'PUR-SCP7'
      UNION ALL SELECT 'row:VendorAccount:' || id FROM "VendorAccount" WHERE shortcode = 'VACCT-SCP7' ORDER BY key
    `);
    expect(
      (await client.query('SELECT key FROM "ScopeDep" ORDER BY key')).rows,
    ).toEqual(expected.rows);
    expect((await client.query('SELECT 1 FROM "ScopeDirty"')).rows).toEqual([]);
    await client.query(`
      INSERT INTO "ScopeDep" ("scopeKind", "scopeKey", key) VALUES
        ('fields', 'synthetic-idle', 'column:Vendor:name'),
        ('fields', 'synthetic-idle', 'table:Vendor'),
        ('emailState', 'synthetic-idle', 'column:Vendor:name');
    `);
    await migrateDatabase(db, {
      through: "20261203082000_delete_legacy_field_dependencies",
    });
    expect(
      (await client.query('SELECT key FROM "ScopeDep" ORDER BY key')).rows,
    ).toEqual([{ key: "column:Vendor:name" }, ...expected.rows]);
    expect((await client.query('SELECT 1 FROM "ScopeDirty"')).rows).toEqual([]);
  });
});
