import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("retires open Product questions and carries only proven member dismissals to Expense quality", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261201170407_accepted_history",
    });
    await client.query(`
      INSERT INTO "Entity" (id, kind, shortcode) VALUES
        (gen_random_uuid(), 'ledgerParty', 'LPY-GAP1'), (gen_random_uuid(), 'expense', 'EXP-GAP1');
      INSERT INTO "LedgerParty" (id, shortcode, name, kind)
        SELECT id, shortcode, 'Synthetic member', 'member' FROM "Entity" WHERE shortcode='LPY-GAP1';
      INSERT INTO "Expense" (id, shortcode, name, "lineKind", "costType")
        SELECT id, shortcode, 'Synthetic item', 'principal', 'tools' FROM "Entity" WHERE shortcode='EXP-GAP1';
      INSERT INTO "RunFinding" ("publicationKey", "ledgerPartyId", "entityKind", "entityId", kind,
        summary, judgment, status, "evidenceFingerprint", resolutions)
      SELECT fixture.key, p.id, fixture.target, CASE WHEN fixture.target='expense' THEN e.id ELSE gen_random_uuid() END,
        fixture.kind, 'Synthetic judgment', '{"summary":"Synthetic judgment"}', fixture.status, fixture.key,
        CASE WHEN fixture.status='rejected' THEN '[{"authority":"member","verdict":"dismissed"}]'::jsonb ELSE '[]' END
      FROM "LedgerParty" p, "Expense" e, (VALUES
        ('open', 'purchase', 'product_unresolved', 'pending'),
        ('line', 'expense', 'product_unresolved', 'rejected'),
        ('unbound', 'purchase', 'product_unresolved', 'rejected'),
        ('other', 'expense', 'variant_doubt', 'pending')) AS fixture(key, target, kind, status)
      WHERE p.shortcode='LPY-GAP1' AND e.shortcode='EXP-GAP1';
    `);
    const evidence = () =>
      client.query(`
      SELECT id, "publicationKey", "ledgerPartyId", "entityKind", "entityId", kind, judgment,
        "proposedFix", "evidenceFingerprint", "createdAt", "updatedAt", resolutions
      FROM "RunFinding" ORDER BY "publicationKey"
    `);
    const before = await evidence();
    await migrateDatabase(db, {
      through: "20261201181539_derive_expense_product_gap",
    });
    expect((await evidence()).rows).toEqual(before.rows);
    expect(
      (
        await client.query(`
      SELECT "publicationKey", status, active FROM "RunFinding" ORDER BY "publicationKey"
    `)
      ).rows,
    ).toEqual([
      { publicationKey: "line", status: "rejected", active: true },
      { publicationKey: "open", status: "superseded", active: false },
      { publicationKey: "other", status: "pending", active: true },
      { publicationKey: "unbound", status: "rejected", active: true },
    ]);
    expect(
      (
        await client.query(`
      SELECT e.shortcode, w."check", w.reason FROM "DataException" w JOIN "Expense" e ON e.id=w."entityId"
    `)
      ).rows,
    ).toEqual([
      {
        shortcode: "EXP-GAP1",
        check: "expense_product_resolution",
        reason: "insufficient_detail",
      },
    ]);
  });
});
