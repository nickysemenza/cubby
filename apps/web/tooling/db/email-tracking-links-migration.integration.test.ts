import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";

import { MIGRATIONS_FOLDER, migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const PREDECESSOR_MIGRATION = "20261209162555_run_kernel_health_indexes";
const TRACKING_MIGRATION = "20261209215442_email_tracking_links_and_signals";

it("widens Shipment purpose to return, keeps existing parcels, and adds tracking links and Email signals", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
      through: PREDECESSOR_MIGRATION,
    });

    const incomingId = randomUUID();
    const returnId = randomUUID();
    await client.query(
      `INSERT INTO "Entity" ("id", "kind", "shortcode") VALUES
         ($1, 'shipment', 'SHIP-SYN01'),
         ($2, 'shipment', 'SHIP-SYN02')`,
      [incomingId, returnId],
    );
    await client.query(
      `INSERT INTO "Shipment" ("id", "shortcode", "name", "purpose")
       VALUES ($1, 'SHIP-SYN01', 'Synthetic parcel', 'incoming')`,
      [incomingId],
    );
    await expect(
      client.query(
        `INSERT INTO "Shipment" ("id", "shortcode", "name", "purpose")
         VALUES ($1, 'SHIP-SYN02', 'Synthetic return', 'return')`,
        [returnId],
      ),
    ).rejects.toThrow(/Shipment_purpose_check/u);

    await migrateDatabase(db, {
      migrationsFolder: MIGRATIONS_FOLDER,
      through: TRACKING_MIGRATION,
    });

    const { rows: kept } = await client.query<{ purpose: string }>(
      `SELECT purpose FROM "Shipment" WHERE id = $1`,
      [incomingId],
    );
    expect(kept).toEqual([{ purpose: "incoming" }]);
    await client.query(
      `INSERT INTO "Shipment" ("id", "shortcode", "name", "purpose")
       VALUES ($1, 'SHIP-SYN02', 'Synthetic return', 'return')`,
      [returnId],
    );
    await expect(
      client.query(`UPDATE "Shipment" SET purpose = 'sideways' WHERE id = $1`, [
        incomingId,
      ]),
    ).rejects.toThrow(/Shipment_purpose_check/u);

    const { rows: links } = await client.query<{
      status: string;
      attemptCount: number;
    }>(
      `INSERT INTO "ShipmentTrackingLink" ("shipmentId", "url", "portalKind", "expiresAt")
       VALUES ($1, 'https://track.example.invalid/orders/synthetic', 'narvar', now() + interval '14 days')
       RETURNING status, "attemptCount"`,
      [incomingId],
    );
    expect(links).toEqual([{ status: "active", attemptCount: 0 }]);
    await expect(
      client.query(
        `INSERT INTO "ShipmentTrackingLink" ("url", "portalKind", "expiresAt")
         VALUES ('https://track.example.invalid/orders/synthetic', 'narvar', now())`,
      ),
    ).rejects.toThrow(/ShipmentTrackingLink_url_key/u);
    await expect(
      client.query(
        `INSERT INTO "ShipmentTrackingLink" ("url", "portalKind", "status", "expiresAt")
         VALUES ('https://track.example.invalid/other', 'narvar', 'paused', now())`,
      ),
    ).rejects.toThrow(/ShipmentTrackingLink_status_check/u);

    const { rows: columns } = await client.query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns
       WHERE table_name = 'Email' AND column_name = 'structuredSignals'`,
    );
    expect(columns).toEqual([{ data_type: "jsonb" }]);
  });
});
