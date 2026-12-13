import { drizzle } from "drizzle-orm/node-postgres";
import { expect, it } from "vite-plus/test";
import { migrateDatabase } from "./db-migrate";
import { withMigrationDatabase } from "../test/test-database-lease";

const retired = [
  "RetailerOrderSummary",
  "RetailerTenderEvidence",
  "RetailerPageEvidence",
];

it("archives retired crawler evidence without foreign keys and keeps the grant", async () => {
  await withMigrationDatabase(async (client) => {
    const db = drizzle({ client, paramsInErrors: true });
    await migrateDatabase(db, {
      through: "20261212183212_retailer_page_evidence",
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
    const {
      rows: [grant],
    } = await client.query(`
      INSERT INTO "RetailerCaptureGrant" ("userId","ledgerPartyId","vendorId","vendorAccountId",retailer,"tokenHash")
      SELECT 'synthetic-user',"ledgerPartyId","vendorId",id,'amazon',repeat('a',64) FROM "VendorAccount"
      RETURNING *`);
    const key = "amazon:111-0000000-0000001";
    const summary = await client.query(
      `INSERT INTO "RetailerOrderSummary" ("externalKey","grantId",summary,"needsReceipt")
      VALUES ($1,$2,$3,false) RETURNING *`,
      [key, grant.id, { total: 1234 }],
    );
    const tender = await client.query(
      `INSERT INTO "RetailerTenderEvidence" ("externalKey","grantId","giftHold",refunds)
      VALUES ($1,$2,NULL,$3) RETURNING *`,
      [
        key,
        grant.id,
        JSON.stringify([
          {
            reference: "synthetic-refund",
            amount: 500,
            creditedAt: "2025-01-02",
          },
        ]),
      ],
    );
    const page = await client.query(
      `INSERT INTO "RetailerPageEvidence" ("externalKey","grantId",kind,identity,evidence)
      VALUES ($1,$2,'gift_card','synthetic-refund',$3) RETURNING *`,
      [key, grant.id, { amount: 500 }],
    );

    await migrateDatabase(db, {
      through: "20261213001919_retire_retailer_crawler_evidence",
    });

    for (const table of retired)
      expect(
        (
          await client.query(
            "SELECT to_regclass($1) AS public, to_regclass($2) AS archived",
            [`public."${table}"`, `archive."${table}"`],
          )
        ).rows,
      ).toEqual([{ public: null, archived: `archive."${table}"` }]);
    expect(
      (await client.query('SELECT * FROM archive."RetailerOrderSummary"')).rows,
    ).toEqual(summary.rows);
    expect(
      (await client.query('SELECT * FROM archive."RetailerTenderEvidence"'))
        .rows,
    ).toEqual(tender.rows);
    expect(
      (await client.query('SELECT * FROM archive."RetailerPageEvidence"')).rows,
    ).toEqual(page.rows);
    expect(
      (
        await client.query(
          `SELECT conrelid::regclass::text AS source, confrelid::regclass::text AS target
          FROM pg_constraint WHERE contype='f'
            AND (conrelid::regclass::text LIKE '%Retailer%' OR confrelid::regclass::text LIKE '%Retailer%')
          ORDER BY 1,2`,
        )
      ).rows.filter(({ source, target }) =>
        retired.some(
          (table) => source.includes(table) || target.includes(table),
        ),
      ),
    ).toEqual([]);
    // Removing the grant now succeeds: no archived row still refers to it.
    await client.query('DELETE FROM "RetailerCaptureGrant" WHERE id=$1', [
      grant.id,
    ]);
    expect(
      (
        await client.query(
          'SELECT count(*)::int AS n FROM "RetailerCaptureGrant"',
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
  });
});
