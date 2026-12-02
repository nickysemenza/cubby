import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("promotes agreeing account answers and preserves conflicts, money and ownership", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client });
    await migrateDatabase(db, {
      through: "20261201222035_image_processing_asks",
    });
    await client.query(`
      INSERT INTO "ExternalSource" (slug, label) VALUES ('synthetic-bank', 'Synthetic Bank');
      INSERT INTO "Entity" (id, kind, shortcode)
      SELECT gen_random_uuid(), fixture.kind, fixture.code FROM (VALUES
        ('financialAccount','FAC-ALFA2'), ('financialAccount','FAC-BETA2'),
        ('transactionImport','TIM-MIGR2'),
        ('financialTransaction','FTX-MIGA2'), ('financialTransaction','FTX-MIGB2'),
        ('financialTransaction','FTX-MIGC2'), ('financialTransaction','FTX-MIGD2'),
        ('sourceOccurrence','SOC-MIGA2'), ('sourceOccurrence','SOC-MIGB2'),
        ('sourceOccurrence','SOC-MIGC2'), ('sourceOccurrence','SOC-MIGD2'),
        ('sourceTransactionRecord','STR-MIGA2'), ('sourceTransactionRecord','STR-MIGB2'),
        ('sourceTransactionRecord','STR-MIGC2'), ('sourceTransactionRecord','STR-MIGD2')
      ) fixture(kind, code);
      INSERT INTO "FinancialAccount" (id, shortcode, name, identity)
      SELECT id, shortcode, shortcode, '{"kind":"other"}' FROM "Entity" WHERE kind = 'financialAccount';
      INSERT INTO "TransactionImport" (id, shortcode, source, label, fingerprint)
      SELECT id, shortcode, 'synthetic-bank', 'Synthetic source', 'synthetic-group-migration'
      FROM "Entity" WHERE kind = 'transactionImport';

      INSERT INTO "FinancialTransaction" (id, shortcode, "accountId", kind, status, "amountMinor", "postedDate")
      SELECT t.id, t.shortcode, a.id, 'purchase', 'posted', 5100, '2026-06-09'
      FROM "Entity" t JOIN "FinancialAccount" a ON a.shortcode =
        CASE WHEN t.shortcode = 'FTX-MIGD2' THEN 'FAC-BETA2' ELSE 'FAC-ALFA2' END
      WHERE t.kind = 'financialTransaction';

      INSERT INTO "SourceOccurrence" (id, shortcode, source, "identityKind", "identityScope", "identityProof",
        "acceptedTransactionId", "accountId")
      SELECT e.id, e.shortcode, 'synthetic-bank', 'reviewed', e.shortcode, '{}',
        t.id, t."accountId"
      FROM "Entity" e JOIN "FinancialTransaction" t ON substr(t.shortcode, 5) = substr(e.shortcode, 5)
      WHERE e.kind = 'sourceOccurrence';

      INSERT INTO "SourceTransactionRecord" (id, shortcode, "occurrenceId", "factFingerprint", "batchId",
        source, "providerAccountId", "accountDescriptor", "statementDate", "amountMinor",
        "providerAmountMinor", "rawDescription")
      SELECT e.id, e.shortcode, o.id, e.shortcode, batch.id, 'synthetic-bank',
        CASE WHEN e.shortcode IN ('STR-MIGA2', 'STR-MIGB2') THEN 'consistent' ELSE 'conflicting' END,
        'Synthetic Cash Card', '2026-06-09', 5100, -5100, 'Synthetic Orchard'
      FROM "Entity" e JOIN "SourceOccurrence" o ON substr(o.shortcode, 5) = substr(e.shortcode, 5)
      CROSS JOIN "TransactionImport" batch WHERE e.kind = 'sourceTransactionRecord';
      UPDATE "SourceOccurrence" o SET "currentObservationId" = r.id FROM "SourceTransactionRecord" r
      WHERE r."occurrenceId" = o.id;

      INSERT INTO "Decision" (channel, subject, slot, field, kind, value, "actorKind", "actorId")
      SELECT 'assignment', 'bank:' || o.id, 'accountId', 'accountId', 'set', to_jsonb(a.shortcode), 'member', 'synthetic-author'
      FROM "SourceOccurrence" o JOIN "FinancialAccount" a ON a.id = o."accountId";
      INSERT INTO "ScopeState" ("scopeKind", "scopeKey", version, rules, stage, "reconciledAt")
      SELECT 'bankEvent', id::text, 1, 'synthetic-rules', 'done', now() FROM "SourceOccurrence";
      INSERT INTO "ScopeDirty" ("scopeKind", "scopeKey", lane, reason, attempts)
      SELECT 'bankEvent', id::text, 'money', 'synthetic already owed', 2 FROM "SourceOccurrence"
      WHERE shortcode = 'SOC-MIGD2';
    `);
    const preserved = () =>
      client
        .query(`
      SELECT o.id, o."acceptedTransactionId", o."accountId", t."amountMinor", t."accountId" AS "bookedAccount",
        r."providerAmountMinor" FROM "SourceOccurrence" o
      JOIN "FinancialTransaction" t ON t.id = o."acceptedTransactionId"
      JOIN "SourceTransactionRecord" r ON r.id = o."currentObservationId" ORDER BY o.id
    `)
        .then(({ rows }) => rows);
    const before = await preserved();
    const dirty = (await client.query('SELECT * FROM "ScopeDirty"')).rows;
    await migrateDatabase(db, {
      through: "20261202004012_standing_identity_answers",
    });
    expect(await preserved()).toEqual(before);
    expect((await client.query('SELECT * FROM "ScopeDirty"')).rows).toEqual(
      dirty,
    );
    expect(
      (
        await client.query(`
      SELECT a.shortcode, alias->>'externalAccountId' AS provider
      FROM "FinancialAccount" a CROSS JOIN LATERAL jsonb_array_elements(a."sourceAliases") alias
    `)
      ).rows,
    ).toEqual([{ shortcode: "FAC-ALFA2", provider: "consistent" }]);
    expect(
      (
        await client.query(`
      SELECT d.kind, count(*)::int AS count FROM "Decision" d WHERE d.slot = 'accountId' GROUP BY d.kind ORDER BY d.kind
    `)
      ).rows,
    ).toEqual([
      { kind: "release", count: 2 },
      { kind: "set", count: 4 },
    ]);
    expect(
      (
        await client.query(`
      SELECT count(*)::int AS count
      FROM "ScopeState" WHERE "reconciliationBasis"->'revisions' @>
        '[["index:financialAccount.statementAlias:[\\"external\\",\\"synthetic-bank\\",\\"consistent\\"]",0]]'::jsonb
    `)
      ).rows,
    ).toEqual([{ count: 2 }]);
  });
});
