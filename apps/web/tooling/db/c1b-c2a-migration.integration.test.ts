import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const DRIZZLE_DIR = resolve(import.meta.dirname, "../../drizzle");
const RETIRE_MIGRATION =
  "20261219075836_retire_run_operation_and_email_triggers";

it("migrates populated predecessor RunOperation rows to STORED generated columns and retires email/name triggers cleanly", async () => {
  const predecessorDir = mkdtempSync(join(tmpdir(), "cubby-c1b-predecessor-"));
  for (const entry of readdirSync(DRIZZLE_DIR)) {
    if (entry === RETIRE_MIGRATION) continue;
    cpSync(join(DRIZZLE_DIR, entry), join(predecessorDir, entry), {
      recursive: true,
    });
  }

  try {
    await withMigrationDatabase(async (client) => {
      const db = drizzle({ client, paramsInErrors: true });
      await migrateDatabase(db, { migrationsFolder: predecessorDir });

      const partyId = "11111111-1111-4111-8111-111111111111";
      const runId = "66666666-6666-4666-8666-666666666666";
      const targetA = "33333333-3333-4333-8333-333333333331";
      const targetB = "33333333-3333-4333-8333-333333333332";

      await client.query(`
        SELECT set_config('cubby.derived_capture', 'off', true);
        INSERT INTO "Entity" (id, kind, shortcode) VALUES
          ('${partyId}', 'ledgerParty', 'LPY-MIG1'),
          ('${runId}', 'run', 'RUN-MIG1');
        INSERT INTO "LedgerParty" (id, shortcode, name, kind)
        VALUES ('${partyId}', 'LPY-MIG1', 'Synthetic Migration Member', 'member');
        INSERT INTO "user" (id, name, email, email_verified)
        VALUES ('syn-mig-user', 'Synthetic User', 'syn-mig@example.test', true);
        INSERT INTO "Run" (id, shortcode, "ledgerPartyId", "actorLedgerPartyShortcode", "actorUserId", "actorEmail", "actorName", purpose, status, trigger, "coordinatorModel")
        VALUES ('${runId}', 'RUN-MIG1', '${partyId}', 'LPY-MIG1', 'syn-mig-user', 'syn-mig@example.test', 'synthetic', 'mail_import', 'completed', 'manual', 'synthetic-model');
      `);

      // Seed predecessor rows covering every trigger edge case.
      await client.query(
        `
        INSERT INTO "RunOperation" ("runId", "operationId", kind, "inputFingerprint", state, result) VALUES
          ($1::uuid, 'op-null', 'target_outcome', 'fp-1', 'completed', NULL),
          ($1::uuid, 'op-array', 'target_outcome', 'fp-2', 'completed', '[]'::jsonb),
          ($1::uuid, 'op-scalar', 'target_outcome', 'fp-3', 'completed', '"text"'::jsonb),
          ($1::uuid, 'op-bad-uuid', 'target_outcome', 'fp-4', 'completed', '{"target":{"entityKind":"email","entityId":"not-a-uuid"},"mailOutcome":null}'::jsonb),
          ($1::uuid, 'op-upper-uuid', 'target_outcome', 'fp-5', 'completed', '{"target":{"entityKind":"email","entityId":"AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"},"mailOutcome":false}'::jsonb),
          ($1::uuid, 'op-empty-kind', 'target_outcome', 'fp-6', 'completed', '{"target":{"entityKind":"","entityId":"${targetA}"},"mailOutcome":{}}'::jsonb),
          ($1::uuid, 'op-valid', 'target_outcome', 'fp-7', 'completed', '{"target":{"entityKind":"email","entityId":"${targetA}"},"mailOutcome":{"id":"mo-valid","outcome":"linked"}}'::jsonb),
          ($1::uuid, 'op-purchaser', 'target_outcome', 'fp-8', 'completed', '{"target":{"entityKind":"email","entityId":"${targetB}"},"mailOutcome":{"id":"mo-purch","purchaserGroup":"syn-pg"}}'::jsonb)
        `,
        [runId],
      );

      const before = await client.query(`
        SELECT "operationId", "targetEntityId", "targetEntityKind", "hasMailOutcome"
        FROM "RunOperation"
        ORDER BY "operationId"
      `);

      // Apply the retirement migration on top of populated predecessor rows.
      await migrateDatabase(db, { migrationsFolder: DRIZZLE_DIR });

      const after = await client.query(`
        SELECT "operationId", "targetEntityId", "targetEntityKind", "hasMailOutcome"
        FROM "RunOperation"
        ORDER BY "operationId"
      `);
      expect(after.rows).toEqual(before.rows);

      // Verify all 4 partial indexes are rebuilt and valid.
      const indexes = await client.query<{ name: string; valid: boolean }>(`
        SELECT c.relname AS name, i.indisvalid AS valid
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN pg_class t ON t.oid = i.indrelid
        WHERE t.relname = 'RunOperation'
          AND c.relname IN (
            'RunOperation_mail_outcome_target_idx',
            'RunOperation_mail_purchaser_outcome_idx',
            'RunOperation_completed_target_typed_idx',
            'RunOperation_mail_outcome_id_key'
          )
        ORDER BY c.relname
      `);
      expect(indexes.rows).toEqual([
        { name: "RunOperation_completed_target_typed_idx", valid: true },
        { name: "RunOperation_mail_outcome_id_key", valid: true },
        { name: "RunOperation_mail_outcome_target_idx", valid: true },
        { name: "RunOperation_mail_purchaser_outcome_idx", valid: true },
      ]);

      // Verify retired triggers and functions are absent.
      const retiredTriggers = await client.query(`
        SELECT tgname FROM pg_trigger
        WHERE tgname IN ('RunOperation_sync_target', 'Email_tracking_ref_sync', 'EmailCandidateObservation_preview_state_sync')
      `);
      expect(retiredTriggers.rows).toEqual([]);

      const retiredFunctions = await client.query(`
        SELECT proname FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND proname IN ('run_operation_sync_target', 'email_tracking_ref_sync', 'email_preview_state_sync', 'name_match_keys')
      `);
      expect(retiredFunctions.rows).toEqual([]);

      // Post-migration INSERT & UPDATE compute generated columns identically without triggers.
      const inserted = await client.query(
        `INSERT INTO "RunOperation" ("runId", "operationId", kind, "inputFingerprint", state, result)
         VALUES ($1::uuid, 'op-post', 'target_outcome', 'fp-post', 'completed',
           '{"target":{"entityKind":"email","entityId":"${targetA}"},"mailOutcome":{"id":"mo-post","outcome":"linked"}}'::jsonb)
         RETURNING "targetEntityId", "targetEntityKind", "hasMailOutcome"`,
        [runId],
      );
      expect(inserted.rows).toEqual([
        {
          targetEntityId: targetA,
          targetEntityKind: "email",
          hasMailOutcome: true,
        },
      ]);

      const updated = await client.query(
        `UPDATE "RunOperation"
         SET result = '{"target":{"entityKind":"purchase","entityId":"${targetB}"}}'::jsonb
         WHERE "runId" = $1::uuid AND "operationId" = 'op-post'
         RETURNING "targetEntityId", "targetEntityKind", "hasMailOutcome"`,
        [runId],
      );
      expect(updated.rows).toEqual([
        {
          targetEntityId: targetB,
          targetEntityKind: "purchase",
          hasMailOutcome: false,
        },
      ]);
    });
  } finally {
    rmSync(predecessorDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);
