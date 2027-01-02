import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, it } from "vite-plus/test";

import { migrateDatabase } from "./db-migrate";
import { createPostgresPool } from "./postgres-pool";
import { withMigrationDatabase } from "../test/test-database-lease";

const DRIZZLE_DIR = resolve(import.meta.dirname, "../../drizzle");

function writeCustomMigration(
  dir: string,
  tag: string,
  statements: readonly string[],
) {
  const folder = join(dir, tag);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "migration.sql"),
    statements.join("--> statement-breakpoint\n"),
  );
}

function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  while (current && typeof current === "object") {
    if ("code" in current && typeof current.code === "string") {
      return current.code;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

describe("db-migrate Wave 1 safety (#5293, #5257)", () => {
  it("flushes deferred triggers before later DDL without leaking IMMEDIATE mode into subsequent migrations", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cubby-migrate-deferred-"));
    try {
      // Migration 1: creates a table with a DEFERRABLE INITIALLY DEFERRED
      // constraint trigger and a DEFERRABLE INITIALLY IMMEDIATE FK, and fires
      // a pending deferred trigger event.
      writeCustomMigration(dir, "20261218000001_seed_deferred", [
        `CREATE TABLE parent_item (id int PRIMARY KEY);`,
        `CREATE TABLE deferred_child (id int PRIMARY KEY, parent_id int NOT NULL);`,
        `CREATE TABLE imm_child (
          id int PRIMARY KEY,
          parent_id int NOT NULL REFERENCES parent_item(id) DEFERRABLE INITIALLY IMMEDIATE
        );`,
        `CREATE FUNCTION check_deferred_child() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM parent_item WHERE id = NEW.parent_id) THEN
            RAISE EXCEPTION 'missing parent_item %', NEW.parent_id USING ERRCODE = '23514';
          END IF;
          RETURN NULL;
        END $$;`,
        `CREATE CONSTRAINT TRIGGER deferred_child_check
          AFTER INSERT OR UPDATE ON deferred_child
          DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION check_deferred_child();`,
        `INSERT INTO deferred_child (id, parent_id) VALUES (1, 100);`,
        `INSERT INTO parent_item (id) VALUES (100);`,
      ]);

      // Migration 2:
      // 1. Runs ALTER TABLE / CREATE INDEX on deferred_child (would fail with
      //    SQLSTATE 55006 if migration 1's pending deferred trigger events were not flushed).
      // 2. Inserts a second deferred_child row BEFORE its parent_item (would fail
      //    with 23514 if SET CONSTRAINTS ALL IMMEDIATE had leaked).
      // 3. Creates a brand-new DEFERRABLE INITIALLY DEFERRED constraint trigger
      //    and verifies it starts DEFERRED (child before parent).
      // 4. Verifies imm_child's INITIALLY IMMEDIATE FK is still IMMEDIATE inside
      //    a subtransaction block (catches 23503 immediately on INSERT).
      writeCustomMigration(dir, "20261218000002_ddl_and_deferred_write", [
        `ALTER TABLE deferred_child ADD COLUMN label text;`,
        `CREATE INDEX deferred_child_parent_idx ON deferred_child (parent_id);`,
        `INSERT INTO deferred_child (id, parent_id, label) VALUES (2, 200, 'child-first');`,
        `INSERT INTO parent_item (id) VALUES (200);`,
        `CREATE TABLE late_deferred_child (id int PRIMARY KEY, parent_id int NOT NULL);`,
        `CREATE CONSTRAINT TRIGGER late_deferred_child_check
          AFTER INSERT ON late_deferred_child
          DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION check_deferred_child();`,
        `INSERT INTO late_deferred_child (id, parent_id) VALUES (1, 300);`,
        `INSERT INTO parent_item (id) VALUES (300);`,
        `DO $$
        BEGIN
          BEGIN
            INSERT INTO imm_child (id, parent_id) VALUES (1, 999999);
            RAISE EXCEPTION 'imm_child FK unexpectedly deferred!';
          EXCEPTION WHEN foreign_key_violation THEN
            NULL;
          END;
        END $$;`,
      ]);

      await withMigrationDatabase(async (client) => {
        const db = drizzle({ client, paramsInErrors: true });
        await migrateDatabase(db, { migrationsFolder: dir });

        const rows = await client.query<{ id: number }>(
          `SELECT id FROM deferred_child ORDER BY id`,
        );
        expect(rows.rows.map((r) => r.id)).toEqual([1, 2]);
        const late = await client.query<{ id: number }>(
          `SELECT id FROM late_deferred_child`,
        );
        expect(late.rows.map((r) => r.id)).toEqual([1]);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports real Shipment before ShipmentObservation in a follow-up migration and still rejects invalid final identity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cubby-migrate-shipment-"));
    try {
      cpSync(DRIZZLE_DIR, dir, { recursive: true });

      const userId = "synthetic-migrate-user";
      const captureId = "10101010-1010-4010-8010-101010101010";
      const pkg1Id = "10101010-1010-4010-8010-101010101011";
      const pkg2Id = "10101010-1010-4010-8010-101010101012";
      const ship1Id = "20202020-2020-4020-8020-202020202021";
      const ship2Id = "20202020-2020-4020-8020-202020202022";
      const obs1Id = "30303030-3030-4030-8030-303030303031";
      const obs2Id = "30303030-3030-4030-8030-303030303032";

      // Pending migration A: writes Shipment 1 + Observation 1 (fires deferred Shipment_tracking_period_check).
      writeCustomMigration(dir, "20261218000010_shipment_seed", [
        `INSERT INTO "user" (id, name, email, email_verified) VALUES ('${userId}', 'Synthetic', 'syn@example.test', true);`,
        `INSERT INTO "ShipmentSourceCapture" (id, "sourceKey", source, checksum, "actorUserId")
         VALUES ('${captureId}', 'syn:mig:1', '{"kind":"tracking_page","url":"https://example.test/t","capturedAt":"2026-06-01T12:00:00Z"}'::jsonb, 'syn-mig-chk', '${userId}');`,
        `INSERT INTO "Entity" (id, kind, shortcode) VALUES ('${ship1Id}', 'shipment', 'SHIP-MIG1');`,
        `INSERT INTO "Shipment" (id, shortcode, name, "trackingNumber", purpose)
         VALUES ('${ship1Id}', 'SHIP-MIG1', 'Synthetic 1', '1Z999AA10123456701', 'incoming');`,
        `INSERT INTO "ShipmentSourcePackage" (id, "sourceKey", "packageKey", "shipmentId")
         VALUES ('${pkg1Id}', 'syn:mig:1', 'pkg-1', '${ship1Id}');`,
        `INSERT INTO "ShipmentObservation" (id, "shipmentId", "sourceCaptureId", "sourceKey", "sourcePackageId", "occurrenceKey", fingerprint, event, "firstSeenAt", "lastSeenAt")
         VALUES ('${obs1Id}', '${ship1Id}', '${captureId}', 'syn:mig:1', '${pkg1Id}', 'occ-1', 'fp-1', '{"status":"label_created","time":{"kind":"date","value":"2026-06-01"},"timeBasis":"carrier_event"}'::jsonb, now(), now());`,
      ]);

      // Pending migration B: adds an index on Shipment (needs flush!) AND inserts Shipment 2 BEFORE its Observation 2.
      writeCustomMigration(dir, "20261218000011_shipment_index_and_write", [
        `CREATE INDEX "Shipment_synthetic_mig_idx" ON "Shipment" (purpose);`,
        `INSERT INTO "Entity" (id, kind, shortcode) VALUES ('${ship2Id}', 'shipment', 'SHIP-MIG2');`,
        `INSERT INTO "Shipment" (id, shortcode, name, "trackingNumber", purpose)
         VALUES ('${ship2Id}', 'SHIP-MIG2', 'Synthetic 2', '1Z999AA10123456702', 'incoming');`,
        `INSERT INTO "ShipmentSourcePackage" (id, "sourceKey", "packageKey", "shipmentId")
         VALUES ('${pkg2Id}', 'syn:mig:1', 'pkg-2', '${ship2Id}');`,
        `INSERT INTO "ShipmentObservation" (id, "shipmentId", "sourceCaptureId", "sourceKey", "sourcePackageId", "occurrenceKey", fingerprint, event, "firstSeenAt", "lastSeenAt")
         VALUES ('${obs2Id}', '${ship2Id}', '${captureId}', 'syn:mig:1', '${pkg2Id}', 'occ-2', 'fp-2', '{"status":"in_transit","time":{"kind":"date","value":"2026-06-02"},"timeBasis":"carrier_event"}'::jsonb, now(), now());`,
      ]);

      await withMigrationDatabase(async (client) => {
        const db = drizzle({ client, paramsInErrors: true });
        await migrateDatabase(db, { migrationsFolder: dir });
        const shipments = await client.query<{ shortcode: string }>(
          `SELECT shortcode FROM "Shipment" WHERE shortcode IN ('SHIP-MIG1', 'SHIP-MIG2') ORDER BY shortcode`,
        );
        expect(shipments.rows.map((r) => r.shortcode)).toEqual([
          "SHIP-MIG1",
          "SHIP-MIG2",
        ]);
      });

      // Now add migration C that writes an INVALID Shipment with no observation (no date period):
      // it MUST fail with 23514 and roll back its receipt.
      const badShipId = "20202020-2020-4020-8020-202020202099";
      writeCustomMigration(dir, "20261218000012_invalid_shipment", [
        `INSERT INTO "Entity" (id, kind, shortcode) VALUES ('${badShipId}', 'shipment', 'SHIP-BAD1');`,
        `INSERT INTO "Shipment" (id, shortcode, name, "trackingNumber", purpose)
         VALUES ('${badShipId}', 'SHIP-BAD1', 'Invalid Without Obs', '1Z999AA10123456799', 'incoming');`,
      ]);

      await withMigrationDatabase(async (client) => {
        const db = drizzle({ client, paramsInErrors: true });
        await migrateDatabase(db, {
          migrationsFolder: dir,
          through: "20261218000011_shipment_index_and_write",
        });
        let invalidError: unknown;
        try {
          await migrateDatabase(db, { migrationsFolder: dir });
        } catch (error) {
          invalidError = error;
        }
        expect(invalidError).toBeInstanceOf(Error);
        expect(pgErrorCode(invalidError)).toBe("23514");

        const receipt = await client.query<{ name: string }>(
          `SELECT name FROM drizzle.__drizzle_migrations WHERE name = '20261218000012_invalid_shipment'`,
        );
        expect(receipt.rows).toEqual([]);
        const badShip = await client.query<{ id: string }>(
          `SELECT id FROM "Shipment" WHERE id = '${badShipId}'`,
        );
        expect(badShip.rows).toEqual([]);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces finite server-side timeout and rolls back statements and receipts without retrying", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cubby-migrate-timeout-"));
    try {
      writeCustomMigration(dir, "20261218000020_slow_migration", [
        `CREATE TABLE timeout_probe (id int PRIMARY KEY);`,
        `INSERT INTO timeout_probe (id) VALUES (1);`,
        `SELECT pg_sleep(2);`,
      ]);

      await withMigrationDatabase(async (client) => {
        const db = drizzle({ client, paramsInErrors: true });
        let attempts = 0;
        const originalTransaction = db.transaction.bind(db);
        const countedDb: typeof db = Object.assign(Object.create(db), {
          transaction: ((...args: Parameters<typeof db.transaction>) => {
            attempts += 1;
            return originalTransaction(...args);
          }) as typeof db.transaction,
        });
        const started = performance.now();
        let timeoutError: unknown;
        try {
          await migrateDatabase(countedDb, {
            migrationsFolder: dir,
            timeoutMs: 250,
            lockRetryDelayMs: 0,
          });
        } catch (error) {
          timeoutError = error;
        }
        const elapsed = performance.now() - started;
        expect(timeoutError).toBeInstanceOf(Error);
        expect(pgErrorCode(timeoutError)).toBe("57014");
        expect(attempts).toBe(1);
        expect(elapsed).toBeLessThan(1500);

        const table = await client.query<{ exists: boolean }>(
          `SELECT to_regclass('public.timeout_probe') IS NOT NULL AS exists`,
        );
        expect(table.rows[0]?.exists).toBe(false);
        const receipt = await client.query<{ exists: boolean }>(
          `SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS exists`,
        );
        expect(receipt.rows[0]?.exists).toBe(false);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flushes explicitly deferred INITIALLY IMMEDIATE constraints while preserving INITIALLY DEFERRED and ignoring inaccessible schemas", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cubby-migrate-explicit-defer-"));
    try {
      writeCustomMigration(dir, "20261218000030_create_mixed_fks", [
        `CREATE TABLE mix_parent (id int PRIMARY KEY);`,
        `CREATE TABLE mix_imm_child (
          id int PRIMARY KEY,
          parent_id int NOT NULL,
          CONSTRAINT mix_imm_fk FOREIGN KEY (parent_id) REFERENCES mix_parent(id) DEFERRABLE INITIALLY IMMEDIATE
        );`,
        `CREATE TABLE mix_def_child (
          id int PRIMARY KEY,
          parent_id int NOT NULL,
          CONSTRAINT mix_def_fk FOREIGN KEY (parent_id) REFERENCES mix_parent(id) DEFERRABLE INITIALLY DEFERRED
        );`,
        // Explicitly defer an INITIALLY IMMEDIATE FK in Migration A and queue a trigger event.
        `SET CONSTRAINTS mix_imm_fk DEFERRED;`,
        `INSERT INTO mix_imm_child (id, parent_id) VALUES (1, 100);`,
        `INSERT INTO mix_parent (id) VALUES (100);`,
      ]);
      writeCustomMigration(dir, "20261218000031_alter_and_use_deferred", [
        // Would fail with 55006 if flushDeferredConstraints did not flush mix_imm_fk!
        `ALTER TABLE mix_imm_child ADD COLUMN note text;`,
        // mix_def_fk must STILL be DEFERRED so child-before-parent insert succeeds!
        `INSERT INTO mix_def_child (id, parent_id) VALUES (1, 200);`,
        `INSERT INTO mix_parent (id) VALUES (200);`,
      ]);

      await withMigrationDatabase(async (client) => {
        // Also create an accessible schema NOT on search_path with a deferred FK,
        // and verify flushing clears queued events there too (no 55006).
        await client.query(`
          CREATE SCHEMA aux_other;
          CREATE TABLE aux_other.p (id int PRIMARY KEY);
          CREATE TABLE aux_other.c (
            id int PRIMARY KEY,
            pid int REFERENCES aux_other.p(id) DEFERRABLE INITIALLY DEFERRED
          );
        `);
        writeCustomMigration(dir, "20261218000032_aux_schema_deferred", [
          `INSERT INTO aux_other.c (id, pid) VALUES (1, 900);`,
          `INSERT INTO aux_other.p (id) VALUES (900);`,
        ]);
        writeCustomMigration(dir, "20261218000033_aux_schema_alter", [
          `ALTER TABLE aux_other.c ADD COLUMN label text;`,
        ]);

        const db = drizzle({ client, paramsInErrors: true });
        await migrateDatabase(db, {
          migrationsFolder: dir,
          lockRetryDelayMs: 0,
        });

        const { rows } = await client.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM mix_def_child`,
        );
        expect(rows[0]?.cnt).toBe(1);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bounds pool checkout wait with the migration deadline when all pool clients are busy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cubby-migrate-pool-timeout-"));
    try {
      writeCustomMigration(dir, "20261218000040_noop", [`SELECT 1;`]);
      await withMigrationDatabase(async () => {
        const fakeBusyPoolDb = {
          transaction: () => new Promise(() => {}),
        } as unknown as Parameters<typeof migrateDatabase>[0];
        const started = performance.now();
        await expect(
          migrateDatabase(fakeBusyPoolDb, {
            migrationsFolder: dir,
            timeoutMs: 120,
            lockRetryDelayMs: 0,
          }),
        ).rejects.toThrow(/timed out/i);
        expect(performance.now() - started).toBeLessThan(1000);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes two concurrent migrateDatabase calls on a pending CREATE OR REPLACE TRIGGER migration into one receipt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cubby-migrate-concurrent-"));
    try {
      writeCustomMigration(dir, "20261218000050_concurrent_base", [
        `CREATE TABLE concurrent_trigger_target (id int PRIMARY KEY);`,
        `CREATE FUNCTION concurrent_trigger_noop() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RETURN NEW; END $$;`,
      ]);

      await withMigrationDatabase(async (client, databaseUrl) => {
        const baseDb = drizzle({ client, paramsInErrors: true });
        await migrateDatabase(baseDb, { migrationsFolder: dir });

        writeCustomMigration(dir, "20261218000051_concurrent_trigger", [
          `SELECT pg_sleep(0.15);`,
          `CREATE OR REPLACE TRIGGER concurrent_trigger_check
            AFTER INSERT ON concurrent_trigger_target
            FOR EACH ROW EXECUTE FUNCTION concurrent_trigger_noop();`,
        ]);

        const poolA = createPostgresPool({ connectionString: databaseUrl });
        const poolB = createPostgresPool({ connectionString: databaseUrl });
        try {
          const dbA = drizzle({ client: poolA, paramsInErrors: true });
          const dbB = drizzle({ client: poolB, paramsInErrors: true });
          await Promise.all([
            migrateDatabase(dbA, {
              migrationsFolder: dir,
              lockRetryDelayMs: 50,
            }),
            migrateDatabase(dbB, {
              migrationsFolder: dir,
              lockRetryDelayMs: 50,
            }),
          ]);
        } finally {
          await Promise.all([poolA.end(), poolB.end()]);
        }

        const receipts = await client.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations WHERE name = '20261218000051_concurrent_trigger'`,
        );
        expect(receipts.rows[0]?.count).toBe(1);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a dropped -- cubby:post-tx-index dropped after a later DROP INDEX or DROP TABLE migration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cubby-migrate-post-tx-drop-"));
    try {
      writeCustomMigration(dir, "20261218000060_create_post_tx_indexes", [
        `CREATE TABLE "PostTxDropIndexTarget" (id int PRIMARY KEY, code text NOT NULL);`,
        `-- cubby:post-tx-index\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "PostTxDropIndexTarget_code_idx" ON "PostTxDropIndexTarget" ("code");`,
        `CREATE TABLE "PostTxDropTableTarget" (id int PRIMARY KEY, label text NOT NULL);`,
        `-- cubby:post-tx-index\nCREATE INDEX CONCURRENTLY IF NOT EXISTS "PostTxDropTableTarget_label_idx" ON "PostTxDropTableTarget" ("label");`,
      ]);
      writeCustomMigration(dir, "20261218000061_drop_post_tx_indexes", [
        `DROP INDEX IF EXISTS "PostTxDropIndexTarget_code_idx";`,
        `DROP TABLE IF EXISTS "PostTxDropTableTarget";`,
      ]);

      await withMigrationDatabase(async (client, databaseUrl) => {
        const pool = createPostgresPool({ connectionString: databaseUrl });
        try {
          const db = drizzle({ client: pool, paramsInErrors: true });
          // First migrate through Migration 1 and confirm both post-tx indexes build cleanly.
          await migrateDatabase(db, {
            migrationsFolder: dir,
            through: "20261218000060_create_post_tx_indexes",
          });
          const built = await client.query<{
            idx1: string | null;
            idx2: string | null;
          }>(`
            SELECT
              to_regclass('"PostTxDropIndexTarget_code_idx"')::text AS idx1,
              to_regclass('"PostTxDropTableTarget_label_idx"')::text AS idx2
          `);
          expect(built.rows[0]?.idx1).toBe('"PostTxDropIndexTarget_code_idx"');
          expect(built.rows[0]?.idx2).toBe('"PostTxDropTableTarget_label_idx"');

          // Advance through Migration 2, then re-run migrateDatabase; both dropped indexes must stay gone.
          await migrateDatabase(db, { migrationsFolder: dir });
          await migrateDatabase(db, { migrationsFolder: dir });
          const afterDrop = await client.query<{
            idx1: string | null;
            idx2: string | null;
            tbl2: string | null;
          }>(`
            SELECT
              to_regclass('"PostTxDropIndexTarget_code_idx"')::text AS idx1,
              to_regclass('"PostTxDropTableTarget_label_idx"')::text AS idx2,
              to_regclass('"PostTxDropTableTarget"')::text AS tbl2
          `);
          expect(afterDrop.rows[0]).toEqual({
            idx1: null,
            idx2: null,
            tbl2: null,
          });
        } finally {
          await pool.end();
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
