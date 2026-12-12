import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { MIGRATIONS_FOLDER, migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const BEFORE_COLLAPSE = "20261207224435_add_planting_planned_transplant_on";
const COLLAPSE_MIGRATION =
  "20261207232818_collapse_source_occurrence_into_source_transaction_record";

it("repoints sourceOccurrence audit history to the anchor record through supersession chains", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
      through: BEFORE_COLLAPSE,
    });

    const importId = randomUUID();
    const live = randomUUID();
    const superseded = randomUUID();
    const supersededTwice = randomUUID();
    const orphan = randomUUID();
    const record = randomUUID();

    await client.query(
      `INSERT INTO "user" ("id", "name", "email")
       VALUES ('synthetic-user', 'Synthetic Member', 'synthetic@example.com')`,
    );
    await client.query(
      `INSERT INTO "ExternalSource" ("slug", "label") VALUES ('synthetic-bank', 'Synthetic Bank')
       ON CONFLICT DO NOTHING`,
    );
    await client.query(
      `INSERT INTO "Entity" ("id", "kind", "shortcode") VALUES
         ($1, 'transactionImport', 'TIM-TEST1'),
         ($2, 'sourceOccurrence', 'SOC-TEST1'),
         ($3, 'sourceOccurrence', 'SOC-TEST2'),
         ($4, 'sourceOccurrence', 'SOC-TEST3'),
         ($5, 'sourceOccurrence', 'SOC-TEST4'),
         ($6, 'sourceTransactionRecord', 'STR-TEST1')`,
      [importId, live, superseded, supersededTwice, orphan, record],
    );
    await client.query(
      `INSERT INTO "TransactionImport" ("id", "shortcode", "source", "label", "fingerprint")
       VALUES ($1, 'TIM-TEST1', 'synthetic-bank', 'Synthetic import', 'synthetic-fingerprint')`,
      [importId],
    );
    await client.query(
      `INSERT INTO "SourceOccurrence" (
         "id", "shortcode", "source", "identityKind", "identityScope",
         "providerIdentity", "supersededByOccurrenceId", "identityProof", "deletedAt"
       ) VALUES
         ($1, 'SOC-TEST1', 'synthetic-bank', 'provider', 'synthetic', 'p-live', NULL, '{}'::jsonb, NULL),
         ($2, 'SOC-TEST2', 'synthetic-bank', 'provider', 'synthetic', 'p-old', $1, '{}'::jsonb, now()),
         ($3, 'SOC-TEST3', 'synthetic-bank', 'provider', 'synthetic', 'p-older', $2, '{}'::jsonb, now()),
         ($4, 'SOC-TEST4', 'synthetic-bank', 'legacy', 'legacy:synthetic', NULL, NULL, '{}'::jsonb, now())`,
      [live, superseded, supersededTwice, orphan],
    );
    await client.query(
      `INSERT INTO "SourceTransactionRecord" (
         "id", "shortcode", "occurrenceId", "factFingerprint", "batchId", "source",
         "accountDescriptor", "statementDate", "amountMinor", "providerAmountMinor", "rawDescription"
       ) VALUES ($1, 'STR-TEST1', $2, 'synthetic-facts', $3, 'synthetic-bank',
         'Synthetic card', '2026-12-01', -1234, -1234, 'SYNTHETIC MERCHANT')`,
      [record, live, importId],
    );
    await client.query(
      `UPDATE "SourceOccurrence" SET "currentObservationId" = $1 WHERE "id" = $2`,
      [record, live],
    );
    await client.query(
      `INSERT INTO "AuditLog" ("entityKind", "entityId", "action", "userId", "channel") VALUES
         ('sourceOccurrence', $1, 'create', 'synthetic-user', 'system'),
         ('sourceOccurrence', $2, 'update', 'synthetic-user', 'system'),
         ('sourceOccurrence', $3, 'update', 'synthetic-user', 'system'),
         ('sourceOccurrence', $4, 'update', 'synthetic-user', 'system')`,
      [live, superseded, supersededTwice, orphan],
    );
    await client.query(
      `INSERT INTO "AiUsage" ("feature", "provider", "model", "operation", "durationMs", "entityKind", "entityId")
       VALUES ('synthetic', 'synthetic', 'synthetic', 'synthetic', 1, 'sourceOccurrence', $1)`,
      [supersededTwice],
    );

    await migrateDatabase(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
      through: COLLAPSE_MIGRATION,
    });

    const { rows: audits } = await client.query<{
      entityKind: string;
      entityId: string;
      action: string;
    }>(
      `SELECT "entityKind", "entityId", "action" FROM "AuditLog" ORDER BY "action"`,
    );
    expect(audits).toEqual([
      {
        entityKind: "sourceTransactionRecord",
        entityId: record,
        action: "create",
      },
      {
        entityKind: "sourceTransactionRecord",
        entityId: record,
        action: "update",
      },
      {
        entityKind: "sourceTransactionRecord",
        entityId: record,
        action: "update",
      },
    ]);

    const { rows: usage } = await client.query<{
      entityKind: string;
      entityId: string;
    }>(`SELECT "entityKind", "entityId" FROM "AiUsage"`);
    expect(usage).toEqual([
      { entityKind: "sourceTransactionRecord", entityId: record },
    ]);

    const { rows: leftovers } = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "Entity" WHERE "kind" = 'sourceOccurrence'`,
    );
    expect(leftovers[0]?.count).toBe(0);

    const { rows: anchors } = await client.query<{ eventId: string }>(
      `SELECT "eventId" FROM "SourceTransactionRecord" WHERE "id" = $1`,
      [record],
    );
    expect(anchors[0]?.eventId).toBe(record);
  });
});
