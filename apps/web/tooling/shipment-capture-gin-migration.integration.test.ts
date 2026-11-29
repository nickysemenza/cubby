import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vitest";

import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "./test-database-lease";

it("preserves retained shipment captures while draining and disabling the text index pending list", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      through: "20261129194027_shipment_recordkey_adoption",
    });
    await client.query("CREATE EXTENSION IF NOT EXISTS pgstattuple");
    await client.query(
      `INSERT INTO "user" (id, name, email) VALUES ('synthetic-capture-member', 'Synthetic member', 'capture@example.test')`,
    );
    await client.query(
      `INSERT INTO "ShipmentSourceCapture" ("sourceKey", checksum, "originalContent", source, "actorUserId")
       SELECT 'synthetic:capture:' || n, md5(n::text),
         jsonb_build_object('bodyText', 'Synthetic tracking SYNTHETIC123456789 ' ||
           (SELECT string_agg(md5(n::text || ':' || g), ' ') FROM generate_series(1, 100) g)),
         jsonb_build_object('kind', 'tracking_page', 'url', 'https://carrier.example.test/track/' || n),
         'synthetic-capture-member'
       FROM generate_series(1, 20) n`,
    );
    const before = await client.query(
      'SELECT * FROM "ShipmentSourceCapture" ORDER BY id',
    );
    const indexBefore = await client.query(
      `SELECT c.oid, c.reloptions, pg_get_indexdef(c.oid) AS definition FROM pg_class c WHERE c.oid = '"ShipmentSourceCapture_text_gin_idx"'::regclass`,
    );
    const pendingBefore = await client.query(
      `SELECT pending_pages FROM pgstatginindex('"ShipmentSourceCapture_text_gin_idx"'::regclass)`,
    );
    expect(Number(pendingBefore.rows[0].pending_pages)).toBeGreaterThan(0);
    await migrateDatabase(db, {
      through: "20261129200156_shipment_capture_gin_fastupdate",
    });
    const indexAfter = await client.query(
      `SELECT c.oid, c.reloptions, pg_get_indexdef(c.oid) AS definition FROM pg_class c WHERE c.oid = '"ShipmentSourceCapture_text_gin_idx"'::regclass`,
    );
    expect(indexAfter.rows[0].oid).toBe(indexBefore.rows[0].oid);
    expect(indexAfter.rows[0].reloptions).toEqual(["fastupdate=off"]);
    expect(
      indexAfter.rows[0].definition.replace(" WITH (fastupdate=off)", ""),
    ).toBe(indexBefore.rows[0].definition);
    expect(
      (await client.query('SELECT * FROM "ShipmentSourceCapture" ORDER BY id'))
        .rows,
    ).toEqual(before.rows);
    expect(
      (
        await client.query(
          `SELECT pending_pages FROM pgstatginindex('"ShipmentSourceCapture_text_gin_idx"'::regclass)`,
        )
      ).rows,
    ).toEqual([{ pending_pages: 0 }]);
    await client.query(
      `INSERT INTO "ShipmentSourceCapture" ("sourceKey", checksum, source, "actorUserId") VALUES
       ('synthetic:after', 'synthetic-after-checksum', '{"kind":"tracking_page","content":"SYNTHETIC987654321"}', 'synthetic-capture-member')`,
    );
    expect(
      (
        await client.query(
          `SELECT pending_pages FROM pgstatginindex('"ShipmentSourceCapture_text_gin_idx"'::regclass)`,
        )
      ).rows,
    ).toEqual([{ pending_pages: 0 }]);
  });
});
