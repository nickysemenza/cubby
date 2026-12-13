import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

it("carries live retailer keys over as member keys and archives the retired table", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      through: "20261213001919_retire_retailer_crawler_evidence",
    });
    await client.query(`INSERT INTO "Entity" (id,kind,shortcode) VALUES
      (gen_random_uuid(),'vendor','VEN-ABCDE'),(gen_random_uuid(),'ledgerParty','LPY-ABCDE'),
      (gen_random_uuid(),'vendorAccount','VACCT-ABCDE')`);
    await client.query(
      `INSERT INTO "user" (id,name,email) VALUES ('synthetic-user','Synthetic user','synthetic@example.invalid')`,
    );
    await client.query(`
      WITH seller AS (INSERT INTO "Vendor" (id,shortcode,name) SELECT id,shortcode,'Synthetic seller' FROM "Entity" WHERE shortcode='VEN-ABCDE' RETURNING id),
      party AS (INSERT INTO "LedgerParty" (id,shortcode,name,kind) SELECT id,shortcode,'Synthetic member','member' FROM "Entity" WHERE shortcode='LPY-ABCDE' RETURNING id)
      INSERT INTO "VendorAccount" (id,shortcode,"vendorId","ledgerPartyId")
      SELECT e.id,e.shortcode,seller.id,party.id FROM seller,party,"Entity" e WHERE e.shortcode='VACCT-ABCDE'`);
    const grants = await client.query(`
      INSERT INTO "RetailerCaptureGrant" ("userId","ledgerPartyId","vendorId","vendorAccountId",retailer,"tokenHash","captureCount","lastCaptureAt","revokedAt")
      SELECT 'synthetic-user',"ledgerPartyId","vendorId",id,'amazon',repeat(k,64),3,
        CASE WHEN k='a' THEN timestamp '2026-01-02 03:04:05' END,
        CASE WHEN k='b' THEN now() END
      FROM "VendorAccount", (VALUES ('a'),('b')) AS keys(k)
      RETURNING *`);

    await migrateDatabase(db, { through: "20261213175931_browser_companion" });

    expect(
      (
        await client.query(
          "SELECT to_regclass($1) AS public, to_regclass($2) AS archived",
          ['public."RetailerCaptureGrant"', 'archive."RetailerCaptureGrant"'],
        )
      ).rows,
    ).toEqual([{ public: null, archived: 'archive."RetailerCaptureGrant"' }]);
    expect(
      (
        await client.query(
          'SELECT * FROM archive."RetailerCaptureGrant" ORDER BY "tokenHash"',
        )
      ).rows,
    ).toEqual(
      grants.rows.toSorted((a, b) => a.tokenHash.localeCompare(b.tokenHash)),
    );
    expect(
      (
        await client.query(
          `SELECT count(*)::int AS n FROM pg_constraint
          WHERE conrelid = 'archive."RetailerCaptureGrant"'::regclass AND contype = 'f'`,
        )
      ).rows,
    ).toEqual([{ n: 0 }]);

    // Only the live key carries over; a connected extension keeps its token.
    const live = grants.rows.find((row) => row.revokedAt === null);
    expect(
      (
        await client.query(
          `SELECT "userId","ledgerPartyId","tokenHash","captureCount","lastCaptureAt","revokedAt","grantedOrigins"
          FROM "BrowserCompanionGrant"`,
        )
      ).rows,
    ).toEqual([
      {
        userId: "synthetic-user",
        ledgerPartyId: live.ledgerPartyId,
        tokenHash: "a".repeat(64),
        captureCount: 3,
        lastCaptureAt: live.lastCaptureAt,
        revokedAt: null,
        grantedOrigins: [],
      },
    ]);
    expect(
      (
        await client.query(
          `SELECT "browserPassiveCaptureOverride","browserQuietBackfillOverride","browserBackgroundFetchOverride" FROM "VendorAccount"`,
        )
      ).rows,
    ).toEqual([
      {
        browserPassiveCaptureOverride: null,
        browserQuietBackfillOverride: null,
        browserBackgroundFetchOverride: null,
      },
    ]);
  });
});
