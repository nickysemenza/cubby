import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { withMigrationDatabase } from "../test/test-database-lease";
import { migrateThrough } from "./migration-test-helpers";

const PREDECESSOR = "20261230162120_drop_standing_rule";
const MIGRATION = "20261230174241_archive_shipment_header_log";

it("keeps every header row in the archive and drops the lock rows", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    const rows = async (table: string) =>
      (await client.query(`SELECT * FROM ${table} ORDER BY "packageKey"`)).rows;

    await migrateThrough(db, PREDECESSOR);
    await client.query(`
      INSERT INTO "ShipmentPackageObservation"
        ("scopeKey", "sourceKey", "packageKey", "actorUserId", "values", manual)
      VALUES
        ('shipment:synthetic', 'manual', 'first', 'synthetic-user', '{"name":"Synthetic parcel"}', true),
        ('shipment:synthetic', 'email:synthetic', 'second', NULL, '{"purchaseId":null}', false);
      INSERT INTO "ShipmentIdentityLock" (key, revision) VALUES ('tracking:SYNTHETIC', 3);
    `);
    const before = await rows('"ShipmentPackageObservation"');
    expect(before).toHaveLength(2);

    await migrateThrough(db, MIGRATION);
    await migrateThrough(db, MIGRATION);

    expect(await rows('archive."ShipmentPackageObservation"')).toEqual(before);
    const { rows: left } = await client.query(
      `SELECT to_regclass('"ShipmentPackageObservation"') AS log,
              to_regclass('"ShipmentIdentityLock"') AS lock`,
    );
    expect(left).toEqual([{ log: null, lock: null }]);
  });
});
