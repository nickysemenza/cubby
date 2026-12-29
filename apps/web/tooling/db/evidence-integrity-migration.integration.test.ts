import { resolve } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const PREDECESSOR = "20261229174439_wardrobe";
const MIGRATION = "20261229195100_evidence_integrity";

it("validates existing evidence atomically and enforces complete evidence on later writes", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    const migrateThrough = (through: string) =>
      migrateDatabase(db, {
        migrationsFolder: resolve(import.meta.dirname, "../../drizzle"),
        through,
      });

    await migrateThrough(PREDECESSOR);
    await client.query(`
      INSERT INTO "ExternalSource" (slug, label) VALUES ('synthetic', 'Synthetic');
      INSERT INTO "Entity" (id, kind, shortcode) VALUES
        (gen_random_uuid(), 'transactionImport', 'TIM-SYN1'),
        (gen_random_uuid(), 'sourceTransactionRecord', 'STR-SYN1'),
        (gen_random_uuid(), 'sourceTransactionRecord', 'STR-SYN2'),
        (gen_random_uuid(), 'sourceTransactionRecord', 'STR-SYN3'),
        (gen_random_uuid(), 'sourceTransactionRecord', 'STR-SYN4'),
        (gen_random_uuid(), 'ingredient', 'ING-SYN1'),
        (gen_random_uuid(), 'ingredient', 'ING-SYN2'),
        (gen_random_uuid(), 'expense', 'EXP-SYN1');

      INSERT INTO "TransactionImport" (id, shortcode, source, label, fingerprint)
        SELECT id, shortcode, 'synthetic', 'Synthetic import', 'synthetic-batch'
        FROM "Entity" WHERE shortcode = 'TIM-SYN1';

      INSERT INTO "SourceTransactionRecord" (
        id, shortcode, "eventId", "factFingerprint", "batchId", source,
        "accountDescriptor", "statementDate", "amountMinor", "providerAmountMinor",
        "rawDescription", "identityKind", "identityScope", "physicalImportId",
        "physicalPosition", "retiredAt"
      )
        SELECT e.id, e.shortcode, event.id, e.shortcode, batch.id, 'synthetic',
          'Synthetic account', DATE '2026-01-01', 100, 100, 'Synthetic entry',
          fixture.kind, fixture.scope,
          CASE WHEN fixture.kind = 'positioned' THEN batch.id END,
          CASE WHEN fixture.kind = 'positioned' THEN 1 END,
          CASE WHEN e.shortcode = 'STR-SYN4' THEN now() END
        FROM (VALUES
          ('STR-SYN1', 'STR-SYN1', 'reviewed', 'synthetic'),
          ('STR-SYN2', 'STR-SYN2', 'positioned', 'synthetic'),
          ('STR-SYN3', 'STR-SYN2', NULL, NULL),
          ('STR-SYN4', 'STR-SYN2', 'legacy', 'synthetic')
        ) AS fixture(shortcode, event, kind, scope)
        JOIN "Entity" e ON e.shortcode = fixture.shortcode
        JOIN "Entity" event ON event.shortcode = fixture.event
        CROSS JOIN "TransactionImport" batch
        WHERE batch.shortcode = 'TIM-SYN1';

      INSERT INTO "Ingredient" (id, shortcode, name)
        SELECT id, shortcode, 'Synthetic ingredient ' || shortcode FROM "Entity"
        WHERE shortcode IN ('ING-SYN1', 'ING-SYN2');
      UPDATE "Ingredient" child SET
        "derivedFromIngredientId" = parent.id, "yieldFactor" = 0.5,
        "nutritionMode" = 'conserved'
        FROM "Ingredient" parent WHERE child.shortcode = 'ING-SYN2' AND parent.shortcode = 'ING-SYN1';

      INSERT INTO "Expense" (id, shortcode, name, "costType")
        SELECT id, shortcode, 'Synthetic expense', 'materials' FROM "Entity"
        WHERE shortcode = 'EXP-SYN1';
      INSERT INTO "LedgerSourceClaim" (
        "expenseId", source, "sourceKey", "sourceKeyVersion", "normalizedEvidence",
        "targetAmountMinor", "reconciliationDecision", "reconciliationNote"
      )
        SELECT id, 'synthetic', 'fixture-adjusted', 1, '{"amount":1}', 101,
          'accept_target_amount', 'Synthetic explanation'
        FROM "Expense" WHERE shortcode = 'EXP-SYN1';
    `);

    const invalidWrites = [
      {
        update: `UPDATE "SourceTransactionRecord" SET "identityKind" = $1 WHERE shortcode = 'STR-SYN1'`,
        previous: "reviewed",
        constraint: "SourceTransactionRecord_identity_check",
      },
      {
        update: `UPDATE "SourceTransactionRecord" SET "identityKind" = $1 WHERE shortcode = 'STR-SYN4'`,
        previous: "legacy",
        constraint: "SourceTransactionRecord_identity_check",
      },
      {
        update: `UPDATE "SourceTransactionRecord" SET "physicalPosition" = $1 WHERE shortcode = 'STR-SYN2'`,
        previous: 1,
        constraint: "SourceTransactionRecord_identity_check",
      },
      {
        update: `UPDATE "SourceTransactionRecord" SET "supersededByEventId" = $1 WHERE shortcode = 'STR-SYN1'`,
        previous: (
          await client.query<{ id: string }>(`
            UPDATE "SourceTransactionRecord" head
            SET "supersededByEventId" = successor."eventId", "replacementObservationId" = successor.id
            FROM "SourceTransactionRecord" successor
            WHERE head.shortcode = 'STR-SYN1' AND successor.shortcode = 'STR-SYN3'
            RETURNING successor."eventId" AS id
          `)
        ).rows[0]!.id,
        constraint: "SourceTransactionRecord_replacement_event_check",
      },
      {
        update: `UPDATE "LedgerSourceClaim" SET "reconciliationNote" = $1 WHERE "sourceKey" = 'fixture-adjusted'`,
        previous: "Synthetic explanation",
        constraint: "LedgerSourceClaim_reconciliation_check",
      },
      {
        update: `UPDATE "Ingredient" SET "nutritionMode" = $1 WHERE shortcode = 'ING-SYN2'`,
        previous: "conserved",
        constraint: "Ingredient_derived_transform_check",
      },
    ];

    const readEvidence = async () =>
      (
        await client.query(`
        SELECT
          (SELECT jsonb_agg(r ORDER BY shortcode) FROM "SourceTransactionRecord" r) AS records,
          (SELECT jsonb_agg(c ORDER BY "sourceKey") FROM "LedgerSourceClaim" c) AS claims,
          (SELECT jsonb_agg(i ORDER BY shortcode) FROM "Ingredient" i) AS ingredients
      `)
      ).rows;

    const before = await readEvidence();
    for (const { update, previous, constraint } of invalidWrites) {
      expect((await client.query(update, [null])).rowCount).toBe(1);
      const invalid = await readEvidence();
      await expect(migrateThrough(MIGRATION)).rejects.toMatchObject({
        cause: { code: "23514", constraint },
      });
      expect(await readEvidence()).toEqual(invalid);
      expect(
        (
          await client.query(
            "SELECT name FROM drizzle.__drizzle_migrations WHERE name = $1",
            [MIGRATION],
          )
        ).rows,
      ).toEqual([]);
      await client.query(update, [previous]);
    }

    await migrateThrough(MIGRATION);
    await migrateThrough(MIGRATION);
    expect(await readEvidence()).toEqual(before);

    for (const { update, constraint } of invalidWrites) {
      await expect(client.query(update, [null])).rejects.toMatchObject({
        code: "23514",
        constraint,
      });
    }

    // The replacement must belong to the named event even when both IDs exist.
    await expect(
      client.query(`
      UPDATE "SourceTransactionRecord" head SET "replacementObservationId" = wrong.id
      FROM "SourceTransactionRecord" wrong
      WHERE head.shortcode = 'STR-SYN1' AND wrong.shortcode = 'STR-SYN1'
    `),
    ).rejects.toMatchObject({
      code: "23503",
      constraint: "SourceTransactionRecord_replacement_membership_fk",
    });

    // Identity merges use an event without a replacement observation.
    await client.query(`
      UPDATE "SourceTransactionRecord" SET "replacementObservationId" = NULL
      WHERE shortcode = 'STR-SYN1';
      UPDATE "SourceTransactionRecord" SET "supersededByEventId" = NULL
      WHERE shortcode = 'STR-SYN1';
      UPDATE "LedgerSourceClaim"
      SET "targetAmountMinor" = 100, "reconciliationDecision" = 'amounts_match',
          "reconciliationNote" = NULL WHERE "sourceKey" = 'fixture-adjusted';
      UPDATE "Ingredient"
      SET "derivedFromIngredientId" = NULL, "yieldFactor" = NULL, "nutritionMode" = NULL
      WHERE shortcode = 'ING-SYN2';
    `);
  });
});
