import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

it("preserves pending covers without enrolling historical Products or granting access", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      through: "20261211234151_fix_dashboard_stuck_runs_indexes",
    });
    const pending = await client.query(`WITH prior AS (
 INSERT INTO "Entity" (id,kind,shortcode) VALUES(gen_random_uuid(),'product','PRD-ABCDE') RETURNING id)
 INSERT INTO "ProductCoverLookup" ("productId",gtin,"lookupCode","galleryFingerprint",attempts,"nextAttemptAt")
 SELECT id,'00012345678905','012345678905','synthetic',1,now() FROM prior RETURNING *`);
    await migrateDatabase(db, {
      through: "20261212082215_product_catalog_lookup",
    });
    await migrateDatabase(db, {
      through: "20261212173809_retailer_order_summary",
    });
    expect(
      (await client.query('SELECT * FROM "RetailerOrderSummary"')).rows,
    ).toEqual([]);
    expect(
      (await client.query('SELECT * FROM "ProductCoverLookup"')).rows,
    ).toEqual(pending.rows);
    expect(
      (await client.query('SELECT * FROM "RetailerCaptureGrant"')).rows,
    ).toEqual([]);
    expect(
      (await client.query('SELECT * FROM "ProductCatalogLookup"')).rows,
    ).toEqual([]);
  });
});
